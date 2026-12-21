'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const images = require('../renderer/ai-images.js');

const OFFLINE = '无法连接 DSH，请确认已打开 DSH 并启用 Agent Bridge。';
const INVALID = 'DSH 返回的 ACP 数据无效。';
const UNSAFE = '无法确认 DSH 的受限权限，已断开连接。';
const CLOSED = 'DSH 连接已关闭。';
const MAX_FRAME = 8 * 1024 * 1024;
const STOP = new Set(['end_turn', 'cancelled', 'max_tokens', 'max_turn_requests', 'refusal']);
const TOOL_STATUS = new Map([
  ['pending', '工具等待中'], ['in_progress', '正在调用工具'],
  ['completed', '工具调用完成'], ['failed', '工具调用失败'],
]);

// Bridge 1.1.0 的公开无 shell 启动描述。端点选择与认证完全交给官方启动器。
function launch(cwd) {
  const home = path.join(os.homedir(), '.agents-anywhere', 'dsh-agent-bridge');
  const spec = JSON.parse(fs.readFileSync(path.join(home, 'bin', 'dsh-agent-bridge.json'), 'utf8'));
  const { command, args } = spec;
  if (spec.version !== 1 || !path.isAbsolute(command) || !Array.isArray(args) ||
      args.length !== 3 || !path.isAbsolute(args[0]) || path.basename(args[0]) !== 'stdio.js' ||
      args[1] !== '--home' || path.normalize(args[2]) !== home) throw new Error(OFFLINE);
  const env = {};
  for (const key of ['SystemRoot', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'PATH', 'PATHEXT', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (spec.env?.DSH_HOME) env.DSH_HOME = spec.env.DSH_HOME;
  if (spec.env?.ELECTRON_RUN_AS_NODE === '1') env.ELECTRON_RUN_AS_NODE = '1';
  return spawn(command, [...args, '--protocol', 'acp', '--no-start'], {
    cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
  });
}

function permissionOf(result) {
  return Array.isArray(result?.configOptions) && result.configOptions.find(o => o?.id === 'permission');
}

// 流式正文也可能原样引用 MCP 请求头。只缓存可能跨分片的敏感前缀。
function collectSecrets(servers) {
  const secrets = new Set();
  for (const server of servers) {
    for (const { value } of [...(server.headers || []), ...(server.env || [])]) {
      if (typeof value !== 'string' || !value) continue;
      secrets.add(value);
      const token = value.match(/^(?:Bearer|Basic)\s+(\S+)$/i);
      if (token) secrets.add(token[1]);
    }
  }
  return secrets;
}

function textFilter(secrets) {
  const credentials = new Set(['Bearer ', 'bearer ', 'Basic ', 'sk-', 'mk_client_', 'mk_server_']);
  const markers = [...secrets, ...credentials, '<think>', '<thinking>', '<reasoning>'];
  let carry = '', hiddenUntil = '', hidingToken = false;
  return (text, final = false) => {
    let input = carry + text, output = '';
    carry = '';
    while (input) {
      if (hidingToken) {
        input = input.replace(/^[A-Za-z0-9_.~+/=-]+/, '');
        if (!input) break;
        hidingToken = false;
      }
      const choices = hiddenUntil ? [hiddenUntil] : markers;
      let index = input.length, found = '';
      for (const marker of choices) {
        const i = input.indexOf(marker);
        if (i >= 0 && i < index) { index = i; found = marker; }
      }
      if (!found && !final) {
        for (const marker of choices) {
          for (let n = Math.min(marker.length - 1, input.length); n > carry.length; n--) {
            if (input.endsWith(marker.slice(0, n))) { carry = input.slice(-n); break; }
          }
        }
        index -= carry.length;
      }
      if (!hiddenUntil) output += input.slice(0, index);
      if (!found) break;
      if (hiddenUntil) hiddenUntil = '';
      else if (secrets.has(found) || credentials.has(found)) {
        output += '[已隐藏]';
        hidingToken = credentials.has(found);
      }
      else hiddenUntil = '</' + found.slice(1);
      input = input.slice(index + found.length);
    }
    return output;
  };
}

class AcpClient {
  #cwd; #onEvent; #launch; #child; #session; #permission; #secrets;
  #state = 'new';
  #nextId = 0;
  #pending = new Map();
  #turn;

  constructor({ cwd, onEvent }, start = launch) {
    if (!path.isAbsolute(cwd)) throw new Error('DSH 工作目录必须是绝对路径。');
    this.#cwd = cwd;
    this.#onEvent = onEvent;
    this.#launch = start;
  }

  #emit(type, text) {
    if (!text) return;
    // 窗口已销毁时，界面回调失败不应打断协议清理。
    try { this.#onEvent?.({ type, text }); } catch {}
  }

  #attach(child) {
    this.#child = child;
    const lost = () => this.#shutdown(this.#state === 'connecting' ? OFFLINE : 'DSH 连接中断，请重新连接。');
    child.on('error', lost);
    child.once('close', lost);
    child.stdin.on('error', lost);
    child.stdout.on('error', lost);
    child.stdout.once('end', lost);
    let buffer = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (!this.#child) return;
      buffer += chunk;
      try {
        let end;
        while ((end = buffer.indexOf('\n')) >= 0 && this.#child) {
          if (end > MAX_FRAME) throw new Error();
          const line = buffer.slice(0, end).trim();
          buffer = buffer.slice(end + 1);
          if (line) this.#receive(JSON.parse(line));
        }
        if (buffer.length > MAX_FRAME) throw new Error();
      } catch { this.#shutdown(INVALID); }
    });
  }

  #send(frame) {
    try { this.#child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n'); }
    catch { this.#shutdown(OFFLINE); }
  }

  #request(method, params, timeout = 20000) {
    if (!this.#child) return Promise.reject(new Error(CLOSED));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#shutdown('等待 DSH 响应超时，已断开连接。'), timeout);
      this.#pending.set(id, { resolve, reject, timer, method });
      this.#send({ id, method, params });
    });
  }

  #receive({ jsonrpc, id, method, params, result, error }) {
    if (jsonrpc !== '2.0') throw new Error();
    if (!method) {
      const pending = this.#pending.get(id);
      if (!pending) return;
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      // 同一管道分片还可能有其他 DSH 客户端发起的下一轮更新。
      if (pending.method === 'session/prompt' && this.#turn) this.#turn.ended = true;
      if (error || result == null) {
        // RPC 错误可能包含模型配置、MCP 请求头、工具输入或本地路径。
        const message = pending.method === 'session/prompt' ? 'DSH 请求失败，请检查模型和 MCP 工具连接。'
          : pending.method === 'session/set_config_option' ? UNSAFE : 'DSH 初始化或会话配置失败。';
        pending.reject(new Error(message));
      } else pending.resolve(result);
      return;
    }
    if (id != null) {
      if (method === 'session/request_permission') {
        // ACP 的取消结果绝不选中任何选项，交由 DSH 的其他客户端处理。
        this.#send({ id, result: { outcome: { outcome: 'cancelled' } } });
        if (params?.sessionId === this.#session) this.#emit('status', '未自动授权，如需确认请查看 DSH。');
      } else this.#send({ id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    if (method !== 'session/update' || !this.#session || params?.sessionId !== this.#session) return;
    const update = params.update;
    if (update?.sessionUpdate === 'config_option_update' && this.#permission &&
        permissionOf(update)?.currentValue !== this.#permission) return this.#shutdown(UNSAFE);
    if (!this.#turn || this.#turn.cancelled || this.#turn.ended) return;
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' &&
        typeof update.content.text === 'string') {
      this.#emit('text', this.#turn.filter(update.content.text));
    } else if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
      this.#emit('status', TOOL_STATUS.get(update.status) || '正在调用工具');
    }
  }

  // mcpServers 只接收主进程构造的会话配置，不允许渲染器指定命令或请求头。
  async connect(mcpServers = []) {
    if (this.#state !== 'new') throw new Error('请为新连接创建新的 AcpClient。');
    this.#state = 'connecting';
    try {
      this.#attach(this.#launch(this.#cwd));
      const init = await this.#request('initialize', {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'flow-canvas', version: '0.1.0' },
      });
      if (init.protocolVersion !== 1 || init.agentInfo?.name !== 'agents-anywhere-dsh') throw new Error(INVALID);
      // 该桥接器缺少 MCP 客户端时会直接忽略声明，此时不要继续发送消息。
      if (mcpServers.length && !init.agentCapabilities?.mcpCapabilities?.http) {
        throw new Error('当前 DSH 未提供会话 MCP 支持。');
      }
      this.#secrets = collectSecrets(mcpServers);
      const session = await this.#request('session/new', { cwd: this.#cwd, mcpServers });
      if (typeof session.sessionId !== 'string' || !session.sessionId) throw new Error(INVALID);
      this.#session = session.sessionId;
      const option = permissionOf(session);
      const permission = ['read-only', 'workspace-write'].find(p => option?.options?.some(o => o.value === p));
      if (!permission) throw new Error(UNSAFE);
      if (option.currentValue !== permission) {
        const applied = await this.#request('session/set_config_option', {
          sessionId: this.#session, configId: 'permission', value: permission,
        });
        if (permissionOf(applied)?.currentValue !== permission) throw new Error(UNSAFE);
      }
      if (!this.#child) throw new Error(CLOSED);
      this.#permission = permission;
      this.#state = 'ready';
      this.#emit('status', permission === 'read-only' ? 'DSH 已连接（只读）' : 'DSH 已连接（工作区可写）');
      return { permission };
    } catch (error) {
      const message = error instanceof TypeError ? INVALID : this.#child ? error.message : OFFLINE;
      this.#shutdown(message);
      throw new Error(message);
    }
  }

  async prompt(text, attachments = []) {
    if (this.#state !== 'ready') throw new Error('请先连接 DSH。');
    if (this.#turn) throw new Error('请等待上一条回复结束。');
    if (typeof text !== 'string' || !text.trim()) throw new Error('请输入消息。');
    // Bridge 会直接执行已注册的斜杠命令，包括修改权限的命令。
    if (/^\s*\//.test(text)) throw new Error('画布助手不执行 DSH 斜杠命令。');
    if (!Array.isArray(attachments) || attachments.length > images.maxCount) throw Error(`每条消息最多添加 ${images.maxCount} 张图片`);
    images.check(attachments.map(bytes => {
      if (!(bytes instanceof Uint8Array)) throw Error('图片数据无效');
      return {type:images.format(bytes),size:bytes.byteLength};
    }));
    const prompt = [{ type:'text', text }, ...attachments.map(bytes => ({
      type:'image', mimeType:images.format(bytes), data:Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength).toString('base64')
    }))];
    const turn = this.#turn = { cancelled: false, filter: textFilter(this.#secrets) };
    try {
      const result = await this.#request('session/prompt', {
        sessionId: this.#session, prompt,
      }, 15 * 60 * 1000);
      if (!STOP.has(result.stopReason)) throw new Error(INVALID);
      if (!turn.cancelled && result.stopReason !== 'cancelled') this.#emit('text', turn.filter('', true));
      return { stopReason: turn.cancelled ? 'cancelled' : result.stopReason };
    } catch (error) {
      if (turn.cancelled) return { stopReason: 'cancelled' };
      if (this.#child) this.#emit('error', error.message);
      throw error;
    } finally {
      clearTimeout(turn.timer);
      this.#turn = undefined;
    }
  }

  cancel() {
    const turn = this.#turn;
    if (!turn || turn.cancelled || turn.ended) return;
    turn.cancelled = true;
    turn.timer = setTimeout(() => this.#shutdown('DSH 未确认取消，已断开连接。'), 5000);
    this.#send({ method: 'session/cancel', params: { sessionId: this.#session } });
  }

  close() {
    this.cancel();
    this.#shutdown();
  }

  #shutdown(message) {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    const child = this.#child;
    this.#child = this.#secrets = undefined;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message || CLOSED));
    }
    this.#pending.clear();
    if (child && child.exitCode == null && child.signalCode == null) {
      // Bridge 的 ACP 流 EOF 也会卸载临时 MCP。给 session/close 一次送达机会。
      const timer = setTimeout(() => child.kill(), 1500);
      timer.unref();
      child.once('close', () => clearTimeout(timer));
      const last = this.#session && { jsonrpc: '2.0', id: ++this.#nextId, method: 'session/close', params: { sessionId: this.#session } };
      child.stdin.end(last ? JSON.stringify(last) + '\n' : undefined);
    }
    if (message) this.#emit('error', message);
  }
}

module.exports = { AcpClient };
