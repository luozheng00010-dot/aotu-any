'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { AcpClient } = require('../src/ai-acp.cjs');

const cwd = __dirname;
const mcp = [{ name: 'canvas', type: 'http', url: 'http://127.0.0.1:12345/mcp',
  headers: [{ name: 'Authorization', value: 'Bearer fake-example-123' }] }];
const config = (currentValue, choices = ['read-only', 'workspace-write', 'danger-full-access']) => ({
  configOptions: [{ id: 'permission', type: 'select', currentValue, options: choices.map(value => ({ value })) }],
});
const message = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const frame = body => JSON.stringify({ jsonrpc: '2.0', ...body }) + '\r\n';
const update = (item, sessionId = 's') => frame({ method: 'session/update', params: { sessionId, update: item } });

// Only in-memory streams. Never launch a real bridge or make a network request in these tests.
function setup(t, { http = true, initial = config('danger-full-access'), ignorePermission = false } = {}) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const events = [], sent = [];
  const respond = data => child.stdout.write(frame(data));
  child.stdin.on('data', bytes => {
    const req = JSON.parse(bytes.toString());
    sent.push(req);
    const { id, method, params } = req;
    if (method === 'initialize') respond({ id, result: { protocolVersion: 1,
      agentInfo: { name: 'agents-anywhere-dsh', version: '1.1.0' }, agentCapabilities: { mcpCapabilities: { http } } } });
    if (method === 'session/new') respond({ id, result: { sessionId: 's', ...initial } });
    if (method === 'session/set_config_option') respond({ id, result: ignorePermission ? initial : config(params.value) });
  });
  child.stdin.on('finish', () => child.emit('close', 0));
  child.kill = () => child.emit('close', null);
  const client = new AcpClient({ cwd, onEvent: event => events.push(event) }, () => child);
  t.after(() => client.close());
  return { client, child, events, sent, respond };
}

test('ACP v1 会话级 HTTP MCP、优先只读、主动关闭会话', async t => {
  const { client, sent, events } = setup(t);
  assert.deepEqual(await client.connect(mcp), { permission: 'read-only' });
  assert.deepEqual(sent.map(r => r.method), ['initialize', 'session/new', 'session/set_config_option']);
  assert.equal(sent[0].params.protocolVersion, 1);
  assert.deepEqual(sent[0].params.clientCapabilities, {});
  assert.deepEqual(sent[1].params, { cwd, mcpServers: mcp });
  assert.deepEqual(sent[2].params, { sessionId: 's', configId: 'permission', value: 'read-only' });
  assert.doesNotMatch(JSON.stringify(events), /fake-example/);
  client.close(); client.close();
  assert.equal(sent.filter(r => r.method === 'session/close').length, 1);
  await assert.rejects(client.prompt('mock'), /连接/);
});

test('按字节拆分中文和多帧，屏蔽跨片凭据、思考、工具原文与其他会话', async t => {
  const { client, sent, child, events, respond } = setup(t);
  await client.connect(mcp);
  const prompt = client.prompt('mock');
  const { id, params } = sent.at(-1);
  assert.deepEqual(params, { sessionId: 's', prompt: [{ type: 'text', text: 'mock' }] });
  const bytes = Buffer.from(update(message('你好')));
  const pos = bytes.indexOf(Buffer.from('你')) + 1;
  child.stdout.write(bytes.subarray(0, pos)); child.stdout.write(bytes.subarray(pos));
  assert.equal(events.at(-1).text, '你好');
  child.stdout.write([
    update(message('private'), 'other'),
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private' } }),
    update({ sessionUpdate: 'tool_call', title: 'private', rawInput: 'private', status: 'in_progress' }),
    update({ sessionUpdate: 'tool_call_update', rawOutput: 'private', status: 'completed' }),
    ...['<thi', 'nk>private</th', 'ink> 正文 Bea', 'rer fake-ex', 'ample-123 ', 'fake-exam', 'ple-123。'].map(s => update(message(s))),
  ].join(''));
  respond({ id, result: { stopReason: 'end_turn', private: 'private' } });
  assert.deepEqual(await prompt, { stopReason: 'end_turn' });
  assert.equal(events.filter(e => e.type === 'text').map(e => e.text).join(''), '你好 正文 [已隐藏] [已隐藏]。');
  assert.ok(events.some(e => e.type === 'status' && e.text.includes('完成')));
  assert.doesNotMatch(JSON.stringify(events), /private|fake-exam|Bearer/);
});

