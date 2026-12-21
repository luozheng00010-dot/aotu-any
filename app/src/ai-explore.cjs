'use strict';

const http = require('node:http');

const HOST = '127.0.0.1';
const MAX_BYTES = 1024 * 1024;
const TAB = /^[A-Za-z0-9_-]{1,128}$/;

// This function is also used in the isolated world. Keep it self-contained.
function publicText(text) {
  if (typeof text !== 'string' || text.length > 120) return '';
  const clean = text.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, ' ').trim();
  if (/@|https?:|[?#=&]|\d{5}|(?:\d[ -]?){7}|[a-z0-9_-]{28}|passw|passwd|pwd|secret|token|credential|api[-_ ]?key|session|bearer|cookie|csrf|authenticat|one[-_ ]?time|otp|cvv|credit[-_ ]?card|密码|密钥|验证码|身份证|银行卡|口令/i.test(clean)) return '';
  return clean;
}

function pageInfo(target, port) {
  if (target?.type !== 'page' || typeof target.id !== 'string' || !TAB.test(target.id)) return null;
  const endpoint = `ws://${HOST}:${port}/devtools/page/${target.id}`;
  if (target.webSocketDebuggerUrl !== endpoint || typeof target.url !== 'string') return null;
  let url;
  try { url = new URL(target.url); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  let path = '';
  for (const part of url.pathname.split('/').slice(1, 9)) {
    try {
      if (part && !publicText(decodeURIComponent(part))) break;
    } catch { break; }
    path += '/' + part;
  }
  return { id: target.id, title: publicText(target.title) || url.hostname, url: url.origin + (path || '/') };
}

// Do not follow redirects, inherit a proxy or use a host supplied by the page.
function pagesAt(port) {
  return new Promise((resolve, reject) => {
    const failure = new Error('无法获取本机调试浏览器的网页列表，请核对端口');
    const req = http.get({ host: HOST, port, path: '/json/list', agent: false }, res => {
      res.on('error', () => reject(failure));
      if (res.statusCode !== 200) {
        res.destroy();
        return reject(failure);
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BYTES) return req.destroy(failure);
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const targets = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(targets.map(t => pageInfo(t, port)).filter(Boolean));
        } catch { reject(failure); }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('获取网页列表超时')), 3000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', err => reject(err.message === '获取网页列表超时' ? err : failure));
  });
}

// Only structural selectors and public locator attributes. No value/state probes,
// arbitrary XPath expressions, escapes or nested pseudo-selectors.
function checkSelector(by, selector) {
  const attr = '(?:id|class|name|role|type|data-testid|data-test|data-cy|aria-label|title|placeholder|disabled)';
  const literal = `(?:"[^"\\\\]*"|'[^'\\\\]*')`;
  const css = new RegExp(`\\[\\s*${attr}\\s*(?:[~^$*|]?=\\s*${literal}\\s*)?\\]|:(?:nth-child|nth-of-type)\\(\\d+\\)|:(?:first-child|last-child|first-of-type|last-of-type|disabled|enabled)\\b`, 'g');
  const xpath = new RegExp(`\\[\\s*(?:\\d+|@${attr}(?:\\s*=\\s*${literal})?|(?:contains|starts-with)\\(\\s*@${attr}\\s*,\\s*${literal}\\s*\\))\\s*\\]`, 'g');
  const rest = selector.replace(by === 'css' ? css : xpath, '');
  if (by === 'css' ? !/^[\p{L}\p{N}_#.*>,+~ -]*$/u.test(rest) : !/^\.?\/[\p{L}\p{N}_/*-]+$/u.test(rest)) {
    throw new Error('仅支持常用 CSS 或 XPath 结构及公开定位属性');
  }
}

// Sent as a fixed function declaration. All caller data travels as CDP values.
function inspectControls({ by, selector, keyword, origin }) {
  if (location.origin !== origin || !/^https?:$/.test(location.protocol)) return { changed: true };
  const visible = el => {
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const disabled = el => el.matches(':disabled') || !!el.closest('[aria-disabled="true" i], [inert]');
  if (selector) {
    let nodes;
    try {
      nodes = by === 'css' ? document.querySelectorAll(selector)
        : document.evaluate(selector, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    } catch { return { invalid: true }; }
    const count = by === 'css' ? nodes.length : nodes.snapshotLength;
    let visibleCount = 0, disabledCount = 0;
    const checkedCount = Math.min(count, 500);
    for (let i = 0; i < checkedCount; i++) {
      const el = by === 'css' ? nodes[i] : nodes.snapshotItem(i);
      if (visible(el)) visibleCount++;
      if (disabled(el)) disabledCount++;
    }
    return { count, checkedCount, visibleCount, disabledCount, visible: visibleCount > 0, disabled: disabledCount > 0 };
  }

  const controls = 'button, a[href], input, select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="combobox"], [role="menuitem"], [role="textbox"]';
  const attrs = ['data-testid', 'data-test', 'data-cy', 'id', 'name', 'aria-label', 'placeholder', 'title'];
  const elements = [];
  const candidates = document.querySelectorAll(controls);
  for (let i = 0; i < Math.min(candidates.length, 800) && elements.length < 60; i++) {
    const el = candidates[i];
    const tag = el.localName;
    if (!/^[a-z][a-z0-9-]*$/.test(tag) || el.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
    if (el.closest('[contenteditable], [data-private], [data-sensitive]') || el.matches('input:is([type="hidden"], [type="password"], [type="file"])')) continue;
    if (/(?:password|one-time-code|cc-|webauthn)/i.test(el.getAttribute('autocomplete') || '')) continue;
    const info = {};
    let privateField = false;
    for (const key of attrs) {
      const raw = el.getAttribute(key);
      const text = publicText(raw);
      if (raw && !text && /^(input|select|textarea)$/.test(tag)) privateField = true;
      if (text && text === raw && text.length <= 64 && /^[\p{L}\p{N}_.: -]+$/u.test(text)) info[key] = text;
    }
    if (privateField) continue;
    const shown = visible(el);
    let label = info['aria-label'] || info.placeholder || info.title;
    // Only short, direct action captions. Never read form values, editable
    // text, option text, hrefs, HTML or arbitrary container text.
    if (!label && shown && !el.closest('input,textarea,select,option,[role="textbox"],[role="combobox"]') && el.matches('button,a,summary,[role="button"],[role="tab"],[role="menuitem"]')) {
      const node = el.firstChild;
      if (node?.nodeType === 3 && node.length <= 60) label = publicText(node.data);
    }
    label ||= info.name || info.id || info['data-testid'] || info['data-test'] || info['data-cy'] || tag;
    if (keyword && ![tag, label, ...Object.values(info)].some(s => s.toLowerCase().includes(keyword))) continue;

    let css, xpath;
    for (const [key, text] of Object.entries(info)) {
      const suffix = key === 'id' && /^[A-Za-z_][\w-]*$/.test(text) ? '#' + text : `[${key}="${text}"]`;
      const candidate = suffix.startsWith('#') ? suffix : tag + suffix;
      const matches = document.querySelectorAll(candidate);
      if (matches.length !== 1 || matches[0] !== el) continue;
      css = candidate;
      xpath = `//${tag}[@${key}="${text}"]`;
      break;
    }
    const positional = !css;
    if (positional) {
      const parts = [];
      for (let current = el; current && parts.length < 18; current = current.parentElement) {
        const name = current.localName;
        if (!/^[a-z][a-z0-9-]*$/.test(name)) break;
        let index = 1;
        for (let prev = current.previousElementSibling; prev; prev = prev.previousElementSibling) {
          if (prev.localName === name) index++;
        }
        parts.unshift({ name, index });
      }
      if (parts[0]?.name !== 'html') continue;
      css = parts.map(p => `${p.name}:nth-of-type(${p.index})`).join(' > ');
      xpath = parts.map(p => `/${p.name}[${p.index}]`).join('');
      if (css.length > 512 || document.querySelector(css) !== el) continue;
    }
    const result = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    if (result.snapshotLength !== 1 || result.snapshotItem(0) !== el) continue;
    elements.push({ tag, label, by, selector: by === 'css' ? css : xpath, css, xpath, positional, visible: shown, disabled: disabled(el) });
  }
  return { elements };
}

const declaration = `function(options) { ${publicText.toString()} return (${inspectControls.toString()})(options); }`;

function inspectTab(port, page, options) {
  if (typeof WebSocket !== 'function') throw new Error('当前运行环境不支持内置 WebSocket');
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://${HOST}:${port}/devtools/page/${page.id}`);
    const failure = new Error('无法读取所选网页，请重新选择标签页');
    const timer = setTimeout(() => finish(new Error('只读网页探索超时')), 5000);
    let step = 0, done = false;
    function finish(error, result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.close();
      if (error) reject(error);
      else resolve(result);
    }
    function send(method, params = {}) {
      socket.send(JSON.stringify({ id: ++step, method, params }));
    }
    socket.onerror = socket.onclose = () => finish(failure);
    socket.onopen = () => send('Page.getFrameTree');
    socket.onmessage = event => {
      try {
        if (typeof event.data !== 'string' || event.data.length > MAX_BYTES) return finish(failure);
        const { id, error, result } = JSON.parse(event.data);
        if (done || id !== step) return;
        if (error || !result) return finish(failure);
        if (id === 1) {
          const frame = result.frameTree.frame;
          if (!TAB.test(frame.id) || new URL(frame.url).origin !== options.origin) return finish(failure);
          send('Page.createIsolatedWorld', { frameId: frame.id });
        } else if (id === 2) {
          if (!Number.isInteger(result.executionContextId)) return finish(failure);
          send('Runtime.callFunctionOn', {
            executionContextId: result.executionContextId, functionDeclaration: declaration,
            arguments: [{ value: options }], returnByValue: true, silent: true,
          });
        } else {
          const value = result.result?.value;
          if (result.exceptionDetails || !value || value.changed) return finish(failure);
          if (value.invalid) return finish(new Error('CSS 或 XPath 选择器格式无效'));
          if (options.selector ? !Number.isSafeInteger(value.count) : !Array.isArray(value.elements)) return finish(failure);
          finish(null, value);
        }
      } catch { finish(failure); }
    };
  });
}

async function explore({ port, tabId = '', by = 'css', selector = '', keyword = '' } = {}) {
  if (typeof port === 'string' && /^[1-9]\d{3,4}$/.test(port)) port = Number(port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('请输入 1024–65535 之间的本机调试端口');
  if (typeof tabId !== 'string' || (tabId && !TAB.test(tabId))) throw new Error('标签页 ID 无效');
  if (!['css', 'xpath'].includes(by)) throw new Error('仅支持 css 或 xpath');
  if (typeof keyword !== 'string' || keyword.length > 100 || typeof selector !== 'string' || selector.length > 512) throw new Error('搜索词或定位器无效或过长');
  if (selector && (!tabId || !selector.trim())) throw new Error('请选择标签页并提供有效定位器');
  if (selector) checkSelector(by, selector.trim());
  const pages = await pagesAt(port);
  keyword = keyword.trim().toLowerCase();
  if (!tabId) return { pages: pages.filter(p => !keyword || `${p.title} ${p.url}`.toLowerCase().includes(keyword)) };
  const page = pages.find(p => p.id === tabId);
  if (!page) throw new Error('所选网页已关闭或不可用，请重新选择标签页');
  return inspectTab(port, page, { by, selector: selector.trim(), keyword, origin: new URL(page.url).origin });
}

module.exports = { explore };
