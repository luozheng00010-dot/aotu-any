'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { explore } = require('../src/ai-explore.cjs');

async function local(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return server.address().port;
}

test('拒绝无效端口、标签 ID 和敏感定位器，未选页时不可校验', async t => {
  for (const port of [undefined, 0, 1023, '1234/path', 'example.org:1234', '1e4', [3000], 65536, 1234.5]) {
    await assert.rejects(explore({ port }), /端口/);
  }
  let calls = 0;
  const port = await local(t, (_, res) => { calls++; res.end('[]'); });
  await assert.rejects(explore({ port, tabId: '../browser/xyz' }), /标签页/);
  await assert.rejects(explore({ port, selector: '#action' }), /选择标签页/);
  for (const selector of ['[value]', '[value^="a"]', 'input:checked', 'a[href]', '[data-private]', ':has([value])', 'input:valid', 'input[v\\61lue]', 'button:contains("a")']) {
    await assert.rejects(explore({ port, tabId: 'A', selector }), /定位属性/);
  }
  for (const selector of ['//@value', '//input[@value]', '//textarea[text()="private"]', '//button[contains(.,"a")]', '//a/@href', 'string(//textarea)']) {
    await assert.rejects(explore({ port, tabId: 'A', by: 'xpath', selector }), /定位属性/);
  }
  assert.equal(calls, 0);
});

test('只列出本端口 HTTP(S) 网页，剔除用户信息、敏感路径、查询串和片段', async t => {
  const port = await local(t, (req, res) => {
    assert.equal(req.url, '/json/list');
    assert.equal(req.method, 'GET');
    const page = { type: 'page', id: 'A', title: '欢迎', url: 'https://user:pass@example.org/orders/123456789?key=private#here', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/A` };
    res.end(JSON.stringify([
      page, { ...page, type: 'worker' }, { ...page, url: 'chrome://settings/' }, { ...page, url: 'file:///tmp/test' },
      { ...page, webSocketDebuggerUrl: `ws://localhost:${port}/devtools/page/A` },
      { ...page, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/A` },
      { ...page, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/B` },
      { ...page, webSocketDebuggerUrl: `ws://127.0.0.1:${port}@example.org/devtools/page/A` },
      { ...page, webSocketDebuggerUrl: `ws://127.0.0.1:${port + 1}/devtools/page/A` },
    ]));
  });
  assert.deepEqual(await explore({ port: String(port) }), { pages: [{ id: 'A', title: '欢迎', url: 'https://example.org/orders' }] });
  assert.deepEqual(await explore({ port, keyword: 'private' }), { pages: [] });
  await assert.rejects(explore({ port, tabId: 'B' }), /重新选择/);
});