test('过滤跨片凭据并忽略同批数据中请求结束后的其他客户端消息', async t => {
  const { client, sent, events, child } = setup(t);
  await client.connect();
  const prompt = client.prompt('mock');
  const { id } = sent.at(-1);
  child.stdout.write(['Bea', 'rer private', 'key / mk_cl', 'ient_private', '。'].map(s => update(message(s))).join('')
    + frame({ id, result: { stopReason: 'end_turn' } }) + update(message('private')));
  await prompt;
  assert.equal(events.filter(e => e.type === 'text').map(e => e.text).join(''), '[已隐藏] / [已隐藏]。');
});

test('不选择审批选项、拒绝客户端文件访问、屏蔽原始 JSON-RPC 错误', async t => {
  const { client, sent, events, respond } = setup(t);
  await client.connect();
  const promise = client.prompt('mock');
  const { id } = sent.at(-1);
  respond({ id, method: 'session/request_permission', params: { sessionId: 's', options: [{ kind: 'allow_once', optionId: 'private' }] } });
  assert.deepEqual(sent.at(-1).result, { outcome: { outcome: 'cancelled' } });
  respond({ id: 'server', method: 'fs/read_text_file', params: { path: 'private' } });
  assert.equal(sent.at(-1).error.code, -32601);
  respond({ id, error: { code: -32000, message: 'private', data: 'private' } });
  await assert.rejects(promise, /DSH 请求失败/);
  assert.ok(events.some(e => e.type === 'error'));
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('禁止斜杠命令和并发提示，取消后忽略迟到正文，下一轮独立过滤', async t => {
  const { client, sent, child, events, respond } = setup(t);
  await client.connect(mcp);
  await assert.rejects(client.prompt(' /permission danger-full-access'), /斜杠/);
  const prompt = client.prompt('mock');
  const { id } = sent.at(-1);
  await assert.rejects(client.prompt('another'), /上一条/);
  child.stdout.write(update(message('<think>private')));
  client.cancel(); client.cancel();
  assert.equal(sent.filter(r => r.method === 'session/cancel').length, 1);
  assert.equal(sent.at(-1).id, undefined);
  child.stdout.write(update(message('late')));
  respond({ id, result: { stopReason: 'cancelled' } });
  assert.deepEqual(await prompt, { stopReason: 'cancelled' });
  const next = client.prompt('next');
  child.stdout.write(update(message('下一轮')));
  respond({ id: sent.at(-1).id, result: { stopReason: 'end_turn' } });
  await next;
  assert.deepEqual(events.filter(e => e.type === 'text'), [{ type: 'text', text: '下一轮' }]);
});

test('只提供工作区写入时降级，运行中权限扩大立即断开', async t => {
  const { client, child, sent } = setup(t, { initial: config('workspace-write', ['workspace-write', 'auto']) });
  assert.deepEqual(await client.connect(), { permission: 'workspace-write' });
  const prompt = client.prompt('mock');
  child.stdout.write(update({ sessionUpdate: 'config_option_update', ...config('auto') }));
  await assert.rejects(prompt, /受限权限/);
  assert.equal(sent.at(-1).method, 'session/close');
});

test('无受限权限、设置未生效、缺少会话 MCP 能力均拒绝连接', async t => {
  for (const options of [{ initial: config('auto', ['auto', 'danger-full-access']) }, { ignorePermission: true }, { http: false }]) {
    const { client, sent } = setup(t, options);
    await assert.rejects(client.connect(mcp), /受限权限|MCP/);
    if (!options.http && 'http' in options) assert.equal(sent.length, 1);
    assert.ok(!sent.some(r => r.method === 'session/prompt'));
  }
});

test('协议损坏或进程退出使挂起请求立即结束，错误不带原文', async t => {
  for (const badFrame of [true, false]) {
    const { client, child, events } = setup(t);
    await client.connect();
    const prompt = client.prompt('mock');
    if (badFrame) child.stdout.write('private\n');
    else child.emit('error', new Error('private'));
    await assert.rejects(prompt, /DSH/);
    assert.equal(events.filter(e => e.type === 'error').length, 1);
    assert.doesNotMatch(JSON.stringify(events), /private/);
  }
});

test('连接前关闭和正在回复时关闭均能清理，不显示底层启动失败路径', async t => {
  const events = [];
  const offline = new AcpClient({ cwd, onEvent: event => events.push(event) }, () => { throw new Error('private'); });
  await assert.rejects(offline.connect(), /无法连接 DSH/);
  assert.doesNotMatch(JSON.stringify(events), /private/);
  const { client, sent } = setup(t);
  await client.connect();
  const pending = client.prompt('mock');
  client.close();
  assert.deepEqual(await pending, { stopReason: 'cancelled' });
  assert.deepEqual(sent.slice(-2).map(r => r.method), ['session/cancel', 'session/close']);
});
