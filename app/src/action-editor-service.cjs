const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

function flowName(value) {
  const name = String(value || '').trim();
  if (!name || /[\\/:*?"<>|\x00-\x1f]/.test(name) || /^\.|^(history|last-run-error)$/i.test(name)) {
    throw new Error('流程名称无效或与运行记录重名');
  }
  return name;
}

class ActionEditorService {
  constructor({ pythonPath, workerPath, storageDir, onEvent, trackerPath, capturePath, probePath, flashPath, excelPickPath, templatePickPath, listPagesPath, windowListPath, excelSheetsPath, productDataPath, registryPath }) {
    this.pythonPath = pythonPath;
    this.workerPath = workerPath;
    this.trackerPath = trackerPath;
    this.capturePath = capturePath;
    this.probePath = probePath;
    this.flashPath = flashPath;
    this.excelPickPath = excelPickPath;
    this.templatePickPath = templatePickPath;
    this.listPagesPath = listPagesPath;
    this.windowListPath = windowListPath;
    this.excelSheetsPath = excelSheetsPath;
    this.storageDir = storageDir;
    this.shopFile = path.join(storageDir, 'settings', 'shops.json');
    this.preferencesFile = path.join(storageDir, 'settings', 'canvas.json');
    this.shopWrites = Promise.resolve();
    this.productDataPath = productDataPath || '';
    this.registryPath = registryPath || '';
    this.onEvent = onEvent || (() => {});
    this.currentRun = null;
    this.mouseTracker = null;
    this.webCapture = null;
  }

  getStatus() {
    return {
      pythonAvailable: fsSync.existsSync(this.pythonPath),
      pythonPath: this.pythonPath,
      workerAvailable: fsSync.existsSync(this.workerPath)
    };
  }

  async listFlows() {
    await fs.mkdir(this.storageDir, { recursive: true });
    const files = await fs.readdir(this.storageDir);
    // history/last-run-error 等运行诊断文件不是流程, 不出现在加载列表里
    const NON_FLOW = new Set(['history.json', 'last-run-error.json']);
    return files.filter((name) => !name.startsWith('.') && name.endsWith('.json') && !NON_FLOW.has(name.toLowerCase())).map((name) => name.replace(/\.json$/, '')).sort();
  }

  // 模板按平台和类目隔离。类目中的斜杠只参与命名，不作为路径分隔符。
  _template({platform,category}) {
    if (!['抖音','拼多多','天猫','淘宝','京东','小红书'].includes(platform) ||
        typeof category !== 'string' || !/^[\p{L}0-9/\-]{1,40}$/u.test(category)) throw Error('平台或类目无效');
    const name = `${platform}${category}上架`;
    const file = path.join(this.storageDir, 'platform-templates', platform, category.replaceAll('/', '／') + '.json');
    return {name,file};
  }

  async loadTemplate({platform, category, requireSaved = false}) {
    const {name,file} = this._template({platform,category});
    try {
      const flow = JSON.parse(await fs.readFile(file, 'utf8'));
      if (flow.platform !== platform || flow.category !== category || !Array.isArray(flow.blocks) || !Array.isArray(flow.groups)) throw Error('模板内容与所选平台或类目不符');
      return {...flow,name,shops:await this._selectedShops(flow),listingSheet:flow.listingSheet || ''};
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      if (requireSaved) throw Error('未找到已保存的模板，已保留当前画布');
      return {platform,category,name,blocks:[],groups:[],shops:[],listingSheet:''};
    }
  }

  async saveTemplate({platform,category,blocks,groups,shops=[],listingSheet=''}) {
    const {name,file} = this._template({platform,category});
    if (!Array.isArray(blocks) || !Array.isArray(groups)) throw Error('模板数据无效');
    if (typeof listingSheet !== 'string' || (listingSheet && (!path.isAbsolute(listingSheet) || !/\.xls[xmb]?$/i.test(listingSheet)))) throw Error('请选择本地 Excel 工作簿');
    const selected = await this._selectedShops({platform,shops});
    await fs.mkdir(path.dirname(file),{recursive:true});
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify({name,platform,category,blocks,groups,shops:selected,listingSheet,savedAt:new Date().toISOString()},null,2),'utf8');
      await fs.rename(tmp,file);
    } finally { await fs.rm(tmp,{force:true}); }
    return name;
  }

  async listShops() {
    try {
      const shops = JSON.parse(await fs.readFile(this.shopFile, 'utf8'));
      if (!Array.isArray(shops) || shops.some(s => !s || typeof s.id !== 'string' ||
        typeof s.name !== 'string' || typeof s.platform !== 'string')) throw new Error('店铺清单格式不正确');
      return shops;
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  _preferences({templates, sizes}) {
    if (!Array.isArray(templates) || !Array.isArray(sizes)) throw Error('画布设置格式不正确');
    const text = value => {
      if (typeof value !== 'string' || !value.trim()) throw Error('请补全设置内容');
      return value.trim();
    };
    const ids = new Set(), sources = new Set();
    return {
      templates: templates.map(row => {
        const shopId = text(row.shopId);
        if (ids.has(shopId)) throw Error('店铺设置重复');
        ids.add(shopId);
        return {shopId, value:text(row.value)};
      }),
      sizes: sizes.map(row => {
        const source = text(row.source);
        if (sources.has(source)) throw Error(`表格尺码重复：${source}`);
        sources.add(source);
        if (!Array.isArray(row.targets) || !row.targets.length || row.targets.length > 3) throw Error('每行需填写 1 至 3 个映射尺码');
        const targets = row.targets.map(text);
        if (new Set(targets).size !== targets.length) throw Error(`映射尺码重复：${source}`);
        return {source, targets};
      })
    };
  }

  async loadPreferences() {
    try {
      return this._preferences(JSON.parse(await fs.readFile(this.preferencesFile,'utf8')));
    } catch (err) {
      if (err.code === 'ENOENT') return {templates:[], sizes:[]};
      throw err;
    }
  }

  async savePreferences(input) {
    const data = this._preferences(input);
    const ids = new Set((await this.listShops()).map(shop => shop.id));
    if (data.templates.some(row => !ids.has(row.shopId))) throw Error('店铺清单已变化，请重新打开设置');
    const file = this.preferencesFile;
    await fs.mkdir(path.dirname(file), {recursive:true});
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(data,null,2), 'utf8');
      await fs.rename(tmp,file);
    } finally { await fs.rm(tmp,{force:true}); }
    return true;
  }

  // 串行读改写，写入完成前保留旧清单。
  _editShops(edit) {
    const write = this.shopWrites.then(async () => {
      const shops = await this.listShops();
      const result = edit(shops);
      await fs.mkdir(path.dirname(this.shopFile), { recursive: true });
      const tmp = `${this.shopFile}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmp, JSON.stringify(shops, null, 2), 'utf8');
        await fs.rename(tmp, this.shopFile);
      } finally {
        await fs.rm(tmp, { force: true });
      }
      return result;
    });
    this.shopWrites = write.catch(() => {});
    return write;
  }

  _addShop(shops, platform, name, reuse = false) {
    if (typeof platform !== 'string' || !platform.trim()) throw new Error('请先选择平台');
    name = typeof name === 'string' ? name.trim() : '';
    if (!name || name.length > 80) throw new Error('店铺名称需为 1 至 80 个字符');
    const existing = shops.find(s => s.platform === platform && s.name === name);
    if (existing && reuse) return existing;
    if (existing) throw new Error('该平台已有同名店铺');
    const shop = { id: randomUUID(), platform, name };
    shops.push(shop);
    return shop;
  }

  createShop({ platform, name }) {
    return this._editShops(shops => this._addShop(shops, platform, name));
  }

  deleteShop({ platform, id }) {
    return this._editShops(shops => {
      const index = shops.findIndex(s => s.platform === platform && s.id === id);
      if (index < 0) throw new Error('当前平台找不到该店铺，请刷新');
      shops.splice(index, 1);
      return true;
    });
  }

  async _selectedShops(flow) {
    if (!flow.platform || !Array.isArray(flow.shops) || !flow.shops.length) return [];
    const ids = new Set(flow.shops.map(s => s?.id));
    return (await this.listShops()).filter(s => s.platform === flow.platform && ids.has(s.id));
  }

  async saveFlow(name, flow) {
    const safeName = flowName(String(name || '').replace(/[\\/:*?"<>|]/g, '_'));
    await fs.mkdir(this.storageDir, { recursive: true });
    const filePath = path.join(this.storageDir, `${safeName}.json`);
    await fs.writeFile(filePath, JSON.stringify({
      name: safeName,
      savedAt: new Date().toISOString(),
      category: flow.category || '',
      platform: flow.platform || '',
      shops: await this._selectedShops(flow),
      blocks: flow.blocks || [],
      groups: flow.groups || []
    }, null, 2), 'utf8');
    return safeName;
  }

  async loadFlow(name) {
    const filePath = path.join(this.storageDir, `${flowName(name)}.json`);
    const raw = await fs.readFile(filePath, 'utf8');
    const flow = JSON.parse(raw);
    flow.shops = await this._selectedShops(flow);
    return flow;
  }

  async deleteFlow(name) {
    const filePath = path.join(this.storageDir, `${flowName(name)}.json`);
    await fs.rm(filePath, { force: true });
  }

  historyFile() {
    return path.join(this.storageDir, 'history.json');
  }

  async getHistory() {
    try {
      const raw = await fs.readFile(this.historyFile(), 'utf8');
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  async clearHistory() {
    await fs.rm(this.historyFile(), { force: true });
    return true;
  }

  stop() {
    const run = this.currentRun;
    if (run && run.child && !run.child.killed) {
      try { run.child.kill(); } catch { /* ignore */ }
      // 兜底: kill 后 5 秒仍没收到 close(进程僵死等极端情况), 强制结算解锁,
      // 避免编辑器永久锁定(保存/加载/执行全禁用)
      setTimeout(() => {
        if (this.currentRun !== run || run.settled) return;
        run.settled = true;
        try { this.onEvent({ type: 'error', message: '执行进程被强制终止(未正常退出), 已解锁' }); } catch { /* ignore */ }
        run.resolve({ ok: false, code: null, elapsedMs: 0 });
      }, 5000);
    }
  }

  startMouseTracking() {
    if (!fsSync.existsSync(this.trackerPath)) throw new Error(`鼠标捕获脚本不存在: ${this.trackerPath}`);
    if (this.mouseTracker && !this.mouseTracker.killed) return true;
    const child = spawn(this.pythonPath, [this.trackerPath], {
      cwd: path.dirname(this.trackerPath),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
    });
    this.mouseTracker = child;
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (!line.startsWith('{')) continue;
        try { this.onEvent(JSON.parse(line)); } catch { /* ignore malformed line */ }
      }
    });
    child.on('close', () => { if (this.mouseTracker === child) this.mouseTracker = null; });
    return true;
  }

  stopMouseTracking() {
    if (this.mouseTracker && !this.mouseTracker.killed) {
      try { this.mouseTracker.kill(); } catch { /* ignore */ }
    }
    this.mouseTracker = null;
    return true;
  }

  startWebCapture(input) {
    if (!fsSync.existsSync(this.capturePath)) throw new Error(`元素捕获脚本不存在: ${this.capturePath}`);
    if (this.webCapture && !this.webCapture.killed) return true;
    const args = [this.capturePath, String(input?.port || ''), input?.profile || '', input?.matchBy || '', input?.keyword || '', input?.purpose || ''];
    const child = spawn(this.pythonPath, args, {
      cwd: path.dirname(this.capturePath),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
    });
    this.webCapture = child;
    this.capturePort = null;
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (this.webCapture !== child) return;
      buffer += String(chunk);
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (!line.startsWith('{')) continue;
        try {
          const payload = JSON.parse(line);
          if (payload && payload.type === 'web_capture_ready' && payload.port) this.capturePort = Number(payload.port);
          this.onEvent(payload);
        } catch { /* ignore malformed line */ }
      }
    });
    child.on('close', () => {
      if (this.webCapture === child) {
        this.webCapture = null;
        try { this.onEvent({ type: 'web_capture_closed' }); } catch { /* ignore */ }
      }
    });
    return true;
  }

  stopWebCapture() {
    if (this.webCapture && !this.webCapture.killed) {
      try { this.webCapture.kill(); } catch { /* ignore */ }
    }
    this.webCapture = null;
    this.cleanupCaptureOverlay();
    return true;
  }

  // 停止捕捉时主动摘除页面里的浮窗 DOM, 立即生效(看门狗只作崩溃兜底)
  cleanupCaptureOverlay() {
    const port = this.capturePort;
    this.capturePort = null;
    if (!port) return;
    const script = path.join(path.dirname(this.capturePath), 'action-editor-web-cleanup-capture.py');
    if (!fsSync.existsSync(script)) return;
    const child = spawn(this.pythonPath, [script, String(port)], {
      cwd: path.dirname(script),
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
    });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, 6000);
    child.on('close', () => clearTimeout(timer));
  }

  launchWebBrowser(input) {
    const script = path.join(path.dirname(this.capturePath), 'action-editor-web-launch.py');
    if (!fsSync.existsSync(script)) throw new Error(`浏览器启动脚本不存在: ${script}`);
    return new Promise((resolve, reject) => {
      const child = spawn(this.pythonPath, [script, input?.profile || ''], {
        cwd: path.dirname(script),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
      });
      let stderrTail = '';
      child.stderr.on('data', (chunk) => { stderrTail = (stderrTail + String(chunk)).slice(-300); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve(true);
        else reject(new Error(`浏览器启动脚本退出码 ${code}: ${stderrTail.trim().split(/\r?\n/).slice(-2).join(' | ')}`));
      });
    });
  }

  // 一次性执行元素探针脚本(probe=校验匹配数 / flash=高亮 / pick=Excel框选 / pages=列出网页窗口 / winlist=列出桌面窗口 / sheets=列出Excel工作表), 返回其 stdout 末行 JSON
  runWebProbe(kind, input) {
    const scriptPath = { flash: this.flashPath, pick: this.excelPickPath, tmplpick: this.templatePickPath, pages: this.listPagesPath, winlist: this.windowListPath, sheets: this.excelSheetsPath }[kind] || this.probePath;
    if (!scriptPath || !fsSync.existsSync(scriptPath)) throw new Error(`探针脚本不存在: ${scriptPath}`);
    const extraArgs = [];
    let timeoutMs = 15000;
    if (kind === 'pages') {
      const port = String(input?.port || '').trim();
      if (!port) throw new Error('缺少端口');
      extraArgs.push(port);
      const keyword = String(input?.keyword || '').trim();
      if (keyword) extraArgs.push(keyword);
    } else if (kind === 'winlist') {
      const keyword = String(input?.keyword || '').trim();
      if (keyword) extraArgs.push(keyword);
    } else if (kind === 'sheets' || kind === 'pick' || kind === 'tmplpick') {
      timeoutMs = 75000; // 等用户手动框选
      if (kind === 'tmplpick') {
        const out = String(input?.out || '').trim();
        if (!out) throw new Error('缺少模板输出路径');
        extraArgs.push(out);
      }
    } else {
    const port = String(input?.port || '').trim();
    const by = input?.by === 'xpath' ? 'xpath' : 'css';
    const selector = String(input?.selector || '').trim();
    if (!port || !selector) throw new Error('缺少端口或选择器');
      extraArgs.push(port, by, selector);
      const probeKeyword = String(input?.keyword || '').trim();
      if (probeKeyword) extraArgs.push(['url', 'tab'].includes(input?.matchBy) ? input.matchBy : 'title', probeKeyword);
    }
    return new Promise((resolve, reject) => {
      const child = spawn(this.pythonPath, [scriptPath, ...extraArgs], {
        cwd: path.dirname(scriptPath),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
      });
      let stdoutTail = '';
      let stderrTail = '';
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        reject(new Error('探针超时'));
      }, timeoutMs);
      child.stdout.on('data', (chunk) => { stdoutTail = (stdoutTail + String(chunk)).slice(-200000); });
      child.stderr.on('data', (chunk) => { stderrTail = (stderrTail + String(chunk)).slice(-300); });
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('close', (code) => {
        clearTimeout(timer);
        const line = stdoutTail.trim().split(/\r?\n/).filter(Boolean).pop() || '';
        try { resolve(JSON.parse(line)); }
        catch { reject(new Error(`探针退出码 ${code}: ${(stderrTail.trim().split(/\r?\n/).pop() || '无输出').slice(0, 150)}`)); }
      });
    });
  }

  async run(flow) {
    const status = this.getStatus();
    if (!status.pythonAvailable) throw new Error(`引擎 Python 不存在: ${this.pythonPath}`);
    if (!status.workerAvailable) throw new Error(`执行 worker 不存在: ${this.workerPath}`);
    if (this.currentRun && !this.currentRun.settled) throw new Error('已有流程正在执行');
    const blocks = Array.isArray(flow?.blocks) ? flow.blocks : [];
    if (!blocks.length) throw new Error('流程为空, 请先从左侧拖入动作');
    const startIndex = Number.isInteger(flow?.start) && flow.start > 0 ? flow.start : 0;
    const context = {};
    if (blocks.some(b => b.action === 'listing_row')) {
      if (flow.platform !== '抖音' || typeof flow.listingSheet !== 'string' || !path.isAbsolute(flow.listingSheet) || !/\.xls[xm]$/i.test(flow.listingSheet)) {
        throw new Error('请选择含有「抖音」子表的 .xlsx 或 .xlsm 上架表格');
      }
      context.listingSheet = flow.listingSheet;
      if (startIndex) context.listingLock = flow.listingLock;
    }
    const freight = blocks.some(b => b.action === 'jst_freight');
    const cups = blocks.some(b => b.action === 'jst_cups');
    const prefs = freight || cups ? await this.loadPreferences() : null;
    if (cups) context.cupMappings = prefs.sizes;
    if (freight || blocks.some(b => ['web_jst_shops', 'web_jst_brands'].includes(b.action))) {
      const selected = await this._selectedShops(flow);
      if (flow.platform !== '抖音' || !selected.length || selected.length > 20 ||
          selected.length !== flow.shops.length ||
          !selected.every(shop => flow.shops.some(s => s.id === shop.id && s.name === shop.name))) {
        throw new Error('请重新核对抖音店铺清单并勾选 1 至 20 家有效店铺');
      }
      context.douyinShops = selected.map(s => s.name);
      if (freight) {
        const defaults = new Map(prefs.templates.map(t=>[t.shopId,t.value]));
        context.freight = selected.map(({id,name})=>{
          if (!defaults.has(id)) throw Error(`请在设置的「默认模版」中填写 ${name} 的运费模板`);
          return {name, value:defaults.get(id)};
        });
      }
    }

    const tempDir = path.join(this.storageDir, '.temp');
    const inputPath = path.join(tempDir, `action-editor-flow-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    await fs.mkdir(tempDir, { recursive: true });
    const variables = flow?.variables && typeof flow.variables === 'object' ? flow.variables : {};
    await fs.writeFile(inputPath, JSON.stringify({ name: flow?.name || '', blocks, variables, ...context }), 'utf8');

    return new Promise((resolve) => {
      const started = Date.now();
      const child = spawn(this.pythonPath, [this.workerPath, inputPath, this.historyFile(), String(startIndex)], {
        cwd: path.dirname(this.workerPath),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONHOME: '', PYTHONPATH: '', TEMP: tempDir, TMP: tempDir, TMPDIR: tempDir, AE_PRODUCT_DATA: this.productDataPath, AE_WINDOW_REGISTRY: this.registryPath }
      });
      const runState = { child, settled: false, resolve };
      this.currentRun = runState;
      let stdoutBuffer = '';
      let stderrTail = '';

      const emitEvent = (data) => { try { this.onEvent(data); } catch { /* ignore */ } };

      child.stdout.on('data', (chunk) => {
        stdoutBuffer += String(chunk);
        let newlineIndex = stdoutBuffer.indexOf('\n');
        while (newlineIndex >= 0) {
          const line = stdoutBuffer.slice(0, newlineIndex).trim();
          stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
          newlineIndex = stdoutBuffer.indexOf('\n');
          if (!line.startsWith('{')) continue;
          try { emitEvent(JSON.parse(line)); } catch { /* ignore malformed line */ }
        }
      });
      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + String(chunk)).slice(-2000);
      });
      child.on('error', (error) => {
        if (runState.settled) return;
        runState.settled = true;
        emitEvent({ type: 'error', message: `执行进程启动失败: ${error.message}` });
        resolve({ ok: false, code: -1, elapsedMs: Date.now() - started });
      });
      child.on('close', (code) => {
        if (runState.settled) return;
        runState.settled = true;
        if (code !== 0 && stderrTail.trim()) {
          // 失败现场落盘: spawn 参数 + 完整 stderr, 供排查引擎启动类故障(退出码103等)
          fs.writeFile(path.join(this.storageDir, 'last-run-error.json'), JSON.stringify({
            at: new Date().toISOString(),
            spawnfile: child.spawnfile,
            args: child.spawnargs,
            cwd: path.dirname(this.workerPath),
            code,
            stderr: stderrTail
          }, null, 2), 'utf8').catch(() => {});
          emitEvent({ type: 'error', message: `引擎进程退出码 ${code}: ${stderrTail.trim().split(/\r?\n/).slice(-3).join(' | ')}` });
        }
        resolve({ ok: code === 0, code, elapsedMs: Date.now() - started });
      });
    }).finally(() => fs.rm(inputPath, { force: true }).catch(() => {}));
  }

  async exportFlow(name, dialogOwner) {
    const safeName = String(name || '').trim().replace(/[\\/:*?"<>|]/g, '_');
    if (!safeName) throw new Error('流程名称不能为空');
    const flow = await this.loadFlow(safeName);
    const { dialog } = require('electron');
    const result = await dialog.showSaveDialog(dialogOwner, {
      title: '导出流程',
      defaultPath: `${safeName}.json`,
      filters: [{ name: '流程文件', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePath) return null;
    await fs.writeFile(result.filePath, JSON.stringify(flow, null, 2), 'utf8');
    return result.filePath;
  }

  async importFlow(dialogOwner) {
    const { dialog } = require('electron');
    const result = await dialog.showOpenDialog(dialogOwner, {
      title: '导入流程',
      properties: ['openFile'],
      filters: [{ name: '流程文件', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePaths || !result.filePaths[0]) return null;
    const raw = await fs.readFile(result.filePaths[0], 'utf8');
    const flow = JSON.parse(raw);
    const name = String(flow.name || '').trim() || path.basename(result.filePaths[0]).replace(/\.json$/i, '');
    const safeName = flowName(name.replace(/[\\/:*?"<>|]/g, '_'));
    await fs.mkdir(this.storageDir, { recursive: true });
    const filePath = path.join(this.storageDir, `${safeName}.json`);
    // 跨机器导入按同平台店名映射本机编号。普通加载只认编号，不复活已删除的记录。
    const names = Array.isArray(flow.shops) ? [...new Set(flow.shops
      .filter(s => s?.platform === flow.platform && typeof s?.name === 'string')
      .map(s => s.name.trim()).filter(Boolean))] : [];
    const shops = flow.platform && names.length ? await this._editShops(list =>
      names.map(n => this._addShop(list, flow.platform, n, true))) : [];
    const importedFlow = {
      name: safeName,
      importedAt: new Date().toISOString(),
      category: flow.category || '',
      platform: flow.platform || '',
      shops,
      blocks: flow.blocks || [],
      groups: Array.isArray(flow.groups) ? flow.groups : []
    };
    await fs.writeFile(filePath, JSON.stringify(importedFlow, null, 2), 'utf8');
    return { name: safeName, flow: importedFlow };
  }
}

module.exports = { ActionEditorService };