test('不跟随 HTTP 或 WebSocket 重定向', async t => {
  let redirected = false;
  const other = await local(t, (_, res) => { redirected = true; res.end('[]'); });
  const destination = `http://127.0.0.1:${other}/json/list`;
  let redirectList = true;
  const port = await local(t, (req, res) => {
    if (redirectList || req.url !== '/json/list') {
      res.writeHead(302, { Location: destination });
      return res.end();
    }
    res.end(JSON.stringify([{ type: 'page', id: 'A', title: '测试', url: 'https://example.org/', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/A` }]));
  });
  await assert.rejects(explore({ port }), /网页列表/);
  redirectList = false;
  await assert.rejects(explore({ port, tabId: 'A' }), /重新选择/);
  assert.equal(redirected, false);
});

test('无响应的调试服务会超时', { timeout: 6000 }, async t => {
  const port = await local(t, () => {});
  await assert.rejects(explore({ port }), /超时/);
});

const browser = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome',
].find(file => fs.existsSync(file));

async function startBrowser(t, url) {
  const temp = path.resolve(os.tmpdir());
  const profile = fs.mkdtempSync(path.join(temp, 'canvas-explore-'));
  const child = spawn(browser, [
    '--headless=new', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', url,
  ], { stdio: 'ignore', windowsHide: true });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      child.kill();
      await stopped;
    }
    assert.equal(path.dirname(profile), temp);
    assert.match(path.basename(profile), /^canvas-explore-[a-zA-Z0-9]{6}$/);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const active = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 120 && child.exitCode === null; i++) {
    if (fs.existsSync(active)) {
      const port = Number(fs.readFileSync(active, 'utf8').split('\n')[0]);
      if (port) {
        const { pages } = await explore({ port });
        const page = pages.find(p => p.title === '只读测试');
        if (page) return { port, page };
      }
    }
    await delay(100);
  }
  throw new Error('隔离浏览器未加载本地测试页');
}

test('隔离无头浏览器验证候选、CSS/XPath、可见禁用状态及无副作用', { skip: !browser && '需安装 Edge 或 Chromium', timeout: 30000 }, async t => {
  const requests = [];
  const webPort = await local(t, (req, res) => {
    requests.push(req.url);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><meta charset="utf-8"><title>只读测试</title>
      <p>privateBody</p>
      <button id="save" data-testid="save-action" onclick="fetch('/clicked')">保存</button>
      <button id="cancel" disabled>取消</button><button id="gone" hidden>隐藏</button>
      <a href="/privateLink" role="button" aria-disabled="true">链接</a>
      <input name="search" placeholder="查找" value="privateValue"><textarea id="notes" role="button">privateNotes</textarea>
      <input type="password" id="privatePass" value="privatePassword"><input type="hidden" id="privateHidden">
      <input autocomplete="one-time-code" name="privateCode"><div contenteditable role="textbox">privateEdit</div>
      <button aria-label="test@example.org">12345678901</button>
      <script>document.querySelectorAll = () => { fetch('/overridden'); throw Error('main world'); };</script>`);
  });
  const url = `http://127.0.0.1:${webPort}/demo`;
  const { port, page } = await startBrowser(t, `${url}?key=privateQuery#privateHash`);
  assert.equal(page.url, url);
  const selected = { port, tabId: page.id };
  const { elements } = await explore(selected);
  assert.equal(elements.length, 7);
  assert.doesNotMatch(JSON.stringify(elements), /private|example.org|12345678901/);
  const save = elements.find(el => el.label === '保存');
  assert.equal(save.css, 'button[data-testid="save-action"]');
  assert.equal(save.xpath, '//button[@data-testid="save-action"]');
  assert.equal(save.visible, true);
  assert.equal(save.disabled, false);
  assert.equal(elements.find(e => e.css === '#gone').visible, false);
  assert.equal(elements.find(e => e.label === '链接').disabled, true);
  assert.equal(elements.find(e => e.label === '查找').css, 'input[name="search"]');
  const filtered = await explore({ ...selected, by: 'xpath', keyword: '保存' });
  assert.deepEqual(filtered.elements, [{ ...save, by: 'xpath', selector: save.xpath }]);
  for (const el of elements) {
    for (const by of ['css', 'xpath']) {
      const match = await explore({ ...selected, by, selector: el[by] });
      assert.equal(match.count, 1);
      assert.equal(match.visible, el.visible);
      assert.equal(match.disabled, el.disabled);
    }
  }
  const counts = await explore({ ...selected, by: 'xpath', selector: '//button' });
  assert.equal(counts.count, 4);
  assert.equal(counts.visibleCount, 3);
  assert.equal(counts.disabledCount, 1);
  assert.equal((await explore({ ...selected, selector: '.missing' })).count, 0);
  assert.equal((await explore({ ...selected, selector: '[data-testid="save-action"]' })).count, 1);
  await assert.rejects(explore({ ...selected, selector: 'button > >' }), /格式无效/);
  assert.deepEqual(requests.filter(p => p !== '/favicon.ico'), ['/demo?key=privateQuery']);
});
