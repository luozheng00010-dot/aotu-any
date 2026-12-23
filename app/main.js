// 在申请单实例锁和初始化 Chromium 之前，将所有默认数据目录绑定到当前副本。
const fsSync = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, dialog, ipcMain, Menu, screen, shell, webContents } = require('electron');

const DATA_DIR = path.resolve(__dirname, '..', '数据');
const RUNTIME_DIR = path.join(DATA_DIR, 'runtime');
for (const [name, dir] of Object.entries({
  userData: DATA_DIR,
  sessionData: path.join(RUNTIME_DIR, 'electron'),
  temp: path.join(RUNTIME_DIR, 'temp'),
  crashDumps: path.join(RUNTIME_DIR, 'crashes')
})) {
  fsSync.mkdirSync(dir, { recursive: true });
  app.setPath(name, dir);
}
app.setAppLogsPath(path.join(RUNTIME_DIR, 'logs'));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = app.getPath('temp');
delete process.env.PYTHONPATH;
delete process.env.PYTHONHOME;
process.env.PYTHONNOUSERSITE = '1';
process.env.PYTHONDONTWRITEBYTECODE = '1';

// 与旧版和运营中心使用不同的本地调试端口。
const APP_DEBUG_PORT = 17532;
app.commandLine.appendSwitch('remote-debugging-port', String(APP_DEBUG_PORT));

const { ActionEditorService } = require('./src/action-editor-service.cjs');
const { getWindowRegistry, hwndOf } = require('./src/window-registry.cjs');

let mainWindow = null;
let actionEditor = null;

function writeMainDiagnostic(kind, error, metadata = {}) {
  try {
    const payload = {
      at: new Date().toISOString(),
      kind,
      message: String(error && error.message || error || ''),
      stack: String(error && error.stack || ''),
      ...metadata
    };
    fsSync.appendFileSync(
      path.join(app.getPath('userData'), 'main-process-diagnostics.log'),
      `[${payload.at}]\n信息类型: ${kind}\n信息内容: ${JSON.stringify(payload)}\n\n`,
      'utf8'
    );
  } catch { /* 诊断日志失败不影响主流程 */ }
}

process.on('uncaughtException', (error) => { writeMainDiagnostic('uncaughtException', error); });
process.on('unhandledRejection', (reason) => { writeMainDiagnostic('unhandledRejection', reason); });

function isDestroyedSafe(target) {
  try { return !target || target.isDestroyed(); } catch { return true; }
}

// RPA 流程需要把「装着某个页面的应用窗口」置前/最大化时调用。
// 独立版没有内嵌店铺窗口, 按注册表 + 全窗口扫描定位(URL/标题命中即可)。
async function focusStoreWindowByUrl(input) {
  const keyword = String(input?.keyword || '').trim().toLowerCase();
  const maximize = input?.maximize === true;
  if (!keyword) return { ok: false, message: '缺少匹配关键字' };
  let target = null;
  let matchedTitle = '';
  for (const rec of getWindowRegistry().list()) {
    if (rec.kind === 'app-main' || !rec.win || isDestroyedSafe(rec.win)) continue;
    const url = String(rec.url || '').toLowerCase();
    const title = String(rec.title || '').toLowerCase();
    if ((url && url.includes(keyword)) || (title && title.includes(keyword))) {
      target = rec.win;
      matchedTitle = rec.win.getTitle() || rec.title || '';
      break;
    }
  }
  if (!target) {
    for (const contents of webContents.getAllWebContents()) {
      if (isDestroyedSafe(contents)) continue;
      const url = String(contents.getURL() || '').toLowerCase();
      if (!url.includes(keyword)) continue;
      const owner = contents.getOwnerBrowserWindow?.() || BrowserWindow.fromWebContents(contents);
      if (!isDestroyedSafe(owner) && owner !== mainWindow) { target = owner; matchedTitle = owner.getTitle() || ''; break; }
    }
  }
  if (!target || isDestroyedSafe(target)) return { ok: false, message: '未找到装有该页面的应用窗口' };
  if (target.isMinimized()) target.restore();
  await new Promise((resolve) => setTimeout(resolve, 250));
  if (maximize && !target.isMaximized()) target.maximize();
  target.show();
  target.focus();
  target.moveTop();
  return { ok: true, title: matchedTitle };
}

