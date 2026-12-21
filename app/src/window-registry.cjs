// 中央窗口注册表: 全应用所有窗口(主窗口/店铺窗口/工具窗口)在此登记, 关闭即注销。
// 内存 Map 供主进程消费(保留 BrowserWindow 引用), 同时把可序列化快照写到 JSON 文件,
// 供外部进程(如 action-editor-worker.py)按 HWND/URL/标题精确找窗,
// 不再靠"同进程挑面积最大"的猜测式定位。
const fs = require('node:fs');
const path = require('node:path');

function hwndOf(win) {
  try {
    if (!win || typeof win.isDestroyed !== 'function' || win.isDestroyed()) return '';
    const buf = win.getNativeWindowHandle();
    if (buf.length >= 8) return buf.readBigUInt64LE(0).toString();
    return String(buf.readUInt32LE(0));
  } catch {
    return '';
  }
}

class WindowRegistry {
  constructor(filePath) {
    this.filePath = filePath || '';
    this.records = new Map(); // id -> {id, hwnd, kind, title, url, storeId, createdAt, win(引用, 不入文件)}
    this._flushTimer = null;
  }

  register({ window: win, kind, storeId, url }) {
    if (!win || typeof win.isDestroyed !== 'function' || win.isDestroyed()) return '';
    const id = storeId || (String(kind || 'window') + ':' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7));
    this.records.set(id, {
      id,
      hwnd: hwndOf(win),
      kind: String(kind || 'window'),
      title: typeof win.getTitle === 'function' ? String(win.getTitle() || '') : '',
      url: url || '',
      storeId: storeId || '',
      createdAt: new Date().toISOString(),
      win
    });
    this._flushSoon();
    return id;
  }

  update(id, patch) {
    const rec = this.records.get(id);
    if (!rec || !patch || typeof patch !== 'object') return;
    if (typeof patch.title === 'string') rec.title = patch.title;
    if (typeof patch.url === 'string') rec.url = patch.url;
    if (typeof patch.hwnd === 'string' && patch.hwnd) rec.hwnd = patch.hwnd;
    this._flushSoon();
  }

  unregister(id) {
    if (id && this.records.delete(id)) this._flushSoon();
  }

  list() {
    return Array.from(this.records.values());
  }

  snapshot() {
    return {
      updatedAt: new Date().toISOString(),
      windows: this.list().map(({ id, hwnd, kind, title, url, storeId, createdAt }) => ({ id, hwnd, kind, title, url, storeId, createdAt }))
    };
  }

  _flushSoon() {
    if (!this.filePath) return;
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      try {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        fs.writeFileSync(this.filePath, JSON.stringify(this.snapshot(), null, 2), 'utf8');
      } catch {
        // 注册表落盘失败不影响主流程
      }
    }, 150);
  }
}

let sharedRegistry = null;
function getWindowRegistry() {
  if (!sharedRegistry) {
    const { app } = require('electron');
    sharedRegistry = new WindowRegistry(path.join(app.getPath('userData'), 'window-registry.json'));
  }
  return sharedRegistry;
}

module.exports = { WindowRegistry, getWindowRegistry, hwndOf };