// 定位店铺窗口: 注册表优先, 找不到再按 URL/标题扫描全部窗口并自愈登记。
function findStoreElectronWindow() {
  for (const rec of getWindowRegistry().list()) {
    if (rec.kind === 'store' && rec.win && !isDestroyedSafe(rec.win)) return rec.win;
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (isDestroyedSafe(win) || win === mainWindow) continue;
    const title = String(win.getTitle() || '');
    let url = '';
    try { url = String(win.webContents && win.webContents.getURL ? win.webContents.getURL() : ''); } catch (error) { url = ''; }
    if (!url.includes('jinritemai.com') && !title.includes('抖店')) continue;
    try { getWindowRegistry().register({ window: win, kind: 'store', url }); } catch (error) { /* 自愈登记失败不影响本次定位 */ }
    return win;
  }
  return null;
}

// 返回店铺窗口的物理像素几何与状态, 供捕捉坐标时记录基准
function getStoreGeometry() {
  const win = findStoreElectronWindow();
  if (!win) return null;
  const bounds = win.isMinimized() ? win.getNormalBounds() : win.getBounds();
  const scale = screen.getDisplayMatching(bounds).scaleFactor || 1;
  return {
    hwnd: hwndOf(win),
    maximized: win.isMaximized(),
    x: Math.round(bounds.x * scale),
    y: Math.round(bounds.y * scale),
    width: Math.round(bounds.width * scale),
    height: Math.round(bounds.height * scale)
  };
}

// 把店铺窗口恢复/最大化到指定物理像素几何(坐标捕捉时的基准状态)
async function positionStoreWindow(input) {
  const rect = input?.rect || null;
  const maximize = input?.maximize === true;
  const win = findStoreElectronWindow();
  if (!win) return { ok: false, message: '未找到店铺窗口(注册表与全窗口扫描均未命中)' };
  if (win.isMinimized()) win.restore();
  await new Promise((resolve) => setTimeout(resolve, 250));
  if (maximize) {
    if (!win.isMaximized()) win.maximize();
  } else if (rect && Number(rect.width) > 100 && Number(rect.height) > 100) {
    if (win.isMaximized()) win.unmaximize();
    const scale = screen.getDisplayMatching(win.getBounds()).scaleFactor || 1;
    win.setBounds({
      x: Math.round(Number(rect.x) / scale),
      y: Math.round(Number(rect.y) / scale),
      width: Math.round(Number(rect.width) / scale),
      height: Math.round(Number(rect.height) / scale)
    });
  }
  win.show();
  win.focus();
  win.moveTop();
  return { ok: true, title: win.getTitle() || '' };
}

function createWindow() {
  const display = screen.getPrimaryDisplay().workAreaSize;
  mainWindow = new BrowserWindow({
    width: Math.min(1520, Math.max(1180, display.width - 40)),
    height: Math.min(940, Math.max(720, display.height - 40)),
    minWidth: 1180,
    minHeight: 720,
    title: 'AI 流程画布',
    autoHideMenuBar: true,
    backgroundColor: '#f5f6fa',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  try { getWindowRegistry().register({ window: mainWindow, kind: 'app-main', url: '' }); } catch (error) { /* 登记失败不影响启动 */ }
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    actionEditor = new ActionEditorService({
      pythonPath: path.resolve(__dirname, '..', 'engine', '.venv', 'Scripts', 'python.exe'),
      workerPath: path.join(__dirname, 'src', 'action-editor-worker.py'),
      trackerPath: path.join(__dirname, 'src', 'action-editor-mouse-tracker.py'),
      capturePath: path.join(__dirname, 'src', 'action-editor-web-capture.py'),
      probePath: path.join(__dirname, 'src', 'action-editor-web-probe.py'),
      flashPath: path.join(__dirname, 'src', 'action-editor-web-flash.py'),
      excelPickPath: path.join(__dirname, 'src', 'action-editor-excel-pick.py'),
      templatePickPath: path.join(__dirname, 'src', 'action-editor-template-capture.py'),
      listPagesPath: path.join(__dirname, 'src', 'action-editor-web-list-pages.py'),
      windowListPath: path.join(__dirname, 'src', 'action-editor-window-list.py'),
      excelSheetsPath: path.join(__dirname, 'src', 'action-editor-excel-sheets.py'),
      storageDir: path.join(app.getPath('userData'), 'action-editor'),
      productDataPath: path.join(app.getPath('userData'), 'auto-publish', 'action-editor-product-data.json'),
      registryPath: path.join(app.getPath('userData'), 'window-registry.json'),
      onEvent: (data) => {
        if (data && data.type === 'window_focus_request') {
          focusStoreWindowByUrl(data)
            .then((result) => {
              if (!mainWindow || mainWindow.isDestroyed()) return;
              mainWindow.webContents.send('action-editor:event', {
                type: 'log',
                kind: result.ok ? 'ok' : 'warn',
                text: result.ok
                  ? `窗口已${data.maximize ? '最大化并' : ''}置前 「${result.title}」`
                  : `窗口置前失败: ${result.message}`
              });
            })
            .catch(() => {});
        }
        if (data && data.type === 'window_state_request') {
          positionStoreWindow(data)
            .then((result) => {
              if (!mainWindow || mainWindow.isDestroyed()) return;
              mainWindow.webContents.send('action-editor:event', {
                type: 'log',
                kind: result.ok ? 'ok' : 'warn',
                text: result.ok
                  ? `窗口已对齐到捕捉时的状态 「${result.title}」`
                  : `窗口状态对齐失败: ${result.message}`
              });
            })
            .catch(() => {});
        }
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('action-editor:event', data);
      }
    });

    // 启动探针: 在应用进程内实际拉起一次引擎 Python, 结果写诊断日志。
    // 引擎路径类故障(venv 启动器报 did not find executable/退出码103)从外面复现不了时,
    // 靠这份日志确认应用进程内 spawn 的真实结果。
    try {
      const probeChild = spawn(actionEditor.pythonPath, ['--version'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
      });
      let probeOut = '';
      let probeErr = '';
      probeChild.stdout.on('data', (chunk) => { probeOut += String(chunk); });
      probeChild.stderr.on('data', (chunk) => { probeErr += String(chunk); });
      probeChild.on('close', (code) => {
        try {
          fsSync.appendFileSync(
            path.join(app.getPath('userData'), 'main-process-diagnostics.log'),
            `[${new Date().toISOString()}]\n信息类型: action-editor-python-probe\n信息内容: ${JSON.stringify({ app: 'flow-canvas-standalone', pythonPath: actionEditor.pythonPath, code, stdout: probeOut.trim(), stderr: probeErr.trim() })}\n启动目录: ${process.cwd()}\n\n`,
            'utf8'
          );
        } catch {}
      });
      probeChild.on('error', (error) => {
        try {
          fsSync.appendFileSync(
            path.join(app.getPath('userData'), 'main-process-diagnostics.log'),
            `[${new Date().toISOString()}]\n信息类型: action-editor-python-probe-spawn-error\n信息内容: ${JSON.stringify({ app: 'flow-canvas-standalone', pythonPath: actionEditor.pythonPath, message: error.message })}\n\n`,
            'utf8'
          );
        } catch {}
      });
    } catch {}

    ipcMain.handle('app:debug-port', () => APP_DEBUG_PORT);
    require('./src/ai-service.cjs').registerAi({ ipcMain, app, getWindow: () => mainWindow });
    ipcMain.handle('action-editor:status', () => actionEditor.getStatus());
    ipcMain.handle('action-editor:product-columns', () => {
      try {
        const file = path.join(app.getPath('userData'), 'auto-publish', 'action-editor-product-data.json');
        const parsed = JSON.parse(fsSync.readFileSync(file, 'utf8'));
        const products = parsed && typeof parsed.products === 'object' ? parsed.products : {};
        const headerSet = new Set();
        const skuHeaderSet = new Set();
        for (const product of Object.values(products)) {
          for (const key of Object.keys(product.fields || {})) headerSet.add(key);
          for (const key of (Array.isArray(product.skuHeaders) ? product.skuHeaders : Object.keys(product.skuHeaders || {}))) skuHeaderSet.add(key);
          for (const row of (Array.isArray(product.skuRows) ? product.skuRows : [])) {
            for (const key of Object.keys(row.fields || {})) skuHeaderSet.add(key);
          }
        }
        // 每列附第一个非空示例值, 弹窗里凭示例确认是哪列, 不用猜
        const sampleOf = (pick) => {
          const samples = new Map();
          for (const key of pick === 'sku' ? skuHeaderSet : headerSet) samples.set(key, '');
          for (const product of Object.values(products)) {
            const rows = pick === 'sku'
              ? (Array.isArray(product.skuRows) ? product.skuRows.map((row) => row.fields || {}) : [])
              : [product.fields || {}];
            for (const row of rows) {
              for (const [key, value] of Object.entries(row)) {
                if (!samples.has(key) || samples.get(key)) continue;
                const text = String(value ?? '').trim();
                if (text) samples.set(key, text.slice(0, 60));
              }
            }
          }
          return [...samples].map(([name, sample]) => ({ name, sample }));
        };
        return { ok: true, headers: sampleOf('product'), skuHeaders: sampleOf('sku'), products: Object.keys(products).length };
      } catch (error) {
        return { ok: false, message: String(error.message || error) };
      }
    });
    ipcMain.handle('action-editor:choose-path', async (_event, input) => {
      if (input?.kind === 'listing-sheet') {
        const result = await dialog.showOpenDialog(mainWindow, {
          title:'选择上架表格', properties:['openFile'],
          filters:[{name:'Excel 工作簿',extensions:['xlsx','xls','xlsm','xlsb']}]
        });
        return result.canceled ? '' : (result.filePaths[0] || '');
      }
      const properties = input?.kind === 'file' ? ['openFile'] : ['openDirectory'];
      const result = await dialog.showOpenDialog(mainWindow, { title: input?.kind === 'file' ? '选择文件' : '选择文件夹', properties });
      return result.canceled ? '' : (result.filePaths[0] || '');
    });
    ipcMain.handle('action-editor:run', (_event, flow) => actionEditor.run(flow));
    ipcMain.handle('action-editor:stop', () => { actionEditor.stop(); return true; });
    ipcMain.handle('action-editor:list-flows', () => actionEditor.listFlows());
    ipcMain.handle('action-editor:load-template', (_, input) => actionEditor.loadTemplate(input));
    ipcMain.handle('action-editor:save-template', (_, input) => actionEditor.saveTemplate(input));
    ipcMain.handle('action-editor:list-shops', () => actionEditor.listShops());
    ipcMain.handle('action-editor:load-preferences', () => actionEditor.loadPreferences());
    ipcMain.handle('action-editor:save-preferences', (_, input) => actionEditor.savePreferences(input));
    ipcMain.handle('action-editor:create-shop', (_event, input) => actionEditor.createShop(input || {}));
    ipcMain.handle('action-editor:delete-shop', (_event, input) => actionEditor.deleteShop(input || {}));
    ipcMain.handle('action-editor:save-flow', (_event, input) => actionEditor.saveFlow(input?.name, input?.flow || {}));
    ipcMain.handle('action-editor:load-flow', (_event, name) => actionEditor.loadFlow(name));
    ipcMain.handle('action-editor:delete-flow', (_event, name) => actionEditor.deleteFlow(name));
    ipcMain.handle('action-editor:get-history', () => actionEditor.getHistory());
    ipcMain.handle('action-editor:clear-history', () => actionEditor.clearHistory());
    ipcMain.handle('action-editor:export-flow', (_event, name) => actionEditor.exportFlow(name, mainWindow));
    ipcMain.handle('action-editor:import-flow', () => actionEditor.importFlow(mainWindow));
    ipcMain.handle('action-editor:mouse-track-start', () => actionEditor.startMouseTracking());
    ipcMain.handle('action-editor:mouse-track-stop', () => actionEditor.stopMouseTracking());
    ipcMain.handle('action-editor:web-capture-start', (_event, input) => actionEditor.startWebCapture(input || {}));
    ipcMain.handle('action-editor:web-capture-stop', () => actionEditor.stopWebCapture());
    ipcMain.handle('action-editor:web-launch', (_event, input) => actionEditor.launchWebBrowser(input || {}));
    ipcMain.handle('action-editor:web-probe', (_event, input) => actionEditor.runWebProbe('probe', input || {}));
    ipcMain.handle('action-editor:web-flash', (_event, input) => actionEditor.runWebProbe('flash', input || {}));
    ipcMain.handle('action-editor:excel-pick', () => actionEditor.runWebProbe('pick', {}));
    // 智能鼠标: 全屏框选目标小图存为模板, 返回路径与中心坐标(物理像素)
    ipcMain.handle('action-editor:template-pick', async () => {
      const dir = path.join(app.getPath('userData'), 'action-editor', 'templates');
      fsSync.mkdirSync(dir, { recursive: true });
      const out = path.join(dir, `tpl_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.png`);
      return actionEditor.runWebProbe('tmplpick', { out });
    });
    ipcMain.handle('action-editor:web-list-pages', (_event, input) => actionEditor.runWebProbe('pages', input || {}));
    ipcMain.handle('action-editor:window-list', (_event, input) => actionEditor.runWebProbe('winlist', input || {}));
    ipcMain.handle('action-editor:store-geometry', () => getStoreGeometry());
    ipcMain.handle('action-editor:excel-sheets', () => actionEditor.runWebProbe('sheets', {}));

    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  }).catch((error) => {
    writeMainDiagnostic('startup-failed', error);
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
