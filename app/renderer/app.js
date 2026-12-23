// 流程画布(独立版) 渲染层
// 代码主体提取自运营中心 src/renderer/app.js 的动作编辑(拖拽式 RPA)模块,
// 这里只保留该模块需要的最小外壳: api / state / toast / render / navigate。
const api = window.hubApi;

const state = {
  route: 'action-editor',
  actionEditor: null
};

const container = document.querySelector('#route-container');
const platformTabs = document.querySelector('#platform-tabs');

const escapeHtml = (value = '') => String(value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#039;');

function toast(message, type = 'success') {
  const item = document.createElement('div');
  item.className = `toast ${type === 'error' ? 'error' : ''}`;
  item.textContent = message;
  document.querySelector('#toast-region').append(item);
  setTimeout(() => item.remove(), 4200);
}

// 独立版只有流程画布一个页面, navigate 仅用于兼容模块内的跳转调用
function navigate(route) {
  if (route !== 'action-editor') return;
  state.route = 'action-editor';
  render();
}

function render() {
  // 重绘会重建 DOM 导致滚动条归零; 三栏先记位置, 绘完恢复
  const aeScrollKeep = (() => {
    const keep = {};
    container.querySelectorAll('[data-ae-canvas], [data-ae-props], [data-ae-library]').forEach((el) => {
      keep[el.dataset.aeCanvas !== undefined ? 'canvas' : (el.dataset.aeProps !== undefined ? 'props' : 'library')] = { top: el.scrollTop, left: el.scrollLeft };
    });
    return keep;
  })();
  renderWorkspaceTabs();
  container.innerHTML = actionEditorTemplate();
  bindActionEditorEvents();
  window.dispatchEvent(new Event('canvas:render'));
  const map = { canvas: '[data-ae-canvas]', props: '[data-ae-props]', library: '[data-ae-library]' };
  Object.entries(aeScrollKeep).forEach(([key, pos]) => {
    const el = container.querySelector(map[key]);
    if (el) { el.scrollTop = pos.top; el.scrollLeft = pos.left; }
  });
}

function stopAeMouseTracking() {
  const editor = state.actionEditor;
  if (!editor || !editor.mouse || !editor.mouse.tracking || !api.actionEditor) return;
  editor.mouse.tracking = false;
  api.actionEditor.mouseTrackStop().catch(() => {});
}

// 与执行器一致，只沿当前句柄回溯，遇到重新连接就不再使用上一次的选页。
function aeWebContext() {
  const editor = state.actionEditor;
  const blocks = editor?.blocks || [];
  const index = blocks.findIndex(b => b.uid === editor.selectedUid);
  const handle = blocks[index]?.params?.handle || 'default';
  const ctx = { port: '', profile: '', matchBy: '', keyword: '', step: 0 };
  for (let i = index < 0 ? blocks.length - 1 : index; i >= 0; --i) {
    const {action, params: p} = blocks[i];
    if ((p.handle || 'default') !== handle) continue;
    if (action === 'web_select_page' && !ctx.step) {
      ctx.step = i + 1;
      ctx.matchBy = p.match_by || 'title';
      ctx.keyword = String(p.keyword || '').trim();
    }
    if (action === 'web_attach' || action === 'web_open') {
      if (action === 'web_attach') ctx.port = String(p.port || '9222').trim();
      else ctx.profile = String(p.user_profile || '').trim();
      break;
    }
  }
  return ctx;
}

function aeResolveAttachPort() { return aeWebContext().port; }

// 已打开窗口列表的友好显示: 平台对照 + URL 解码, 普通人也能看懂是哪扇窗口
const AE_PAGE_PLATFORMS = [
  ['fxg.jinritemai.com', '抖店'],
  ['jinritemai.com', '抖店'],
  ['sellers.taobao.com', '淘宝'],
  ['taobao.com', '淘宝'],
  ['tmall.com', '天猫'],
  ['pdd.cn', '拼多多'],
  ['yangkeduo.com', '拼多多'],
  ['jd.com', '京东'],
  ['vvic.com', '搜款网'],
  ['17zwd.com', '一起做网店'],
  ['1688.com', '1688'],
  ['amazon.', '亚马逊'],
  ['localhost:1420', '星辰RPA'],
  ['127.0.0.1:37301', '上架AUTO'],
];
function aeDecodeUrl(url) {
  try { return decodeURIComponent(url); } catch { return url; }
}
function aeFriendlyPageLine(page) {
  const raw = aeDecodeUrl(String(page.url || '').trim());
  if (!raw || raw.startsWith('data:')) return '内嵌页面(无网址)';
  if (raw.startsWith('file://')) return '本地页面 ' + raw.slice(7).replace(/\//g, '\\');
  try {
    const u = new URL(raw);
    const host = u.hostname + (u.port ? ':' + u.port : '');
    const path = u.pathname && u.pathname !== '/' ? u.pathname : '';
    for (const [key, name] of AE_PAGE_PLATFORMS) {
      if (host.includes(key)) return name + ' · ' + host + path;
    }
    return host + path;
  } catch { return raw.slice(0, 60); }
}

function stopAeWebCapture(status) {
  const editor = state.actionEditor;
  if (!editor || !editor.webCapture || !api.actionEditor) return;
  editor.webCapture.active = false;
  aeCaptureStatus(status || 'idle', AE_WEBCAP_STATUS_TEXT[status || 'idle']);
  api.actionEditor.webCaptureStop().catch(() => {});
}

function aeCaptureStatus(status, message) {
  const cap = state.actionEditor.webCapture;
  cap.status = status;
  cap.message = message;
  const text = document.getElementById('ae-webcap-text');
  if (text) text.textContent = message;
  document.getElementById('ae-webcap-dot')?.classList.toggle('is-live', status === 'ready');
  updateAeWebCapButton();
}

async function startAeWebCapture(tab = null) {
  const editor = state.actionEditor;
  if (!editor || !api.actionEditor || editor.running) return;
  if (editor.webCapture.active) return;
  const ctx = aeWebContext();
  if (tab) Object.assign(ctx, {port: tab.port, matchBy: 'tab', keyword: tab.id});
  const cap = editor.webCapture;
  Object.assign(cap, {active: true, ctx, port: ctx.port, launchProfile: ctx.profile, uid: editor.selectedUid});
  document.getElementById('ae-capture-pages')?.remove();
  aeCaptureStatus('wait', `正在连接${ctx.port ? '端口 ' + ctx.port : '浏览器'}…`);
  // 捕获用途: 填写类动作点到输入框外壳时, 探针自动落到内部真正的 input/textarea
  const purposeBlock = editor.blocks.find((block) => block.uid === editor.selectedUid);
  const purpose = purposeBlock ? purposeBlock.action : '';
  try {
    await api.actionEditor.webCaptureStart({ ...ctx, purpose });
  } catch (error) {
    cap.active = false;
    aeCaptureStatus('idle', '捕捉启动失败：' + error.message);
  }
}

function aeChooseCapturePage({port, pages = []}) {
  const editor = state.actionEditor;
  const {ctx, uid} = editor.webCapture;
  const reason = ctx.matchBy === 'tab' ? '原页面已关闭' :
    `第 ${ctx.step} 步「选择页面/窗口」未能唯一匹配「${ctx.keyword}」`;
  const message = `端口 ${port} · ${reason}`;
  aeCaptureStatus('idle', message);
  if (!pages.length) return toast('该端口没有可选网页，请打开目标页面后重新捕捉', 'warn');
  document.getElementById('ae-capture-pages')?.remove();
  const mask = document.createElement('div');
  mask.id = 'ae-capture-pages';
  mask.className = 'ae-modal-mask';
  mask.innerHTML = `<div class="ae-modal" style="width:500px;max-width:90vw;overflow-wrap:anywhere">
    <p class="ae-modal-title">选择本次捕捉的网页</p>
    <p>${escapeHtml(message)}</p><p>仅用于本次捕捉和校验，不修改流程中保存的页面。</p>
    <div class="ae-page-list" style="max-height:45vh;overflow:auto"></div>
    <div class="ae-modal-btns"><button type="button" class="secondary-button">取消</button></div></div>`;
  mask.querySelector('button').onclick = () => mask.remove();
  for (const page of pages) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'ae-page-item';
    item.innerHTML = `<span class="ae-page-item-title">${escapeHtml(page.title || '无标题')}</span>
      <span class="ae-page-item-url">${escapeHtml(page.url || '')}</span>`;
    item.onclick = () => {
      mask.remove();
      if (editor.selectedUid === uid) void startAeWebCapture({port, id: page.id});
    };
    mask.querySelector('.ae-page-list').append(item);
  }
  document.body.append(mask);
}

// ==================== 捕获确认弹窗(影刀式元素编辑器) ====================
function openAeCaptureConfirm(data) {
  const editor = ensureAeState();
  const meta = data.meta || {};
  const chain = Array.isArray(data.chain) && data.chain.length ? data.chain : [];
  const level = chain.length - 1;
  editor.captureConfirm = {
    selector: data.selector || '',
    meta,
    chain,
    level,
    rows: aeRowsFromLevel(chain, level),
    customSeq: 0,
    mode: 'css',
    tab: 'locate',
    probe: null,
    name: aeFriendlyElemName(meta)
  };
  // 文本类匹配 CSS 表达不了, 默认勾选文本行时直接以 XPath 起步
  if (editor.captureConfirm.rows.some((row) => row.checked && row.kind === 'text')) editor.captureConfirm.mode = 'xpath';
  render();
}

// 用普通人看得懂的方式称呼捕捉到的元素: 按钮「确认信息」/ 输入框 #kw / 链接 等
function aeFriendlyElemName(meta) {
  const tag = String((meta && meta.tag) || '').toLowerCase();
  const tagLabel = {
    button: '按钮', input: '输入框', textarea: '多行输入框', select: '下拉框',
    a: '链接', img: '图片', span: '文字', p: '文字', li: '列表项',
    label: '标签', svg: '图标', div: '区域', section: '区域', table: '表格'
  }[tag] || (tag ? tag : '元素');
  const text = String((meta && meta.text) || '').trim();
  if (text) return `${tagLabel}「${text.slice(0, 20)}」`;
  const id = String((meta && meta.id) || '').trim();
  if (id) return `${tagLabel} #${id}`;
  return tagLabel;
}

function aeRowsFromLevel(chain, level) {
  const attrs = chain.length && chain[level] ? (chain[level].attrs || []) : [];
  // 默认只勾选稳定属性; innerText/位置下标这类动态值默认不勾(抖店轮播文字教训), 需要时手动勾
  const STABLE_ATTRS = new Set(['id', 'class', 'name', 'role', 'type', 'placeholder', 'href', 'src', 'title', 'alt']);
  // 有 id 时只勾选 id: 最稳定的锚点, 避免 class/placeholder 叠加导致选择器臃肿易碎
  const hasId = attrs.some((a) => a.name === 'id' && String(a.value || '').trim() !== '');
  return attrs.map((a, i) => ({
    key: 'r' + i,
    name: a.name,
    kind: a.kind || 'attr',
    value: a.value,
    mode: '等于',
    checked: hasId ? a.name === 'id' : ((a.kind || 'attr') !== 'pos' && STABLE_ATTRS.has(a.name))
  }));
}

function aeCssIdent(v) { return String(v).replace(/([ #;?%&,.+*~':"!^$[\]()=>|/@])/g, '\\$1'); }
function aeCssAttrEscape(v) { return String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }
function aeXpathStr(v) {
  const s = String(v);
  if (!s.includes('"')) return '"' + s + '"';
  if (!s.includes("'")) return "'" + s + "'";
  return 'concat("' + s.split('"').join('", \'"\', "') + '")';
}

// 依据勾选的属性行实时生成 CSS / XPath 定位表达式
function aeBuildLocator(cc) {
  const chain = cc.chain || [];
  const fallback = cc.selector || '';
  if (!chain.length) return { css: fallback, xpath: '', textBlocked: false };
  const L = Math.max(0, Math.min(cc.level == null ? chain.length - 1 : cc.level, chain.length - 1));
  const active = (cc.rows || []).filter((r) => r.checked && String(r.value).trim() !== '');
  if (!active.length) return { css: fallback, xpath: '', textBlocked: false };
  const tag = chain[L].tag || '*';
  const cssPreds = [];
  const xpathPreds = [];
  for (const r of active) {
    const v = String(r.value).trim();
    if (r.kind === 'pos') {
      const n = parseInt(v, 10);
      if (Number.isNaN(n) || n < 0) continue;
      if (r.name === 'index-of-type') xpathPreds.push('[' + (n + 1) + ']');
      else xpathPreds.push('[position()=' + (n + 1) + ']');
      continue;
    }
    if (r.kind === 'text') {
      const xs = aeXpathStr(v);
      if (r.mode === '等于') xpathPreds.push('[normalize-space(.)=' + xs + ']');
      else if (r.mode === '开头是') xpathPreds.push('[starts-with(normalize-space(.),' + xs + ')]');
      else if (r.mode === '结尾是') xpathPreds.push('[substring(normalize-space(.),string-length(normalize-space(.))-' + (v.length - 1) + ')=' + xs + ']');
      else xpathPreds.push('[contains(.,' + xs + ')]');
      continue;
    }
    if (r.name === 'class') {
      const tokens = v.split(/\s+/).filter(Boolean);
      cssPreds.push(tokens.map((t) => '.' + aeCssIdent(t)).join(''));
      for (const t of tokens) xpathPreds.push('[contains(concat(\' \',normalize-space(@class),\' \'),' + aeXpathStr(' ' + t + ' ') + ')]');
      continue;
    }
    const ve = aeCssAttrEscape(v);
    if (r.mode === '等于') {
      if (r.name === 'id') cssPreds.push('#' + aeCssIdent(v));
      else cssPreds.push('[' + r.name + '="' + ve + '"]');
      xpathPreds.push('[@' + r.name + '=' + aeXpathStr(v) + ']');
    } else if (r.mode === '包含') {
      cssPreds.push('[' + r.name + '*="' + ve + '"]');
      xpathPreds.push('[contains(@' + r.name + ',' + aeXpathStr(v) + ')]');
    } else if (r.mode === '开头是') {
      cssPreds.push('[' + r.name + '^="' + ve + '"]');
      xpathPreds.push('[starts-with(@' + r.name + ',' + aeXpathStr(v) + ')]');
    } else {
      cssPreds.push('[' + r.name + '$="' + ve + '"]');
      xpathPreds.push('[substring(@' + r.name + ',string-length(@' + r.name + ')-' + (v.length - 1) + ')=' + aeXpathStr(v) + ']');
    }
  }
  // 捕捉只保存最近 8 层祖先，深层控件不能把截断的路径当作 body 的直接子节点。
  const anchored = active.some(r => r.name === 'id' && r.mode === '等于');
  const namedButton = tag === 'button' && active.some(r => r.kind === 'text' && r.mode === '等于');
  let cssPrefix = '';
  const xpathSegs = [];
  for (let i = 0; i < L; i++) {
    const lv = chain[i];
    cssPrefix += (lv.tag || 'div') + ':nth-of-type(' + (lv.indexOfType + 1) + ') > ';
    xpathSegs.push((lv.tag || 'div') + '[' + (lv.indexOfType + 1) + ']');
  }
  const css = (anchored ? '' : cssPrefix) + tag + cssPreds.join('');
  const xpath = '//' + (anchored || namedButton ? '' : xpathSegs.map(segment => segment + '/').join('')) + tag + xpathPreds.join('');
  return { css, xpath, textBlocked: active.some((r) => r.kind === 'text') };
}

// 当前生效的定位表达式: XPath 模式下优先 XPath, 否则回退 CSS(含原始捕获值兜底)
function aeCurrentLocator(cc) {
  const locator = aeBuildLocator(cc);
  if (cc.mode === 'xpath' && locator.xpath) return { by: 'xpath', selector: locator.xpath };
  return { by: 'css', selector: locator.css };
}

function aeColumnPickerHtml(cp) {
  const activeTab = cp.tab === 'sku' ? 'sku' : 'product';
  const groups = [
    ['product', '商品信息', cp.items.filter((item) => item.tag === '商品列')],
    ['sku', 'SKU信息', cp.items.filter((item) => item.tag === 'SKU列')],
  ];
  const tabBar = `<div class="ae-colpick-tabs">${groups.map(([key, title, items]) =>
    `<button type="button" class="ae-colpick-tab${activeTab === key ? ' is-on' : ''}" data-ae-colpick-tab="${key}">${escapeHtml(title)} · ${items.length} 列</button>`).join('')}</div>`;
  const rows = groups.map(([key, title, items]) => items.map((item) => `
      <button type="button" class="ae-colpick-item${cp.selected === item.name ? ' is-on' : ''}" data-ae-colpick-name="${escapeHtml(item.name)}" data-ae-colpick-tag="${key}" style="display:${key === activeTab ? '' : 'none'}">
        <span class="ae-colpick-name">${escapeHtml(item.name)}</span>
        <span class="ae-colpick-sample${item.sample ? '' : ' is-empty'}" title="${escapeHtml(item.sample || '')}">${escapeHtml(item.sample || '(暂无示例值)')}</span>
      </button>`).join('')).join('');
  return `<div class="ae-modal-mask" data-ae-colpick-close>
    <div class="ae-modal ae-colpick-modal" role="dialog" aria-label="选择列名">
      <div class="ae-cc-head">
        <p class="ae-modal-title">选择列名</p>
        <button type="button" class="ae-cc-x" data-ae-colpick-close title="关闭">×</button>
      </div>
      ${tabBar}
      <input type="text" class="ae-colpick-search" data-ae-colpick-search placeholder="输入关键字过滤, 如: 路径 / 颜色" />
      <div class="ae-colpick-body"><div class="ae-colpick-list">${rows}</div><p class="ae-colpick-empty" style="display:none"></p></div>
      <p class="ae-colpick-hint">点击列名即填入参数并关闭 · 数据来自当前已同步的商品数据表, 表头随上传更新</p>
    </div>
  </div>`;
}

function aeKeyKeyboardHtml(kk) {
  // 值一律用引擎(pyautogui)认可的按键名: 全小写, 如 ctrl / v / pageup / f1
  const MODS = [{ v: 'ctrl', t: 'Ctrl' }, { v: 'alt', t: 'Alt' }, { v: 'shift', t: 'Shift' }, { v: 'win', t: 'Win' }];
  const modTitle = { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', win: 'Win' };
  const modRow = MODS.map((m) => `<button type="button" class="ae-kb-mod${kk.mods.includes(m.v) ? ' is-on' : ''}" data-ae-kb-mod="${m.v}">${m.t}</button>`).join('');
  const preview = kk.mods.length
    ? `<b>${escapeHtml(kk.mods.map((m) => modTitle[m] || m).join(' + '))}</b> + <i>点一个主键完成</i>`
    : '<i>可先点修饰键(可选), 再点一个主键; 直接点主键 = 单键</i>';
  // keyBtn(引擎值, 样式, 显示名): 显示名可省略, 省略时显示引擎值
  const keyBtn = (v, cls, t) => `<button type="button" class="ae-kb-key${cls ? ' ' + cls : ''}" data-ae-kb-key="${escapeHtml(v)}">${escapeHtml(t || v)}</button>`;
  const fRow = Array.from({ length: 12 }, (_, i) => keyBtn('f' + (i + 1), '', 'F' + (i + 1))).join('');
  const digitRow = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].map((k) => keyBtn(k, '', k)).join('');
  const letterRows = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'].map((row) =>
    `<div class="ae-kb-row">${row.split('').map((k) => keyBtn(k, '', k.toUpperCase())).join('')}</div>`).join('');
  const fnKeys = [['esc', 'Esc'], ['tab', 'Tab'], ['space', '␣ Space'], ['enter', 'Enter'], ['backspace', 'Backspace'], ['delete', 'Delete'], ['insert', 'Insert'], ['home', 'Home'], ['end', 'End'], ['pageup', 'PgUp'], ['pagedown', 'PgDn']];
  const fnRow = fnKeys.map(([v, t]) => keyBtn(v, 'ae-kb-wide', t)).join('');
  const arrowRow = [['up', '↑'], ['left', '←'], ['down', '↓'], ['right', '→']].map(([v, t]) => keyBtn(v, 'ae-kb-arrow', t)).join('');
  return `<div class="ae-modal-mask" data-ae-kb-close>
    <div class="ae-modal ae-kb-modal" role="dialog" aria-label="虚拟键盘">
      <div class="ae-cc-head">
        <p class="ae-modal-title">虚拟键盘 · 组合键</p>
        <button type="button" class="ae-cc-x" data-ae-kb-close title="关闭">×</button>
      </div>
      <p class="ae-kb-preview">${preview}</p>
      <div class="ae-kb-mods">${modRow}</div>
      <div class="ae-kb-section"><p class="ae-kb-cap">F 键</p><div class="ae-kb-row">${fRow}</div></div>
      <div class="ae-kb-section"><p class="ae-kb-cap">数字</p><div class="ae-kb-row">${digitRow}</div></div>
      <div class="ae-kb-section"><p class="ae-kb-cap">字母</p>${letterRows}</div>
      <div class="ae-kb-section"><p class="ae-kb-cap">功能键</p><div class="ae-kb-row ae-kb-row-wrap">${fnRow}</div></div>
      <div class="ae-kb-section"><p class="ae-kb-cap">方向键</p><div class="ae-kb-row ae-kb-arrows">${arrowRow}</div></div>
      <p class="ae-kb-hint">点击主键即按「修饰键+主键」自动拼好填入(如 Ctrl+V), 无需输入 + 号 · Esc 关闭</p>
    </div>
  </div>`;
}

function aeCaptureConfirmHtml(cc) {
  const shown = aeCurrentLocator(cc).selector;
  const chainRows = (cc.chain || []).map((lv, i) => {
    const bits = [];
    if (lv.id) bits.push('#' + lv.id);
    if (lv.cls) bits.push('.' + String(lv.cls).split(/\s+/).slice(0, 2).join('.'));
    const textAttr = (lv.attrs || []).find((a) => a.name === 'innerText');
    if (textAttr) bits.push('innerText="' + String(textAttr.value).slice(0, 12) + '"');
    const isTarget = i === cc.level;
    return `<div class="ae-cc-chain-row${isTarget ? ' is-on' : ''}" data-ae-cc-level="${i}">
      <span class="ae-cc-chain-check">${isTarget ? '☑' : '☐'}</span>
      <span class="ae-cc-chain-tag">&lt;${escapeHtml(lv.tag || 'div')}${bits.length ? ' ' + escapeHtml(bits.join(' ')) : ''} /&gt;</span>
    </div>`;
  }).join('');
  const attrRows = (cc.rows || []).map((r, i) => {
    const nameCell = r.custom
      ? `<input type="text" class="ae-cc-name" data-ae-cc-rowname="${i}" value="${escapeHtml(r.name)}" placeholder="属性名" />`
      : `<span class="ae-cc-name">${escapeHtml(r.name)}</span>`;
    const modeCell = r.kind === 'pos'
      ? '<span class="ae-cc-mode">等于</span>'
      : `<select class="ae-cc-mode" data-ae-cc-rowmode="${i}">${['等于', '包含', '开头是', '结尾是'].map((m) => `<option ${r.mode === m ? 'selected' : ''}>${m}</option>`).join('')}</select>`;
    const delCell = r.custom ? `<button type="button" class="ae-cc-del" data-ae-cc-rowdel="${i}" title="删除此行">×</button>` : '<span></span>';
    return `<div class="ae-cc-trow">
      <input type="checkbox" data-ae-cc-rowcheck="${i}" ${r.checked ? 'checked' : ''} />
      ${nameCell}
      ${modeCell}
      <input type="text" class="ae-cc-val" data-ae-cc-rowval="${i}" value="${escapeHtml(r.value)}" ${r.kind === 'pos' ? 'disabled' : ''} />
      ${delCell}
    </div>`;
  }).join('');
  const probeHtml = !cc.probe ? '' : cc.probe.state === 'checking'
    ? '<span class="ae-cc-probe is-checking">校验中…</span>'
    : cc.probe.state === 'ok'
      ? `<span class="ae-cc-probe is-ok">✓ ${escapeHtml(cc.probe.message)}</span>`
      : `<span class="ae-cc-probe is-fail">✗ ${escapeHtml(cc.probe.message)}</span>`;
  const tabBar = `<div class="ae-cc-tabs">
      <button type="button" class="ae-cc-tab${cc.tab === 'preview' ? ' is-on' : ''}" data-ae-cc-tab="preview">👁 预览</button>
      <button type="button" class="ae-cc-tab${cc.tab === 'locate' ? ' is-on' : ''}" data-ae-cc-tab="locate">🎯 精准定位</button>
      <button type="button" class="ae-cc-tab is-disabled" disabled title="需要云端 AI 服务, 离线版暂不可用">✨ AI辅助定位</button>
      <span class="ae-cc-tabs-right">
        <button type="button" class="secondary-button ae-cc-verify" data-ae-cc-probe>校验元素</button>${probeHtml}
      </span>
    </div>`;
  const locatePane = cc.tab === 'locate'
    ? `<div class="ae-cc-body">
        <div class="ae-cc-chain">
          <p class="ae-cc-pane-title">结构链(点击切换定位层级)</p>
          <div class="ae-cc-chain-list">${chainRows || '<p class="ae-cc-empty">无层级数据</p>'}</div>
          <button type="button" class="ae-cc-addattr" data-ae-cc-addrow>＋ 添加属性</button>
        </div>
        <div class="ae-cc-table">
          <div class="ae-cc-trow ae-cc-thead"><span></span><span>属性名</span><span>匹配方式</span><span>属性值</span><span></span></div>
          ${attrRows || '<p class="ae-cc-empty">该层级无可用属性</p>'}
        </div>
      </div>`
    : '';
  const previewPane = cc.tab === 'preview'
    ? `<div class="ae-cc-preview">
        <p>在 RPA 浏览器中高亮显示当前定位表达式匹配到的第一个元素(红框闪烁约 1.6 秒)。</p>
        <button type="button" class="secondary-button" data-ae-cc-flash>在浏览器中高亮</button>
        <p class="ae-cc-locator-preview">${escapeHtml(shown || '(无定位表达式)')}</p>
      </div>`
    : '';
  const modeRow = `<div class="ae-cc-modebar">
      <label><input type="radio" name="ae-cc-mode" value="css" ${cc.mode === 'css' ? 'checked' : ''} /> 默认选择器(CSS)</label>
      <label><input type="radio" name="ae-cc-mode" value="xpath" ${cc.mode === 'xpath' ? 'checked' : ''} /> XPath</label>
      <code class="ae-cc-locator">${escapeHtml(shown || '-')}</code>
    </div>`;
  // 易失效提示: 依赖动态文字或大量位置下标的定位, 页面一变就找不到元素
  const built = aeBuildLocator(cc);
  const activeSel = cc.mode === 'xpath' ? built.xpath : built.css;
  const positionalCount = activeSel ? (activeSel.match(/nth-of-type|\[\d+\]|\[position\(\)=/g) || []).length : 0;
  const hasStableAnchor = activeSel ? /@[a-zA-Z]|#[\w-]|\.[a-zA-Z]/.test(activeSel) : false;
  const stateClassHit = activeSel ? /(focused|focus|active|hover|selected|checked)/.test(activeSel) : false;
  const fragile = Boolean(activeSel) && (built.textBlocked || stateClassHit || (!hasStableAnchor && positionalCount >= 2) || positionalCount >= 4);
  const fragileWhy = built.textBlocked ? '元素文字' : stateClassHit ? '点击/悬停状态类(如 -focused), 执行时元素未被点击, 该类不存在' : '页面位置';
  const fragileRow = fragile
    ? `<p class="ae-cc-fragile">⚠ 当前定位依赖${fragileWhy}, 页面变化后容易失效。建议到「精准定位」勾选 id / name 等稳定属性, 或点「校验元素」确认后再完成。</p>`
    : '';
  return `<div class="ae-modal-mask" data-ae-cc-close>
    <div class="ae-modal ae-cc-modal" role="dialog" aria-label="元素编辑器">
      <div class="ae-cc-head">
        <p class="ae-modal-title">元素编辑器</p>
        <div class="ae-cc-head-actions">
          <button type="button" class="secondary-button" data-ae-cc-recapture>↻ 重新捕获</button>
          <button type="button" class="ae-cc-x" data-ae-cc-cancel title="关闭">×</button>
        </div>
      </div>
      <label class="ae-prop-row"><span>元素名称</span><input type="text" data-ae-cc="name" value="${escapeHtml(cc.name || '')}" /></label>
      ${tabBar}
      ${locatePane}
      ${previewPane}
      ${modeRow}
      ${fragileRow}
      <div class="ae-modal-actions">
        <button type="button" class="secondary-button" data-ae-cc-cancel>取消</button>
        <button type="button" class="secondary-button" data-ae-cc-continue>保存并继续</button>
        <button type="button" class="primary-button" data-ae-cc-confirm>完成</button>
      </div>
    </div>
  </div>`;
}

function aeEnclosingLoopVar(uid) {
  const editor = ensureAeState();
  const stack = [];
  for (const b of editor.blocks) {
    if (b.action === 'loop_start') stack.push(String((b.params && b.params.item_var) || '').trim() || '当前项');
    else if (b.action === 'loop_end') stack.pop();
    if (b.uid === uid) return stack[stack.length - 1] || '';
  }
  return '';
}

function bindAeCaptureConfirmEvents() {
  const editor = ensureAeState();
  if (!editor.captureConfirm) return;
  const close = () => { editor.captureConfirm = null; render(); };
  const writeBack = () => {
    const cur = editor.captureConfirm;
    const target = editor.blocks.find((block) => block.uid === editor.selectedUid);
    if (!target || !AE_WEB_ELE_ACTIONS.has(target.action)) {
      toast('选中块已不是网页元素动作, 未写入', 'error');
      close();
      return false;
    }
    const current = aeCurrentLocator(cur);
    const selector = current.selector.trim();
    if (!selector) { toast('定位表达式为空, 请至少勾选一个属性', 'error'); return false; }
    const name = (container.querySelector('[data-ae-cc="name"]')?.value || '').trim();
    target.params.by = current.by;
    target.params.selector = selector;
    target.params.__elemName__ = name;
    if (target.action === 'sku_color_img') {
      const itemVar = aeEnclosingLoopVar(target.uid) || '当前项';
      let sel = target.params.selector || '';
      let replaced = false;
      for (const row of (cur.rows || [])) {
        if (row.checked && row.kind === 'text' && row.value && sel.includes(row.value)) {
          sel = sel.split(row.value).join('{{var:' + itemVar + '}}');
          replaced = true;
        }
      }
      target.params.selector = sel;
      if (replaced) appendAeLog('传图位置里的颜色文字已自动换成 {{var:' + itemVar + '}}, 循环时每轮自动替换', 'ok');
      else appendAeLog('未识别到颜色文字, 请把选择器里的颜色手动换成 {{var:' + itemVar + '}}', 'warn');
    }
    appendAeLog(`已确认元素: ${name || selector} (${selector})`, 'ok');
    return true;
  };
  container.querySelector('[data-ae-cc-confirm]')?.addEventListener('click', () => { if (writeBack()) close(); });
  container.querySelector('[data-ae-cc-continue]')?.addEventListener('click', async () => {
    if (!writeBack()) return;
    close();
    await startAeWebCapture();
  });
  container.querySelector('[data-ae-cc-recapture]')?.addEventListener('click', async () => {
    close();
    await startAeWebCapture();
  });
  container.querySelectorAll('[data-ae-cc-cancel]').forEach((btn) => btn.addEventListener('click', close));
  container.querySelector('[data-ae-cc-close]')?.addEventListener('mousedown', (event) => {
    if (event.target === event.currentTarget) close();
  });
  container.querySelectorAll('[data-ae-cc-tab]').forEach((btn) => btn.addEventListener('click', () => {
    editor.captureConfirm.tab = btn.dataset.aeCcTab;
    render();
  }));
  container.querySelectorAll('[data-ae-cc-level]').forEach((rowEl) => rowEl.addEventListener('click', () => {
    const cur = editor.captureConfirm;
    cur.level = Number(rowEl.dataset.aeCcLevel);
    cur.rows = aeRowsFromLevel(cur.chain, cur.level);
    cur.probe = null;
    if (cur.rows.some((row) => row.checked && row.kind === 'text')) cur.mode = 'xpath';
    render();
  }));
  container.querySelectorAll('[data-ae-cc-rowcheck]').forEach((el) => el.addEventListener('change', () => {
    const cur = editor.captureConfirm;
    const row = cur.rows[Number(el.dataset.aeCcRowcheck)];
    if (!row) return;
    row.checked = el.checked;
    if (row.checked && row.kind === 'text') cur.mode = 'xpath';
    cur.probe = null;
    render();
  }));
  container.querySelectorAll('[data-ae-cc-rowmode]').forEach((el) => el.addEventListener('change', () => {
    const cur = editor.captureConfirm;
    const row = cur.rows[Number(el.dataset.aeCcRowmode)];
    if (row) { row.mode = el.value; cur.probe = null; render(); }
  }));
  container.querySelectorAll('[data-ae-cc-rowval]').forEach((el) => el.addEventListener('change', () => {
    const cur = editor.captureConfirm;
    const row = cur.rows[Number(el.dataset.aeCcRowval)];
    if (row) { row.value = el.value; cur.probe = null; render(); }
  }));
  container.querySelectorAll('[data-ae-cc-rowname]').forEach((el) => el.addEventListener('change', () => {
    const cur = editor.captureConfirm;
    const row = cur.rows[Number(el.dataset.aeCcRowname)];
    if (row) { row.name = el.value.trim(); cur.probe = null; render(); }
  }));
  container.querySelectorAll('[data-ae-cc-rowdel]').forEach((el) => el.addEventListener('click', () => {
    const cur = editor.captureConfirm;
    cur.rows.splice(Number(el.dataset.aeCcRowdel), 1);
    cur.probe = null;
    render();
  }));
  container.querySelector('[data-ae-cc-addrow]')?.addEventListener('click', () => {
    const cur = editor.captureConfirm;
    cur.customSeq += 1;
    cur.rows.push({ key: 'c' + cur.customSeq, name: '', kind: 'attr', value: '', mode: '等于', checked: true, custom: true });
    cur.probe = null;
    render();
  });
  container.querySelectorAll('input[name="ae-cc-mode"]').forEach((el) => el.addEventListener('change', () => {
    if (el.checked) { editor.captureConfirm.mode = el.value; editor.captureConfirm.probe = null; render(); }
  }));
  container.querySelector('[data-ae-cc-probe]')?.addEventListener('click', async () => {
    const cur = editor.captureConfirm;
    const current = aeCurrentLocator(cur);
    const selector = current.selector.trim();
    if (!selector) { toast('定位表达式为空', 'error'); return; }
    cur.probe = { state: 'checking', message: '' };
    render();
    try {
      const result = await api.actionEditor.webProbe({ ...editor.webCapture.ctx, port: editor.webCapture.port, by: current.by, selector });
      if (result && result.ok) {
        const count = result.count || 0;
        const extra = count > 0 && result.first && result.first.text ? `「${String(result.first.text).slice(0, 20)}」` : '';
        cur.probe = count === 1
          ? { state: 'ok', message: `唯一匹配 ${extra}`.trim() }
          : { state: 'fail', message: count === 0 ? '匹配 0 个元素' : `匹配到 ${count} 个元素` };
      } else {
        cur.probe = { state: 'fail', message: (result && result.error) || '校验失败' };
      }
    } catch (error) {
      cur.probe = { state: 'fail', message: error.message || '校验出错' };
    }
    if (state.route === 'action-editor' && editor.captureConfirm) render();
  });
  container.querySelector('[data-ae-cc-flash]')?.addEventListener('click', async () => {
    const cur = editor.captureConfirm;
    const current = aeCurrentLocator(cur);
    const selector = current.selector.trim();
    if (!selector) { toast('定位表达式为空', 'error'); return; }
    try {
      const result = await api.actionEditor.webFlash({ ...editor.webCapture.ctx, port: editor.webCapture.port, by: current.by, selector });
      if (result && result.ok && result.count > 0) toast('已在浏览器中高亮', 'ok');
      else toast(result && result.count === 0 ? '没有匹配到元素' : ((result && result.error) || '高亮失败'), 'error');
    } catch (error) { toast('高亮失败: ' + (error.message || ''), 'error'); }
  });
  container.querySelector('.ae-modal')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target.matches('input') && !event.target.matches('[data-ae-cc-rowval], [data-ae-cc-rowname]')) {
      event.preventDefault();
      container.querySelector('[data-ae-cc-confirm]')?.click();
    }
  });
  container.querySelector('[data-ae-cc="name"]')?.select();
}

function updateAeWebCapButton() {
  const editor = state.actionEditor;
  if (!editor) return;
  container.querySelectorAll('[data-ae-webcap-toggle]').forEach((button) => {
    button.textContent = editor.webCapture.active ? '停止捕捉' : '开始捕捉';
    button.classList.toggle('is-capturing', editor.webCapture.active);
  });
}


// ===================== 动作编辑(拖拽式 RPA) =====================
const AE_LIBRARY = [
  { id: 'combo_sku_color_upload', label: '按颜色分类添加并传图', cat: '组合', icon: '🎨', desc: '已验证整套组合, 拖入即展开成完整循环: 读取商品数据存SKU图目录 → 读取SKU列表取颜色分类去重 → 每个颜色自动「添加颜色(平台库有的点选, 没有的可创建)」→ 按颜色传SKU图。前提: ①商品队列已上传同步且表里有「SKU图片路径」「颜色分类」列 ②前面已「附加已打开网页」并选中抖店发布页', params: [], combo: [
    { action: 'data_read_product', params: { product_no: '{{var:货号}}' } },
    { action: 'data_get_field', params: { source: '{{last}}', field: 'SKU图片路径', save_var: true, var_name: 'SKU图片路径' } },
    { action: 'data_read_skus', params: { product_no: '{{var:货号}}' } },
    { action: 'data_get_field', params: { source: '{{last}}', field: '颜色分类' } },
    { action: 'data_dedup', params: { source: '{{last}}' } },
    { action: 'loop_start', params: { mode: 'list', list_source: '', item_var: '颜色分类' } },
    { action: 'web_input', params: { by: 'xpath', selector: '(//div[contains(@class,"style_skuValueInput") and contains(@class,"forCreate") and not(contains(.,"尺码"))]//input[contains(@class,"ecom-g-cascader-input")])[1]', text: '{{var:颜色分类}}', timeout: '10', __elemName__: '添加颜色的搜索输入框' } },
    { action: 'wait', params: { seconds: '1.5' } },
    { action: 'web_exists', params: { by: 'xpath', selector: '(//*[contains(@class,"ecom-g-cascader-menu-item") and not(contains(@class,"disabled")) and contains(normalize-space(.),"{{var:颜色分类}}")])[1]', timeout: '5', __elemName__: '平台建议颜色项' } },
    { action: 'if_start', params: { left: '{{last}}', op: '==', right: '存在' } },
    { action: 'web_click', params: { by: 'xpath', selector: '(//*[contains(@class,"ecom-g-cascader-menu-item") and not(contains(@class,"disabled")) and contains(normalize-space(.),"{{var:颜色分类}}")])[1]', timeout: '10', __elemName__: '平台建议颜色项' } },
    { action: 'if_else', params: {} },
    { action: 'web_input', params: { by: 'xpath', selector: '//div[contains(@class,"popupFooter")]//input[contains(@class,"skuNameInput")]', text: '{{var:颜色分类}}', timeout: '10', __elemName__: '自定义颜色名称输入框' } },
    { action: 'web_click', params: { by: 'xpath', selector: '//div[contains(@class,"popupFooter")]//span[@data-kora="确认"]', timeout: '10', __elemName__: '绿色对勾确认' } },
    { action: 'wait', params: { seconds: '0.5' } },
    { action: 'web_click', params: { by: 'xpath', selector: '//div[contains(@class,"popupFooter")]//button[contains(.,"确定")]', timeout: '10', __elemName__: '确定按钮' } },
    { action: 'if_end', params: {} },
    { action: 'web_wait_ele', params: { by: 'xpath', selector: '(//div[contains(@class,"style_skuValueInput") and contains(.,"{{var:颜色分类}}") and not(contains(@class,"forCreate"))])[1]', timeout: '10', settle: '0.5', __elemName__: '新建的颜色行' } },
    { action: 'file_find', params: { folder: '{{var:SKU图片路径}}', contains: '{{var:颜色分类}}' } },
    { action: 'web_upload', params: { by: 'xpath', selector: '((//div[contains(@class,"style_skuValueInput") and contains(.,"{{var:颜色分类}}") and not(contains(@class,"forCreate"))])[1]//input[@type="file"])[1]', source: '{{last}}', count: '1', __elemName__: '该颜色的传图位置' } },
    { action: 'loop_end', params: {} }
  ] },
  { id: 'folder_create', label: '创建文件夹', cat: '文件', icon: '📁', desc: '在指定目录下新建文件夹', params: [
    { name: 'target_path', label: '父目录', type: 'path-folder' },
    { name: 'folder_name', label: '文件夹名称', type: 'text', placeholder: '如 work' }
  ] },
  { id: 'file_create', label: '新建文件', cat: '文件', icon: '📄', desc: '在指定目录创建文件', params: [
    { name: 'dst_path', label: '所在目录', type: 'path-folder' },
    { name: 'file_name', label: '文件名', type: 'text', placeholder: '如 report.txt' },
    { name: 'overwrite', label: '重名时覆盖', type: 'checkbox' }
  ] },
  { id: 'file_write', label: '写入文件', cat: '文件', icon: '✏️', desc: '覆盖或追加写入内容', params: [
    { name: 'file_path', label: '文件路径', type: 'path-file' },
    { name: 'msg', label: '内容', type: 'textarea' },
    { name: 'overwrite', label: '覆盖写入(关闭则为追加)', type: 'checkbox', default: true }
  ] },
  { id: 'file_read', label: '读取文件', cat: '文件', icon: '📖', desc: '读取内容供后续引用', params: [
    { name: 'file_path', label: '文件路径', type: 'path-file' }
  ] },
  { id: 'file_info', label: '文件信息', cat: '文件', icon: 'ℹ️', desc: '输出大小/时间等元信息', params: [
    { name: 'file_path', label: '文件路径', type: 'path-file' }
  ] },
  { id: 'file_exist', label: '判断文件存在', cat: '文件', icon: '❓', desc: '输出 存在/不存在', params: [
    { name: 'file_path', label: '文件路径', type: 'path-file' }
  ] },
  { id: 'clipboard_set', label: '写入剪贴板', cat: '剪贴板', icon: '📋', desc: '支持 {{last}} 引用上一步输出', params: [
    { name: 'text', label: '内容', type: 'textarea', placeholder: '支持 {{last}} 引用上一步输出' }
  ] },
  { id: 'clipboard_read', label: '读取剪贴板', cat: '剪贴板', icon: '📤', desc: '读取当前剪贴板文本', params: [] },
  { id: 'zip', label: '压缩文件夹', cat: '压缩', icon: '🗜️', desc: '打包为 zip', params: [
    { name: 'folder_path', label: '要压缩的文件夹', type: 'path-folder' },
    { name: 'compress_dir', label: '输出目录', type: 'path-folder' },
    { name: 'compress_name', label: '压缩包名称(不含.zip)', type: 'text' }
  ] },
  { id: 'unzip', label: '解压文件', cat: '压缩', icon: '📦', desc: '解压 zip 到目录', params: [
    { name: 'source_path', label: '压缩包路径', type: 'path-file' },
    { name: 'target_path', label: '解压到目录', type: 'path-folder' }
  ] },
  { id: 'keyboard_type', label: '键盘输入', cat: '桌面', icon: '⌨️', desc: '向当前焦点窗口输入文本(支持多行)', params: [
    { name: 'text', label: '输入文本', type: 'textarea' }
  ] },
  { id: 'hotkey', label: '组合键', cat: '桌面', icon: '🔑', desc: '如 ctrl+s / enter', params: [
    { name: 'keys', label: '按键组合', type: 'text', placeholder: '如 ctrl+s' }
  ] },
  { id: 'window_activate', label: '激活窗口', cat: '桌面', icon: '🪟', desc: '按类名/标题找到窗口并置前', params: [
    { name: 'cls', label: '窗口类名', type: 'text', placeholder: '如 Notepad' },
    { name: 'title', label: '窗口标题(可留空)', type: 'text' }
  ] },
  { id: 'window_maximize', label: '最大化窗口', cat: '桌面', icon: '⛶', desc: '按类名/标题找到窗口并在桌面最大化(最小化状态也能直接拉起)', params: [
    { name: 'cls', label: '窗口类名', type: 'text', placeholder: '如 Notepad' },
    { name: 'title', label: '窗口标题(可留空)', type: 'text' }
  ] },
  { id: 'window_close', label: '关闭窗口', cat: '桌面', icon: '✖️', desc: '按类名/标题关闭窗口', params: [
    { name: 'cls', label: '窗口类名', type: 'text', placeholder: '如 Notepad' },
    { name: 'title', label: '窗口标题(可留空)', type: 'text' }
  ] },
  { id: 'mouse_move', label: '移动鼠标', cat: '桌面', icon: '🖱️', desc: '移动鼠标到屏幕坐标', params: [
    { name: 'x', label: '屏幕 X 坐标', type: 'text', placeholder: '如 500' },
    { name: 'y', label: '屏幕 Y 坐标', type: 'text', placeholder: '如 300' }
  ] },
  { id: 'mouse_scroll', label: '滚动鼠标滚轮', cat: '桌面', icon: '🎡', desc: '先把鼠标移到指定位置再滚动滚轮; 位置留空时用最近选中窗口的中心, 都没填就在当前鼠标位置滚', params: [
    { name: 'direction', label: '滚动方向', type: 'select', default: 'down', options: [
      ['down', '向下滚动'], ['up', '向上滚动'], ['left', '向左滚动'], ['right', '向右滚动']
    ] },
    { name: 'times', label: '滚动次数', type: 'text', placeholder: '如 1', default: '1' },
    { name: 'x', label: '滚动位置 X', type: 'text', placeholder: '留空=窗口中心/当前位置' },
    { name: 'y', label: '滚动位置 Y', type: 'text', placeholder: '留空=窗口中心/当前位置' }
  ] },
  { id: 'mouse_click', label: '鼠标点击', cat: '桌面', icon: '🖲️', desc: '移动鼠标到坐标并点击', params: [
    { name: 'x', label: '屏幕 X 坐标', type: 'text', placeholder: '如 500' },
    { name: 'y', label: '屏幕 Y 坐标', type: 'text', placeholder: '如 300' },
    { name: 'button', label: '鼠标键', type: 'select', default: 'left', options: [
      ['left', '左键'], ['right', '右键'], ['middle', '中键']
    ] }
  ] },
  { id: 'mouse_clicks', label: '鼠标连续点击', cat: '桌面', icon: '👆', desc: '在同一位置按固定间隔连点N次; 位置留空时用最近选中窗口中心, 都没填就在当前鼠标位置点', params: [
    { name: 'times', label: '点击次数', type: 'text', placeholder: '如 5', default: '1' },
    { name: 'interval', label: '间隔秒数', type: 'text', placeholder: '如 0.5', default: '0.5' },
    { name: 'x', label: '点击位置 X', type: 'text', placeholder: '留空=窗口中心/当前位置' },
    { name: 'y', label: '点击位置 Y', type: 'text', placeholder: '留空=窗口中心/当前位置' }
  ] },
  { id: 'smart_move', label: '智能移动鼠标', cat: '桌面', icon: '🎯', desc: '先框选目标小图, 执行时按图找目标当前位置再移动; 页面改版/挪位也能找准, 找不到时回退记录坐标', params: [
    { name: 'x', label: '屏幕 X 坐标', type: 'text', placeholder: '框选目标后自动填入' },
    { name: 'y', label: '屏幕 Y 坐标', type: 'text', placeholder: '框选目标后自动填入' }
  ] },
  { id: 'smart_click', label: '智能鼠标点击', cat: '桌面', icon: '🎯', desc: '先框选目标小图, 执行时按图找目标当前位置再点击; 页面改版/挪位也能点中, 找不到时回退记录坐标', params: [
    { name: 'x', label: '屏幕 X 坐标', type: 'text', placeholder: '框选目标后自动填入' },
    { name: 'y', label: '屏幕 Y 坐标', type: 'text', placeholder: '框选目标后自动填入' },
    { name: 'button', label: '鼠标键', type: 'select', default: 'left', options: [
      ['left', '左键'], ['right', '右键'], ['middle', '中键']
    ] }
  ] },
  { id: 'screenshot', label: '屏幕截图', cat: '桌面', icon: '📸', desc: '全屏截图保存为 png, 文件名支持 %Y%m%d %H%M%S 时间格式', params: [
    { name: 'directory', label: '保存目录', type: 'path-folder' },
    { name: 'name', label: '文件名(不含.png)', type: 'text', placeholder: '如 shot_%Y%m%d_%H%M%S', default: 'screenshot_%Y%m%d_%H%M%S' }
  ] },
  { id: 'web_open', label: '打开网页', cat: '网页', icon: '🌐', desc: '启动浏览器并打开网址; 复用RPA专用配置可保持登录态', params: [
    { name: 'url', label: '网址', type: 'text', placeholder: '如 https://www.baidu.com 或留空只启动' },
    { name: 'browser', label: '浏览器', type: 'select', default: 'auto', options: [
      ['auto', '自动探测'], ['chrome', 'Chrome'], ['edge', 'Edge']
    ] },
    { name: 'user_profile', label: '用户配置目录(留空用RPA专用)', type: 'path-folder', placeholder: '用于携带登录态, 建议专用目录' },
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' }
  ] },
  { id: 'web_attach', label: '附加已打开网页', cat: '网页', icon: '🔗', desc: '连接已开启调试端口的浏览器', params: [
    { name: 'preset', label: '连接预设', type: 'select', default: 'rpa', options: [
      ['rpa', '重构版浏览器 (19753)'], ['app', 'AI 流程画布 (本应用)'], ['', '自定义端口']
    ] },
    { name: 'port', label: '调试端口', type: 'text', placeholder: '如 19753', default: '19753' },
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' }
  ] },
  { id: 'web_select_page', label: '选择页面/窗口', cat: '网页', icon: '🪟', desc: '在已连接端口的多个窗口中按URL/标题找到目标, 后续元素动作都在该窗口执行', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'match_by', label: '匹配方式', type: 'select', default: 'url', options: [
      ['url', '按URL包含'], ['title', '按标题包含']
    ] },
    { name: 'keyword', label: '关键字', type: 'text', placeholder: '如 task-center 或 飞书运营中心' },
    { name: 'maximize', label: '激活时最大化窗口', type: 'checkbox', default: false }
  ] },
  { id: 'web_click', label: '点击元素(web)', cat: '网页', icon: '👆', desc: '自动模式检查目标点击事件。抖店「确认信息，继续生成」还会等待按钮消失。结果不明确时停止，避免重复点击。', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'by', label: '定位方式', type: 'select', default: 'css', options: [
      ['css', 'CSS 选择器'], ['xpath', 'XPath'], ['text', '文本']
    ] },
    { name: 'selector', label: '元素选择器', type: 'text', placeholder: '如 #submit 或 //button[1]' },
    { name: 'timeout', label: '等待超时(秒)', type: 'text', placeholder: '如 10', default: '10' },
    { name: 'verify_click', label: '点击后验证', type: 'select', default: 'auto', options: [
      ['auto', '自动'], ['event', '仅检查点击事件'], ['gone', '目标元素消失'], ['press_gone', '按下即消失（清空按钮）'], ['visible', '结果元素出现'], ['url', '网址变化']
    ] },
    { name: 'verify_css', label: '结果元素 CSS（选择「结果元素出现」时填写）', type: 'text', placeholder: '例如 .dialog-title' },
    { name: 'not_found_ok', label: '未找到时跳过（循环删除，多个匹配点第一个）', type: 'checkbox' }
  ] },
  { id: 'web_hover', label: '鼠标悬停(web)', cat: '网页', icon: '🕴️', desc: '悬停在元素上, 触发浮层/菜单', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'by', label: '定位方式', type: 'select', default: 'css', options: [
      ['css', 'CSS 选择器'], ['xpath', 'XPath'], ['text', '文本']
    ] },
    { name: 'selector', label: '元素选择器', type: 'text', placeholder: '如 .menu-item' },
    { name: 'timeout', label: '等待超时(秒)', type: 'text', placeholder: '如 10', default: '10' }
  ] },
  { id: 'web_input', label: '填写输入框(web)', cat: '网页', icon: '⌨️', desc: '只负责往文本输入框里填内容, 支持 {{last}}/{{var:名}}; 文件上传请用「上传图片(web)」', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'by', label: '定位方式', type: 'select', default: 'css', options: [
      ['css', 'CSS 选择器'], ['xpath', 'XPath'], ['text', '文本']
    ] },
    { name: 'selector', label: '输入框选择器', type: 'text', placeholder: '如 #kw' },
    { name: 'text', label: '填写内容', type: 'textarea' },
    { name: 'clear_first', label: '先清空并确认空白再填写', type: 'checkbox' },
    { name: 'verify_value', label: '填写后核对完整内容', type: 'checkbox' },
    { name: 'timeout', label: '等待超时(秒)', type: 'text', placeholder: '如 10', default: '10' }
  ] },
  { id: 'web_blur_click', label: '点击空白处(web)', cat: '网页', icon: '🖱️', desc: '点击页面空白位置, 解除输入框焦点(填完标题等失焦后按钮才激活); 选择器留空自动找空白, 也可捕捉指定空白元素', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'by', label: '定位方式', type: 'select', default: 'css', options: [
      ['css', 'CSS 选择器'], ['xpath', 'XPath'], ['text', '文本']
    ] },
    { name: 'selector', label: '空白元素选择器(留空自动)', type: 'text', placeholder: '留空 = 自动找页面空白位置点击' },
    { name: 'timeout', label: '等待超时(秒)', type: 'text', placeholder: '如 10', default: '10' }
  ] },
  { id: 'web_upload', label: '上传图片(web)', cat: '网页', icon: '🖼️', desc: '把图片/文件塞进页面的文件上传框; 点「选择文件」按钮或上传区域均可, 自动找内部文件框; 文件夹自动展开为里面的文件(按文件名排序), 可用「上传数量」限张数', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'by', label: '定位方式', type: 'select', default: 'css', options: [
      ['css', 'CSS 选择器'], ['xpath', 'XPath'], ['text', '文本']
    ] },
    { name: 'selector', label: '上传位置', type: 'text', placeholder: '捕捉上传区域或文件框, 执行时自动落到 input[type=file]' },
    { name: 'source', label: '图片来源', type: 'textarea', default: '{{last}}', placeholder: '图片路径或文件夹, 默认接上一步输出(取字段值)' },
    { name: 'count', label: '上传数量(张)', type: 'text', placeholder: '留空=全部(最多20); 填N=按文件名排序取前N张' },
    { name: 'timeout', label: '等待超时(秒)', type: 'text', placeholder: '如 10', default: '10' }
  ] },
  { id: 'web_text', label: '获取元素文本(web)', cat: '网页', icon: '📋', desc: '读取元素文本, 输出供 {{last}} 引用', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'by', label: '定位方式', type: 'select', default: 'css', options: [
      ['css', 'CSS 选择器'], ['xpath', 'XPath'], ['text', '文本']
    ] },
    { name: 'selector', label: '元素选择器', type: 'text', placeholder: '如 #result' },
    { name: 'timeout', label: '等待超时(秒)', type: 'text', placeholder: '如 10', default: '10' }
  ] },
  { id: 'web_wait_ele', label: '等待元素(web)', cat: '网页', icon: '⏳', desc: '等元素出现再执行后续, 超时则失败; 「出现后等待」可顺带停几秒等页面稳定', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'by', label: '定位方式', type: 'select', default: 'css', options: [
      ['css', 'CSS 选择器'], ['xpath', 'XPath'], ['text', '文本']
    ] },
    { name: 'selector', label: '元素选择器', type: 'text', placeholder: '如 .loaded' },
    { name: 'timeout', label: '等待超时(秒)', type: 'text', placeholder: '如 30', default: '30' },
    { name: 'settle', label: '出现后等待(秒)', type: 'text', placeholder: '留空=找到就走' }
  ] },
  { id: 'web_exists', label: '判断元素存在(web)', cat: '网页', icon: '🔍', desc: '检查元素在不在页面里, 输出「存在」或「不存在」供条件判断使用, 找不到也不报错; 勾选「确认稳定」可防页面重绘期的幻影误判(循环删除末张图建议勾选)', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'by', label: '定位方式', type: 'select', default: 'css', options: [
      ['css', 'CSS 选择器'], ['xpath', 'XPath'], ['text', '文本']
    ] },
    { name: 'selector', label: '元素选择器', type: 'text', placeholder: '如 .empty-tip' },
    { name: 'timeout', label: '查找超时(秒)', type: 'text', placeholder: '如 3', default: '3' },
    { name: 'stable', label: '确认稳定(0.4秒后复核, 防误判)', type: 'checkbox' }
  ] },
  { id: 'listing_row', label: '抖音 · 锁定上架行', cat: 'Excel', icon: '📋', desc: '执行前只读检查上架表格的「抖音」子表。试运行按商品编码或商品编号精确匹配，留空取第一条商品状态为空的记录。一次运行只处理一行。', params: [] },
  ...[
    ['jst_fabric','面料材质 · 智能填写','读取锁定行的「面料」，只确认设置面料材质的小窗口。'],
    ['jst_style','选择款式','读取第一列「款式」，空白时选 V型。'],
    ['jst_number','商品编号填入货号','用锁定行的商品编号替换类目属性中的货号。'],
    ['jst_lining','填写里料材质成分含量','读取「里料」，空白时保持原值。'],
    ['jst_other','填写其他同名属性','只填写其他属性中有对应表格值的项目，不改前面单独填写的字段，不发布。']
  ].map(([id,label,desc])=>({id,label,desc,cat:'网页',icon:'🧵',params:[
    { name:'handle', label:'句柄名', type:'text', default:'default' },
    { name:'frame_css', label:'商品管理子页面 CSS', type:'text', default:'iframe#iframe-985' },
    { name:'timeout', label:'每项等待超时(秒)', type:'text', default:'10' }
  ]})),
  ...[
    ['jst_sku_clear','清除颜色分类旧图','仅删除当前商品颜色规格中的旧图。'],
    ['jst_sku_rows','记录商家编码和价格','按商品编码锁定商家编码子表明细，保留原始顺序。'],
    ['jst_sku_colors','填写颜色分类','依次填入去重颜色，缺少输入框时添加规格值。'],
    ['jst_sku_sizes','填写尺码大小','依次填入去重尺码，缺少输入框时添加规格值。'],
    ['jst_sku_pictures','按颜色上传 SKU 图','从 SKU图片路径 按文件名与颜色精确匹配。'],
    ['jst_sku_details','填写规格明细','按颜色和尺码精确匹配单价与商家编码，库存统一填 0，逐行回读。'],
    ['jst_freight','逐店选择运费模板','按店铺匹配设置中的默认模版，核对完整名称。'],
    ['jst_draft','上架设置选放入草稿箱','只切换上架选项，不提交。'],
    ['jst_chart','切换商品尺码表','选择商品尺码表，核对尺码行。'],
    ['jst_cups','按尺码映射勾选罩杯','按商品编号和尺码查询尺码罩杯对照表，缺少的罩杯先添加再勾选。'],
    ['jst_publish_draft','点击发布至草稿箱','仅在放入草稿箱已选中时点击发布，遇到零库存提示点击继续。']
  ].map(([id,label,desc])=>({id,label,desc,cat:'网页',icon:'规',params:[
    { name:'handle', label:'句柄名', type:'text', default:'default' },
    { name:'frame_css', label:'商品管理子页面 CSS', type:'text', default:'iframe#iframe-985' },
    { name:'timeout', label:'每项等待超时(秒)', type:'text', default:['jst_sku_details','jst_cups','jst_freight'].includes(id)?'120':'30' }
  ]})),
  ...[
    ['jst_wash','上传水洗标/吊牌图','水洗标'],
    ['jst_main','清旧图并上传主图','主图路径'],
    ['jst_portrait','上传 3:4 主图','主图3:4'],
    ['jst_white','上传白底图','白底图'],
    ['jst_detail','清旧图并上传商品详情','商品详情']
  ].map(([id,label,column])=>({id,label,cat:'网页',icon:'图',desc:`读取锁定行的「${column}」，按文件名自然顺序上传本地图片并核对数量。`,params:[
    { name:'handle', label:'句柄名', type:'text', default:'default' },
    { name:'frame_css', label:'商品管理子页面 CSS', type:'text', default:'iframe#iframe-985' },
    { name:'timeout', label:'上传等待超时(秒)', type:'text', default:id==='jst_detail'?'300':'120' }
  ]})),
  { id: 'web_jst_brands', label: '聚水潭 · 逐店选首个品牌', cat: '网页', icon: '🏷️', desc: '按店铺逐一打开抖音发布页品牌下拉框，选择各自第一项并核对，不发布。', params: [
    { name: 'handle', label: '句柄名', type: 'text', default: 'default' },
    { name: 'frame_css', label: '商品管理子页面 CSS', type: 'text', default: 'iframe#iframe-985' },
    { name: 'timeout', label: '每家等待超时(秒)', type: 'text', default: '20' }
  ] },
  { id: 'web_jst_confirm', label: '聚水潭 · 确定店铺', cat: '网页', icon: '✅', desc: '紧接勾选画布店铺，复核抖音店铺后点击「上架到店铺」的确定，可能发起铺货，不自动重试。', params: [
    { name: 'handle', label: '句柄名', type: 'text', default: 'default' },
    { name: 'frame_css', label: '商品管理子页面 CSS', type: 'text', default: 'iframe#iframe-985' },
    { name: 'timeout', label: '等待超时(秒)', type: 'text', default: '20' }
  ] },
  { id: 'web_jst_shops', label: '聚水潭 · 勾选画布店铺', cat: '网页', icon: '🏪', desc: '在「上架到店铺」的抖音列表中按全名同步本次勾选的店铺，核对数量后停止，不点确定。', params: [
    { name: 'handle', label: '句柄名', type: 'text', default: 'default' },
    { name: 'frame_css', label: '商品管理子页面 CSS', type: 'text', default: 'iframe#iframe-985' },
    { name: 'timeout', label: '等待超时(秒)', type: 'text', default: '20' }
  ] },
  { id: 'web_js', label: '执行JavaScript(web)', cat: '网页', icon: '📜', desc: '在页面上下文执行 JS, 用 return 返回值进 {{last}}', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'script', label: 'JS 代码', type: 'textarea', placeholder: '如 return document.title' }
  ] },
  { id: 'web_close', label: '关闭网页', cat: '网页', icon: '🚪', desc: '关闭当前标签页或整个浏览器', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'close_browser', label: '关闭整个浏览器', type: 'checkbox' }
  ] },
  { id: 'excel_open', label: '打开Excel', cat: 'Excel', icon: '📊', desc: '打开工作簿并绑定到句柄, 供后续读写使用(需要安装 Excel 或 WPS)', params: [
    { name: 'file_path', label: 'Excel 文件路径', type: 'path-file' },
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'visible', label: '窗口可见', type: 'checkbox', default: true }
  ] },
  { id: 'excel_read', label: '读取Excel', cat: 'Excel', icon: '📈', desc: '读取单元格/行/列/区域, 输出 JSON 文本', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'sheet', label: '工作表名(留空取活动表)', type: 'text' },
    { name: 'range', label: '读取范围', type: 'select', default: 'cell', options: [
      ['cell', '单元格'], ['row', '整行'], ['column', '整列'], ['area', '区域'], ['all', '全部已编辑区域']
    ] },
    { name: 'cell', label: '单元格(范围=单元格时)', type: 'text', placeholder: '如 A1' },
    { name: 'row', label: '行号(范围=整行时)', type: 'text', placeholder: '如 1' },
    { name: 'col', label: '列字母(范围=整列时)', type: 'text', placeholder: '如 A' },
    { name: 'start_col', label: '起始列(范围=区域时)', type: 'text', placeholder: '如 A' },
    { name: 'end_col', label: '结束列(范围=区域时)', type: 'text', placeholder: '如 C' },
    { name: 'start_row', label: '起始行(范围=区域时)', type: 'text', placeholder: '如 1' },
    { name: 'end_row', label: '结束行(范围=区域时)', type: 'text', placeholder: '如 5' }
  ] },
  { id: 'excel_write', label: '写入Excel', cat: 'Excel', icon: '✍️', desc: '写入单元格/行/列/区域; 行/列/区域值用 JSON 列表, 如 ["a","b"]', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'sheet', label: '工作表名(留空取活动表)', type: 'text' },
    { name: 'range', label: '写入范围', type: 'select', default: 'cell', options: [
      ['cell', '单元格'], ['row', '整行'], ['column', '整列'], ['area', '区域']
    ] },
    { name: 'start_col', label: '起始列', type: 'text', placeholder: '如 A', default: 'A' },
    { name: 'start_row', label: '起始行', type: 'text', placeholder: '如 1', default: '1' },
    { name: 'value', label: '写入内容', type: 'textarea', placeholder: '单元格: 直接写值; 行/列: ["a","b"]; 区域: [["a","b"],["c","d"]]' },
    { name: 'append', label: '追加写入(在已有内容后)', type: 'checkbox' }
  ] },
  { id: 'excel_save', label: '保存Excel', cat: 'Excel', icon: '💾', desc: '保存工作簿, 可勾选同时关闭', params: [
    { name: 'handle', label: '句柄名', type: 'text', placeholder: '如 default', default: 'default' },
    { name: 'close', label: '保存后关闭工作簿', type: 'checkbox' }
  ] },
  { id: 'list_unique', label: '去重', cat: '数据', icon: '🧹', desc: '列表重复项只保留一个, 顺序不变; 输出 JSON 列表', params: [
    { name: 'source', label: '来源内容', type: 'textarea', placeholder: '默认 {{last}}, 也可 {{var:变量名}}' }
  ] },
  { id: 'list_count', label: '统计个数', cat: '数据', icon: '🔢', desc: '数一数列表有几项, 输出数字文本', params: [
    { name: 'source', label: '来源内容', type: 'textarea', placeholder: '默认 {{last}}' }
  ] },
  { id: 'list_extract_col', label: '提取列', cat: '数据', icon: '📤', desc: '从多行多列表格数据抽出某一列, 输出一维 JSON 列表', params: [
    { name: 'source', label: '来源内容', type: 'textarea', placeholder: '默认 {{last}}' },
    { name: 'col', label: '列号(从 1 数)', type: 'text', placeholder: '如 2', default: '2' }
  ] },
  { id: 'list_filter', label: '筛选行', cat: '数据', icon: '🔍', desc: '按"第 N 列匹配某值"留下符合条件的行, 输出行集 JSON', params: [
    { name: 'source', label: '来源内容', type: 'textarea', placeholder: '默认 {{last}}' },
    { name: 'col', label: '列号(从 1 数)', type: 'text', placeholder: '如 1', default: '1' },
    { name: 'op', label: '匹配方式', type: 'select', default: '==', options: [['==', '等于'], ['!=', '不等于'], ['contains', '包含']] },
    { name: 'value', label: '匹配值', type: 'text', placeholder: '支持 {{var:当前产品}}' }
  ] },
  { id: 'list_index', label: '取列表项', cat: '数据', icon: '🎯', desc: '取出列表第 N 个值; 序号支持 {{i}}, -1 取最后一项', params: [
    { name: 'source', label: '来源内容', type: 'textarea', placeholder: '默认 {{last}}' },
    { name: 'index', label: '序号(从 1 数)', type: 'text', placeholder: '如 {{i}} 或 -1', default: '1' }
  ] },
  { id: 'list_lookup', label: '查找行取值', cat: '数据', icon: '🗝', desc: '按最多两个条件定位行, 输出该行指定列的值(找不到输出空并警告)', params: [
    { name: 'source', label: '来源内容', type: 'textarea', placeholder: '默认 {{last}}' },
    { name: 'cond1_col', label: '条件1列号', type: 'text', placeholder: '如 2', default: '1' },
    { name: 'cond1_op', label: '条件1方式', type: 'select', default: '==', options: [['==', '等于'], ['contains', '包含']] },
    { name: 'cond1_val', label: '条件1值', type: 'text', placeholder: '支持 {{var:当前颜色}}' },
    { name: 'cond2_col', label: '条件2列号(留空不用)', type: 'text', placeholder: '如 3' },
    { name: 'cond2_op', label: '条件2方式', type: 'select', default: '==', options: [['==', '等于'], ['contains', '包含']] },
    { name: 'cond2_val', label: '条件2值', type: 'text', placeholder: '支持 {{var:当前尺码}}' },
    { name: 'out_col', label: '输出行列号(留空取末列)', type: 'text', placeholder: '如 4' }
  ] },
  { id: 'data_read_product', label: '读取商品数据', cat: '数据', icon: '🗂️', desc: '按货号从应用内商品数据表读取该商品整行信息(含全部列, 表头随上传更新), 输出 JSON; 需先在 上架AUTO-商品队列 上传同步', params: [
    { name: 'product_no', label: '货号', type: 'text', placeholder: '可写 {{var:货号}}', default: '{{var:货号}}' }
  ] },
  { id: 'data_read_skus', label: '读取SKU列表', cat: '数据', icon: '📋', desc: '按货号读取该商品的全部 SKU 行(颜色/尺码/商家编码等), 输出 JSON 列表; 可接「取字段值」「去重」', params: [
    { name: 'product_no', label: '货号', type: 'text', placeholder: '可写 {{var:货号}}', default: '{{var:货号}}' }
  ] },
  { id: 'data_get_field', label: '取字段值', cat: '数据', icon: '🔎', desc: '从「读取商品数据」或「读取SKU列表」的输出里取某一列: 对象是取单值, 列表是取出一列; 勾选「同时保存为变量」可省去手动拖设置变量, 变量名自动用列名', params: [
    { name: 'source', label: '数据来源', type: 'textarea', default: '{{last}}', placeholder: '默认接上一步输出' },
    { name: 'field', label: '列名', type: 'text', placeholder: '点右侧「选列名」从当前商品数据表里挑' },
    { name: 'save_var', label: '同时保存为变量', type: 'checkbox' },
    { name: 'var_name', label: '变量名(留空=列名)', type: 'text', placeholder: '留空自动用列名' }
  ] },
  { id: 'data_dedup', label: '列表去重', cat: '数据', icon: '🧹', desc: '把 JSON 列表里的重复项去掉(保持顺序), 如 SKU 颜色列去重后得到颜色清单; 可接「循环开始-按列表遍历」', params: [
    { name: 'source', label: '数据来源', type: 'textarea', default: '{{last}}', placeholder: '默认接上一步输出(取字段值的 JSON 列表)' }
  ] },
  { id: 'sku_color_img', label: '传SKU颜色图', cat: '数据', icon: '🎨', desc: '一次只传一个颜色的 SKU 图: 内部自动 SKU 表取色校验(填错颜色名立刻报错) → 商品信息表取图文件夹 → 按颜色名找图 → 传到该颜色行。循环跑几轮由外层「循环开始」控制, 颜色名称接 {{var:颜色分类}}', params: [
    { name: 'color', label: '颜色名称', type: 'text', placeholder: '手输如 黑色, 或 {{var:颜色分类}} 接循环变量' },
    { name: 'product_no', label: '货号', type: 'text', default: '{{var:货号}}', placeholder: '默认 {{var:货号}}' },
    { name: 'color_col', label: '颜色列名', type: 'text', default: '颜色分类' },
    { name: 'folder', label: '图文件夹(留空自动取)', type: 'text', placeholder: '留空=自动取商品信息表「图路径列名」' },
    { name: 'path_col', label: '图路径列名', type: 'text', default: 'SKU图片路径' },
    { name: 'count', label: '上传数量', type: 'text', default: '1' },
    { name: 'by', label: '定位方式', type: 'select', default: 'xpath', options: [['xpath', 'XPath'], ['css', 'CSS']] },
    { name: 'selector', label: '传图位置', type: 'textarea', placeholder: '点上方「开始捕捉」捕捉某个颜色行的传图区, 确认后颜色文字会自动换成循环变量' }
  ] },
  { id: 'sku_barcode_fill', label: '填SKU商家编码', cat: '数据', icon: '🏷️', desc: '把 SKU 表「条码列名」按 颜色×尺码 逐行填入价格库存表格的商家编码列; 内部自动逐屏滚动表格(横向滑块不用手动拖), 无需捕捉元素', params: [
    { name: 'product_no', label: '货号', type: 'text', default: '{{var:货号}}', placeholder: '默认 {{var:货号}}' },
    { name: 'color_col', label: '颜色列名', type: 'text', default: '颜色分类' },
    { name: 'size_col', label: '尺码列名', type: 'text', default: '尺码' },
    { name: 'bc_col', label: '条码列名', type: 'text', default: '商品条码' }
  ] },
  { id: 'file_find', label: '查找文件', cat: '数据', icon: '📁', desc: '在文件夹里按文件名关键字找图片, 输出完整路径供「上传图片(web)」使用; 找不到会报出哪个关键字没匹配到', params: [
    { name: 'folder', label: '文件夹路径', type: 'text', placeholder: '如 {{var:SKU图目录}} 或 G:\auto up\上架图', default: '' },
    { name: 'contains', label: '文件名包含', type: 'text', placeholder: '如 {{var:颜色}}' }
  ] },
  { id: 'text_split', label: '拆分文本', cat: '数据', icon: '✂', desc: '把一段文字按行/逗号/自定义符号拆成 JSON 列表', params: [
    { name: 'source', label: '来源内容', type: 'textarea', default: '{{last}}', placeholder: '默认接上一步输出' },
    { name: 'by', label: '分隔方式', type: 'select', default: 'newline', options: [['newline', '按行拆分'], ['comma', '按逗号'], ['custom', '自定义符号']] },
    { name: 'sep', label: '自定义分隔符', type: 'text', placeholder: '如 ;' },
    { name: 'keep_blank', label: '保留空白项', type: 'checkbox' }
  ] },
  { id: 'wait', label: '等待', cat: '流程控制', icon: '⏱️', desc: '暂停指定秒数', params: [
    { name: 'seconds', label: '等待秒数', type: 'text', placeholder: '如 1.5', default: '1' }
  ] },
  { id: 'set_variable', label: '设置变量', cat: '流程控制', icon: '🔤', desc: '保存上一步的结果到命名变量, 后续用 {{var:变量名}} 引用; 变量值留空自动接上一步输出, 只想起名时几乎零操作', params: [
    { name: 'name', label: '变量名', type: 'text', placeholder: '如 result' },
    { name: 'value', label: '变量值', type: 'textarea', default: '{{last}}', placeholder: '留空=自动接上一步输出; 也可写 {{i}} 或固定值' }
  ] },
  { id: 'loop_start', label: '循环开始', cat: '流程控制', icon: '🔁', desc: '与「循环结束」配对, 重复执行中间的动作; 两种模式: 按次数(参数可用 {{i}} 表示当前轮次) 或 按列表遍历(接在「取字段值/列表去重」后, 有几项跑几轮, 当前项放进变量)', marker: 'open', params: [
    { name: 'mode', label: '循环模式', type: 'select', default: 'times', options: [
      ['times', '按次数'], ['list', '按列表遍历']
    ] },
    { name: 'times', label: '循环次数(按次数时)', type: 'text', placeholder: '如 3, 支持 {{last}}', default: '1' },
    { name: 'list_source', label: '列表来源(按列表时)', type: 'textarea', placeholder: '留空=接上一步输出(如 颜色清单)' },
    { name: 'item_var', label: '当前项变量名', type: 'text', placeholder: '如 颜色', default: '当前项' }
  ] },
  { id: 'loop_end', label: '循环结束', cat: '流程控制', icon: '⏹️', desc: '循环区间终点', marker: 'close', params: [] },
  { id: 'loop_break', label: '跳出循环', cat: '流程控制', icon: '🚪', desc: '立即结束所在的这一层循环; 典型用法: 「判断元素存在」→「条件开始(不等于 存在)」→本动作, 删完即停不再空跑', params: [] },

  { id: 'if_start', label: '条件开始', cat: '流程控制', icon: '🔀', desc: '条件成立才执行中间动作; 可与「否则」「条件结束」配对', marker: 'open', params: [
    { name: 'left', label: '左值(留空则用 {{last}})', type: 'text', placeholder: '默认取上一步输出' },
    { name: 'op', label: '判断方式', type: 'select', default: '==', options: [
      ['==', '等于'], ['!=', '不等于'], ['contains', '包含'], ['not_contains', '不包含'], ['empty', '为空'], ['not_empty', '不为空']
    ] },
    { name: 'right', label: '右值', type: 'text', placeholder: '如 存在' }
  ] },
  { id: 'if_else', label: '否则', cat: '流程控制', icon: '↩️', desc: '条件不成立时, 执行本块之后到「条件结束」的动作', marker: 'mid', params: [] },
  { id: 'if_end', label: '条件结束', cat: '流程控制', icon: '✅', desc: '条件区间终点', marker: 'close', params: [] }
];

for (const meta of AE_LIBRARY) {
  if (['web_click', 'web_hover', 'web_input', 'web_wait_ele', 'web_exists', 'web_text'].includes(meta.id)) {
    meta.params.push({ name: 'frame_css', label: '子页面 CSS（可选）', type: 'text', placeholder: '留空使用主页面，如 iframe#detail' });
  }
}
const AE_OPEN_MARKERS = new Set(['loop_start', 'if_start']);
const AE_CLOSE_MARKERS = new Set(['loop_end', 'if_end']);
const AE_WEB_ELE_ACTIONS = new Set(['web_click', 'web_hover', 'web_input', 'web_blur_click', 'web_upload', 'web_text', 'web_wait_ele', 'web_exists', 'sku_color_img']);
// 代码型参数的名称视图配置: 命中动作的参数默认藏代码, 只显示存在 params[nameKey] 里的友好名称
const AE_CODE_PARAM_VIEW = {
  selector: { match: (action) => AE_WEB_ELE_ACTIONS.has(action), icon: '🎯', nameKey: '__elemName__' },
  keyword: { match: (action) => action === 'web_select_page', icon: '🪟', nameKey: '__pageName__' }
};
const AE_DATA_ACTIONS = new Set(['list_unique', 'list_count', 'list_extract_col', 'list_filter', 'list_index', 'list_lookup', 'text_split']);
// 只有这些参数名显示「插入引用」按钮: 内容上需要拼接上一步输出/变量的输入框
const AE_REF_PARAMS = new Set(['text', 'value', 'source', 'content', 'path', 'url', 'keyword', 'title', 'sep', 'product_no', 'folder', 'contains', 'color']);
const AE_WEBCAP_STATUS_TEXT = {
  wait: '正在连接浏览器…',
  ready: '捕捉中: 在页面内 Ctrl+左键捕获元素',
  exited: '已退出, 点击「开始捕捉」重新进入',
  idle: '点击「开始捕捉」进入捕获模式'
};

let aeUidSeed = 0;
let aeEventBound = false;

// 各平台共用类目列表，内容按平台和类目分别存放。
const AE_CATEGORIES = [
  '文胸', '袜子', '男士内裤', '女士内裤', '孕妇内裤', '安全裤/防走光裤',
  '男士睡衣/家居服', '女士睡衣/家居服', '睡裙', '裤袜', '打底裤',
  '男袜', '女袜', '丝袜', '塑身裤', '塑身连体衣',
  '男士保暖套装', '男士保暖上衣', '男士保暖裤',
  '女士保暖套装', '女士保暖上衣', '女士保暖裤',
  '夏季帽子', '冬季帽子', '围巾', '雨伞/遮阳伞',
  '休闲裤', '外套', '打底T恤/背心/打底衫', '连衣裙-夏', '连衣裙-冬',
  '夏季女装', '冬季女装', '儿童打底裤/连袜裤', '儿童内裤', '儿童袜子',
  '其他', '儿童家居服', '中老年'
];
const AE_PLATFORMS = ['抖音', '拼多多', '天猫', '淘宝', '京东', '小红书'];
const workspaceDrafts = new Map();
const lastCategory = new Map();
let workspaceBusy = false;
function renderWorkspaceTabs() {
  const editor = ensureAeState();
  platformTabs.innerHTML = [...AE_PLATFORMS,''].map(platform =>
    `<button type="button" data-workspace="${platform}" aria-pressed="${editor.workspace === platform}" ${editor.running ? 'disabled' : ''}>${platform || '画布'}</button>`
  ).join('');
}
platformTabs.addEventListener('click',event=>{
  const btn = event.target.closest('[data-workspace]');
  if (btn) void switchWorkspace(btn.dataset.workspace);
});

// 普通画布可加载带旧平台字段的流程，必须用独立的 workspace 标志区分。
async function switchWorkspace(platform,category = lastCategory.get(platform) || '文胸') {
  const e = ensureAeState();
  if (workspaceBusy || e.running || e.mouse.tracking || e.webCapture.active || e.captureConfirm) {
    toast('请先结束当前操作再切换页面','error');
    return false;
  }
  const key = platform ? `${platform}:${category}` : '';
  const current = e.workspace ? `${e.workspace}:${e.category}` : '';
  if (key === current) return true;
  const fields = ['blocks','groups','checkedIds','flowName','savedName','savedDraft','platform','category','shops','listingSheet','listingLock','paramSnapshot','selectedUid','logs','rerunFrom','aeShowCode'];
  workspaceBusy = true;
  container.inert = true;
  try {
    const cached = workspaceDrafts.get(key);
    const flow = !cached && platform ? await api.actionEditor.loadTemplate({platform,category}) : null;
    if (flow?.blocks.some(b=>!aeMeta(b.action))) throw Error('模板含未识别的动作，已保留当前页面');
    const previous = Object.fromEntries(fields.map(field=>[field,e[field]]));
    workspaceDrafts.set(current,previous);
    e.workspace = platform;
    if (platform) lastCategory.set(platform,category);
    if (cached) Object.assign(e,cached);
    else {
      e.aeShowCode = {};
      populateFlow(e,flow,flow.name);
    }
    e.logTab='log';
    render();
    for (const el of container.querySelectorAll('[data-ae-canvas],[data-ae-props]')) el.scrollTo(0,0);
    return true;
  } catch (err) {
    toast('切换失败：'+err.message,'error');
    return false;
  } finally { workspaceBusy = false; container.inert=false; }
}

function ensureAeState() {
  if (!state.actionEditor) {
    state.actionEditor = {
      blocks: [],
      selectedUid: null,
      running: false,
      engine: { pythonAvailable: null, pythonPath: '', workerAvailable: null },
      logs: [],
      flows: [],
      flowsLoaded: false,
      flowName: '',
      collapsedCats: {},
      logTab: 'log',
      history: [],
      historyLoaded: false,
      historyExpanded: null,
      rerunFrom: null,
      paramSnapshot: {},
      category: '', // 保存流程必选的固定类目(对应 AE_CATEGORIES)
      platform: '', // 保存流程必选的电商平台
      shops: [],
      listingSheet: '',
      workspace: '',
      mouse: { tracking: false, x: null, y: null },
      webCapture: { active: false, status: 'idle' },
      captureConfirm: null,
      groups: [], // 合集（分组）：[{id, name, collapsed}]
      checkedIds: [] // Ctrl+多选的动作 uid
    };
  }
  // 老状态兜底：兼容没有 groups 字段的旧数据
  if (!Array.isArray(state.actionEditor.groups)) state.actionEditor.groups = [];
  if (typeof state.actionEditor.category !== 'string') state.actionEditor.category = '';
  if (typeof state.actionEditor.platform !== 'string') state.actionEditor.platform = '';
  return state.actionEditor;
}

function aeMeta(actionId) {
  return AE_LIBRARY.find((item) => item.id === actionId) || null;
}

function aeDefaultParams(meta) {
  const params = {};
  (meta.params || []).forEach((param) => {
    if (param.type === 'checkbox') params[param.name] = param.default === true;
    else if (param.type === 'select') params[param.name] = param.default || (param.options && param.options[0] ? param.options[0][0] : '');
    else params[param.name] = param.default || '';
  });
  return params;
}

function aeNow() {
  const date = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function appendAeLog(text, kind) {
  const editor = ensureAeState();
  editor.logs.push({ time: aeNow(), text: String(text), kind: kind || 'info' });
  if (editor.logs.length > 200) editor.logs = editor.logs.slice(-200);
  const logNode = document.getElementById('ae-log-lines');
  if (logNode) {
    const line = document.createElement('div');
    line.className = `ae-log-line is-${kind || 'info'}`;
    line.innerHTML = `<span>${aeNow()}</span>${escapeHtml(text)}`;
    logNode.appendChild(line);
    logNode.scrollTop = logNode.scrollHeight;
  }
}

function aeBlockStatusClass(block) {
  if (block.status === 'running') return ' is-running';
  if (block.status === 'ok') return ' is-ok';
  if (block.status === 'error') return ' is-error';
  if (block.status === 'skipped') return ' is-skipped';
  return '';
}

function aeBlockHtml(block, index, depthOf) {
  const editor = ensureAeState();
  try {
    const meta = aeMeta(block.action);
    const label = block.label || (meta ? meta.label : block.action);
    const isParamDirty = (editor.paramSnapshot || {})[block.uid] !== JSON.stringify(block.params);
    const elemNameTip = String((block.params || {}).__elemName__ || '').trim();
    const gid = block.groupId || '';
    if (block.output && block.output.length > 100000) console.warn('[AE] output 超长:', block.action, block.output.length);
    if (label && String(label).length > 100000) console.warn('[AE] label 超长:', block.action, String(label).length);
    return `
      <div class="ae-block${editor.selectedUid === block.uid ? ' is-selected' : ''}${(editor.checkedIds || []).includes(block.uid) ? ' is-checked' : ''}${aeBlockStatusClass(block)}${meta && meta.marker ? ' is-marker' : ''}" style="margin-left:${(depthOf[index] || 0) * 18}px" draggable="${editor.running ? 'false' : 'true'}" data-ae-uid="${block.uid}" data-ae-index="${index}" data-ae-group-id="${gid}">
        <span class="ae-block-order">${index + 1}</span>
        <span class="ae-block-icon">${meta ? meta.icon : '❔'}</span>
        <span class="ae-block-label"${elemNameTip ? ` title="🎯 ${escapeHtml(elemNameTip)}"` : ''}>${escapeHtml(label)}</span>
        ${isParamDirty ? '<span class="ae-block-dirty" title="参数有未保存的修改">●</span>' : ''}
        ${block.output ? `<small class="ae-block-output" title="${escapeHtml(block.output.slice(0,200))}">${escapeHtml(block.output.slice(0, 60))}</small>` : ''}
        <span class="ae-block-tools">
          <button type="button" data-ae-up="${block.uid}" title="上移" ${index === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" data-ae-down="${block.uid}" title="下移" ${index === editor.blocks.length - 1 ? 'disabled' : ''}>↓</button>
          <button type="button" class="text-danger" data-ae-del="${block.uid}" title="删除">×</button>
        </span>
      </div>`;
  } catch (e) {
    console.error('aeBlockHtml 失败:', block.action, e);
    return `<div class="ae-block"><span class="ae-block-label">${escapeHtml(block.action || '?')}</span></div>`;
  }
}

function renderAeGroup(seq, g, members, depthOf) {
  const editor = ensureAeState();
  try {
    const memberCount = members.length;
    const childrenHtml = g.collapsed ? '' : members.map((m) => {
      const idx = editor.blocks.indexOf(m);
      return aeBlockHtml(m, idx, depthOf);
    }).join('');
    return `
      <div class="ae-tree-group${g.collapsed ? ' is-collapsed' : ''}" data-ae-group-id="${g.id}">
        <div class="ae-tree-parent" data-ae-group-toggle="${g.id}">
          <span class="ae-group-arrow">${g.collapsed ? '▶' : '▼'}</span>
          <span class="ae-group-seq">${seq}</span>
          <span class="ae-group-icon">📁</span>
          <span class="ae-group-name" data-ae-group-rename="${g.id}">${escapeHtml(g.name || '未命名合集')}</span>
          <span class="ae-group-count">${memberCount}</span>
          <span class="ae-group-ops">
            <button type="button" data-ae-group-rename="${g.id}" title="重命名">✏️</button>
            <button type="button" class="text-danger" data-ae-group-del="${g.id}" title="删除合集">🗑</button>
          </span>
        </div>
        <div class="ae-tree-children">${childrenHtml}</div>
      </div>`;
  } catch (e) {
    console.error('renderAeGroup 失败:', g, e);
    return '';
  }
}

function renderAeOrphans(orphans, depthOf) {
  const editor = ensureAeState();
  try {
    const childrenHtml = orphans.map((m) => {
      const idx = editor.blocks.indexOf(m);
      const h = aeBlockHtml(m, idx, depthOf);
      if (h.length > 10000) console.warn('[AE] aeBlockHtml超长:', m.action, h.length);
      return h;
    }).join('');
    if (!(editor.groups || []).length) return childrenHtml;
    return `
      <div class="ae-tree-group is-orphan">
        <div class="ae-tree-parent ae-orphan-ph"></div>
        <div class="ae-tree-children">${childrenHtml}</div>
      </div>`;
  } catch (e) {
    console.error('renderAeOrphans 失败:', orphans.length, e);
    return '';
  }
}

function actionEditorTemplate() {
  const editor = ensureAeState();
  const categories = [...new Set(AE_LIBRARY.map((item) => item.cat))];
  const libraryHtml = categories.map((cat) => {
    const items = AE_LIBRARY.filter((item) => item.cat === cat).map((item) => `
      <div class="ae-lib-item" draggable="${editor.running ? 'false' : 'true'}" data-ae-action="${item.id}" title="${escapeHtml(item.desc || '')}">
        <span class="ae-lib-icon">${item.icon}</span>
        <span>${escapeHtml(item.label)}</span>
      </div>`).join('');
    const collapsed = Boolean((editor.collapsedCats || {})[cat]);
    return `<div class="ae-lib-group${collapsed ? ' is-collapsed' : ''}">
      <p class="ae-lib-cat" data-ae-cat-toggle="${escapeHtml(cat)}" title="点击折叠/展开本分类"><span>${escapeHtml(cat)}</span><i class="ae-lib-arrow"></i></p>
      <div class="ae-lib-items"><div>${items}</div></div>
    </div>`;
  }).join('');

  // 计算每块渲染层级: 流程控制标记之间的块向右缩进
  let aeDepth = 0;
  const depthOf = editor.blocks.map((block) => {
    const isClose = AE_CLOSE_MARKERS.has(block.action);
    const depth = isClose ? Math.max(0, aeDepth - 1) : aeDepth;
    if (isClose) aeDepth = Math.max(0, aeDepth - 1);
    else if (AE_OPEN_MARKERS.has(block.action)) aeDepth += 1;
    return depth;
  });

  // 合集序号：按出现顺序从1开始
  const gidSeqMap = {};
  let groupSeqNo = 0;
  (editor.groups || []).forEach((g) => { gidSeqMap[g.id] = ++groupSeqNo; });

  // 按连续 groupId 分组渲染（树组布局：左合集框 + 右动作列）
  let blocksHtml = '';
  let bi = 0;
  let guard = 0;
  while (bi < editor.blocks.length) {
    if (++guard > editor.blocks.length + 5) { console.error('[AE] while循环保护触发, bi=', bi); break; }
    const block = editor.blocks[bi];
    const gid = block.groupId || null;
    const g = gid ? (editor.groups || []).find((x) => x.id === gid) : null;
    if (g) {
      const seq = gidSeqMap[gid] || 1;
      const members = [];
      const startBi = bi;
      while (bi < editor.blocks.length && editor.blocks[bi].groupId === gid) { members.push(editor.blocks[bi]); bi++; }
      if (bi === startBi) { bi++; continue; }
      blocksHtml += renderAeGroup(seq, g, members, depthOf);
    } else {
      const orphans = [];
      const startBi = bi;
      while (bi < editor.blocks.length && (!editor.blocks[bi].groupId)) { orphans.push(editor.blocks[bi]); bi++; }
      if (bi === startBi) { bi++; continue; }
      blocksHtml += renderAeOrphans(orphans, depthOf);
    }
  }
  // 空合集（无成员）追加末尾
  (editor.groups || []).forEach((g) => {
    if (editor.blocks.some((b) => b.groupId === g.id)) return;
    const seq = gidSeqMap[g.id] || 1;
    blocksHtml += renderAeGroup(seq, g, [], depthOf);
  });

  const selected = editor.blocks.find((block) => block.uid === editor.selectedUid) || null;
  const isMouseAction = selected && (selected.action === 'mouse_move' || selected.action === 'mouse_click' || selected.action === 'mouse_scroll' || selected.action === 'mouse_clicks' || selected.action === 'smart_move' || selected.action === 'smart_click');
  const mouseCapHtml = isMouseAction
    ? `<div class="ae-mouse-cap">
         <span class="ae-mouse-dot${editor.mouse.tracking ? ' is-live' : ''}"></span>
         <span class="ae-mouse-coords">当前鼠标位置: X= <b id="ae-mouse-x">${editor.mouse.x ?? '-'}</b> , Y= <b id="ae-mouse-y">${editor.mouse.y ?? '-'}</b></span>
         <em>按 Ctrl+Alt 填入当前坐标</em>
       </div>`
    : '';
  const isWebEleAction = selected && AE_WEB_ELE_ACTIONS.has(selected.action);
  const webCapHtml = isWebEleAction
    ? `<div class="ae-mouse-cap" data-ae-webcap>
         <span class="ae-mouse-dot${editor.webCapture.status === 'ready' ? ' is-live' : ''}" id="ae-webcap-dot"></span>
         <span id="ae-webcap-text" style="min-width:0;overflow-wrap:anywhere">${escapeHtml(editor.webCapture.uid === editor.selectedUid && editor.webCapture.message || AE_WEBCAP_STATUS_TEXT.idle)}</span>
         <em>Ctrl+左键捕获元素 · Ctrl+Shift+左键捕获悬停元素 · Alt+C 隐藏浮窗 · ESC 退出</em>
       </div>`
    : '';
  let propsHtml = '<p class="ae-props-empty">点击画布中的动作块查看参数<br>把左侧动作拖入画布开始编排</p>';
  if (selected) {
    const meta = aeMeta(selected.action);
    if (meta) {
      const rows = meta.params.map((param) => {
        const value = selected.params[param.name];
        const codeToggled = Boolean(editor.aeShowCode && editor.aeShowCode[selected.uid]);
        if (param.type === 'checkbox') {
          return `<label class="ae-prop-row"><span>${escapeHtml(param.label)}</span><input type="checkbox" data-ae-param="${param.name}" ${value ? 'checked' : ''} ${editor.running ? 'disabled' : ''} /></label>`;
        }
        if (param.type === 'textarea') {
          // JS 脚本默认折叠成摘要, 普通人不该看到代码本体
          if (selected.action === 'web_js' && param.name === 'script' && String(value ?? '').trim() && !codeToggled) {
            return `<label class="ae-prop-row"><span>${escapeHtml(param.label)}</span><span class="ae-prop-input"><span class="ae-elem-name" title="JS 代码已隐藏, 点「代码」展开编辑">📝 已填写脚本（${String(value).length} 字符）</span><button type="button" class="secondary-button" data-ae-sel-code ${editor.running ? 'disabled' : ''} title="展开查看/编辑 JS 代码">代码</button></span></label>`;
          }
          const pickBtn = AE_DATA_ACTIONS.has(selected.action) && param.name === 'source'
            ? '<button type="button" class="secondary-button ae-excel-pick" data-ae-excel-pick="source" title="在已打开的 Excel 中框选区域, Ctrl+Alt 确认填入">📥 从Excel获取</button>'
            : '';
          const refBtn = AE_REF_PARAMS.has(param.name) ? `<button type="button" class="secondary-button" data-ae-ref="${param.name}" ${editor.running ? 'disabled' : ''} title="点选插入上一步输出/变量, 不用手写代码">🧩 插入引用</button>` : '';
          const scriptNameBtn = (selected.action === 'web_js' && param.name === 'script' && String(value ?? '').trim())
            ? `<button type="button" class="secondary-button" data-ae-sel-name ${editor.running ? 'disabled' : ''} title="收起代码, 只显示摘要">摘要</button>` : '';
          const sourceActions = (pickBtn || refBtn || scriptNameBtn) ? `<span class="ae-prop-actions">${pickBtn}${refBtn}${scriptNameBtn}</span>` : '';
          return `<label class="ae-prop-row"><span>${escapeHtml(param.label)}</span><span class="ae-source-wrap"><textarea data-ae-param="${param.name}" rows="4" placeholder="${escapeHtml(param.placeholder || '')}" ${editor.running ? 'disabled' : ''}>${escapeHtml(value ?? '')}</textarea>${sourceActions}</span></label>`;
        }
        if (param.type === 'select') {
          const options = (param.options || []).map(([optValue, optLabel]) => `<option value="${escapeHtml(optValue)}" ${String(value) === String(optValue) ? 'selected' : ''}>${escapeHtml(optLabel)}</option>`).join('');
          const areaPick = selected.action === 'excel_read' && param.name === 'range'
            ? '<button type="button" class="secondary-button ae-excel-pick" data-ae-excel-pick="area" title="在已打开的 Excel 中框选区域, 自动填入下方行列参数">📥 框选区域</button>'
            : '';
          return `<label class="ae-prop-row"><span>${escapeHtml(param.label)}</span><span class="ae-prop-input"><select data-ae-param="${param.name}" ${editor.running ? 'disabled' : ''}>${options}</select>${areaPick}</span></label>`;
        }
        const chooseButton = param.type === 'path-file' || param.type === 'path-folder'
          ? `<button type="button" class="secondary-button ae-choose" data-ae-choose="${param.name}" data-ae-kind="${param.type === 'path-file' ? 'file' : 'folder'}" ${editor.running ? 'disabled' : ''}>选择</button>`
          : '';
        const listPagesBtn = selected.action === 'web_select_page' && param.name === 'keyword'
          ? `<button type="button" class="secondary-button ae-list-pages" data-ae-list-pages title="从已连接端口拉取窗口列表, 点选后自动填入匹配方式和关键字" ${editor.running ? 'disabled' : ''}>📋 获取已打开窗口</button>`
          : '';
        const pickButtons = [];
        if (selected.action === 'hotkey' && param.name === 'keys') {
          pickButtons.push(`<button type="button" class="secondary-button" data-ae-hotkey-kb ${editor.running ? 'disabled' : ''} title="弹出虚拟键盘, 鼠标点选修饰键和主键, 自动拼好填入">🎹 虚拟键盘</button>`);
          pickButtons.push(`<button type="button" class="secondary-button" data-ae-hotkey-record ${editor.running ? 'disabled' : ''} title="点击后按一下组合键(如 Ctrl+C), 自动填入">⌨ 录制按键</button>`);
        }
        if ((selected.action === 'window_activate' || selected.action === 'window_close' || selected.action === 'window_maximize') && param.name === 'title') {
          pickButtons.push(`<button type="button" class="secondary-button" data-ae-win-list ${editor.running ? 'disabled' : ''} title="列出桌面上所有可见窗口, 点选后自动填入标题并置顶预览">📋 获取窗口</button>`);
        }
        if ((selected.action === 'excel_read' || selected.action === 'excel_write') && param.name === 'sheet') {
          pickButtons.push(`<button type="button" class="secondary-button" data-ae-sheets ${editor.running ? 'disabled' : ''} title="从已打开的 Excel 中列出工作表, 点选填入">📥 获取工作表</button>`);
        }
        if (selected.action === 'web_open' && param.name === 'url') {
          pickButtons.push(`<button type="button" class="secondary-button" data-ae-url-list ${editor.running ? 'disabled' : ''} title="列出已打开网页窗口的网址, 点选填入">📋 从窗口获取网址</button>`);
        }
        if (['list_extract_col', 'list_filter', 'list_lookup'].includes(selected.action) && (param.name === 'col' || param.name === 'cond1_col')) {
          pickButtons.push(`<button type="button" class="secondary-button" data-ae-col-pick="${param.name}" ${editor.running ? 'disabled' : ''} title="解析「数据来源」首行表头, 点选填入列">选列</button>`);
        }
        const aeColPickTargets = { data_get_field: ['field'], sku_color_img: ['color_col', 'path_col'], sku_barcode_fill: ['color_col', 'size_col', 'bc_col'] };
        if (aeColPickTargets[selected.action] && aeColPickTargets[selected.action].includes(param.name)) {
          pickButtons.push(`<button type="button" class="secondary-button" data-ae-prod-cols="${param.name}" ${editor.running ? 'disabled' : ''} title="从已同步的商品数据表读出全部列名(含 SKU 列), 点选填入; 表头随上传更新">选列名</button>`);
        }
        if ((selected.action === 'set_variable' && param.name === 'name') || (selected.action === 'loop_start' && param.name === 'item_var')) {
          pickButtons.push(`<button type="button" class="secondary-button" data-ae-var-pick ${editor.running ? 'disabled' : ''} title="列出本流程里已保存过的变量名, 点选填入, 不用手打">🔤 选变量</button>`);
        }
        const refButton = AE_REF_PARAMS.has(param.name) && !meta.marker ? `<button type="button" class="secondary-button" data-ae-ref="${param.name}" ${editor.running ? 'disabled' : ''} title="点选插入上一步输出/变量, 不用手写代码">🧩 插入引用</button>` : '';
        // 代码型参数: 默认只显示友好名称(元素/窗口), 代码隐藏, 点「代码」才展开
        const codeView = AE_CODE_PARAM_VIEW[param.name];
        const codeParam = codeView && codeView.match(selected.action) ? codeView : null;
        const codeName = codeParam ? String(selected.params[codeParam.nameKey] || '').trim() : '';
        if (codeParam && codeName && String(value ?? '').trim() && !codeToggled) {
          return `<label class="ae-prop-row"><span>${escapeHtml(param.label)}</span><span class="ae-prop-input"><span class="ae-elem-name" title="已定位「${escapeHtml(codeName)}」, 代码已隐藏">${codeParam.icon} ${escapeHtml(codeName)}</span><button type="button" class="secondary-button" data-ae-sel-code ${editor.running ? 'disabled' : ''} title="展开查看/修改代码">代码</button></span></label>`;
        }
        const nameToggleBtn = (codeParam && codeName)
          ? `<button type="button" class="secondary-button" data-ae-sel-name ${editor.running ? 'disabled' : ''} title="收起代码, 只显示名称">名称</button>` : '';
        // 组合键显示美化: 存的是 ctrl+v, 显示成 Ctrl + V
        const prettyKeys = (selected.action === 'hotkey' && param.name === 'keys' && value)
          ? String(value).split('+').filter(Boolean).map((k) => {
            const t = k.trim();
            return t.length === 1 ? t.toUpperCase() : t.charAt(0).toUpperCase() + t.slice(1);
          }).join(' + ')
          : null;
        return `<label class="ae-prop-row"><span>${escapeHtml(param.label)}</span><span class="ae-prop-input"><input type="text" data-ae-param="${param.name}" value="${escapeHtml(prettyKeys ?? (value ?? ''))}" placeholder="${escapeHtml(param.placeholder || '')}" ${editor.running ? 'disabled' : ''} />${chooseButton}${listPagesBtn}${pickButtons.join('')}${nameToggleBtn}${refButton}</span></label>`;
      }).join('');
      const retryRow = meta.marker ? '' : `<label class="ae-prop-row"><span>失败重试次数</span><input type="text" data-ae-param="__retries__" value="${escapeHtml(selected.params.__retries__ ?? '')}" placeholder="如 2, 留空不重试" ${editor.running ? 'disabled' : ''} /></label>`;
      const paramBaseline = (editor.paramSnapshot || {})[selected.uid];
      const paramDirty = paramBaseline !== JSON.stringify(selected.params);
      const paramSaveRow = `<div class="ae-prop-save"><button type="button" class="primary-button${paramDirty ? ' is-active' : ''}" data-ae-save-params ${editor.running ? 'disabled' : ''}>保存参数</button><span class="ae-save-state ${paramBaseline === undefined || paramDirty ? 'is-dirty' : 'is-saved'}">${paramBaseline === undefined ? '尚未保存过参数' : paramDirty ? '有未保存的修改' : '✓ 已保存'}</span></div>`;
      const webCapToggle = isWebEleAction
        ? `<button type="button" class="secondary-button ae-webcap-btn${editor.webCapture.active ? ' is-capturing' : ''}" data-ae-webcap-toggle ${editor.running ? 'disabled' : ''}>${editor.webCapture.active ? '停止捕捉' : '开始捕捉'}</button>`
        : '';
      const varNameHint = (selected.action === 'set_variable' || selected.action === 'loop_start')
        ? '<p class="ae-props-desc">💡 变量名是流程里自己起的名字, 和 Excel 表头是两回事; 建议和表头同名(点下方「🔤 选变量」里的表头名即可), 取表格数据本身用「取字段值 → 选列名」</p>'
        : '';
      const tmplRow = (selected.action === 'smart_move' || selected.action === 'smart_click')
        ? `<label class="ae-prop-row"><span>目标图</span><span class="ae-prop-input"><button type="button" class="secondary-button" data-ae-tmpl-pick ${editor.running ? 'disabled' : ''} title="点击后整个屏幕变暗, 用鼠标框住目标(如「尺码表」标签)再松手; 执行时按这张图找目标当前位置">🖼 框选目标图</button><span class="ae-tmpl-state" data-ae-tmpl-state>${selected.params.template ? '✓ 已框选' : '未框选'}</span></span></label>`
        : '';
      propsHtml = `<p class="ae-props-title">${meta.icon} ${escapeHtml(meta.label)}${webCapToggle}</p><p class="ae-props-desc">${escapeHtml(meta.desc || '')}</p>${varNameHint}${tmplRow}${(rows || '<p class="ae-props-empty">此动作无需参数</p>') + retryRow + paramSaveRow}`;
    }
  }

  const engineBadge = editor.engine.pythonAvailable === null
    ? '<span class="badge pending">● 引擎检测中</span>'
    : editor.engine.pythonAvailable
      ? '<span class="badge ready">● 引擎就绪</span>'
      : '<span class="badge danger">● 引擎不可用</span>';
  const captureConfirmHtml = editor.captureConfirm ? aeCaptureConfirmHtml(editor.captureConfirm) : '';
  const columnPickerHtml = editor.columnPicker ? aeColumnPickerHtml(editor.columnPicker) : '';
  const keyKeyboardHtml = editor.keyKeyboard ? aeKeyKeyboardHtml(editor.keyKeyboard) : '';

  const categoryOptions = AE_CATEGORIES.map((c) => `<option value="${escapeHtml(c)}"${editor.category === c ? ' selected' : ''}>${escapeHtml(c)}</option>`).join('');
  const logHtml = editor.logs.map((line) => `<div class="ae-log-line is-${line.kind}"><span>${line.time}</span>${escapeHtml(line.text)}</div>`).join('');
  const historyHtml = editor.history.length
    ? editor.history.map((entry) => {
      const expanded = editor.historyExpanded === entry.id;
      const detailRows = (entry.blocks || []).map((block) => `
        <div class="ae-hist-line is-${block.ok ? 'ok' : 'error'}">
          <span>${block.ok ? '✓' : '✗'}</span>
          <b>${escapeHtml(block.label || block.action)}</b>
          <small>${block.runs > 1 ? '执行 ' + block.runs + ' 次 · ' : ''}${block.elapsed_ms}ms</small>
          ${block.output ? `<em title="${escapeHtml(block.output)}">${escapeHtml(String(block.output).split('\n')[0].slice(0, 80))}</em>` : ''}
        </div>`).join('');
      return `
      <div class="ae-hist-item" data-ae-hist="${entry.id}">
        <div class="ae-hist-row">
          <span class="ae-hist-time">${escapeHtml(entry.startedAt || '')}</span>
          <span class="ae-hist-name">${escapeHtml(entry.name || '未命名流程')}</span>
          <span class="badge ${entry.ok ? 'ready' : 'danger'}">${entry.ok ? '成功' : '失败'}</span>
          <span class="ae-hist-meta">${entry.total || 0} 步 · ${entry.elapsedMs != null ? entry.elapsedMs + 'ms' : '-'}</span>
          <i class="ae-lib-arrow${expanded ? '' : ' is-collapsed'}"></i>
        </div>
        ${expanded ? `<div class="ae-hist-detail">${detailRows || '<p class="ae-props-empty">无步骤记录</p>'}</div>` : ''}
      </div>`;
    }).join('')
    : '<p class="ae-props-empty">暂无执行历史, 执行一次流程后自动记录(最多保留 50 条)</p>';

  return `
    <section class="ae-page">
      <div class="ae-toolbar">
        <div class="ae-toolbar-left">
          ${engineBadge}
          ${editor.workspace ? `
            <label class="template-category">类目<select class="ae-meta-select" data-ae-category aria-label="选择类目" ${editor.running ? 'disabled' : ''}>${categoryOptions}</select></label>
            <input id="ae-flow-name" class="template-name" title="${escapeHtml(editor.flowName)}" value="${escapeHtml(editor.flowName)}" readonly />
            <button type="button" class="primary-button" data-ae-save ${editor.running ? 'disabled' : ''}>保存模板</button>
          ` : `
          <input id="ae-flow-name" data-flow-title maxlength="80" placeholder="输入流程名称" aria-label="流程名称" value="${escapeHtml(editor.flowName)}" ${editor.running ? 'disabled' : ''} />
          <button type="button" class="secondary-button" data-ae-new-flow ${editor.running ? 'disabled' : ''}>新建</button>
          <button type="button" class="secondary-button" data-ae-save ${editor.running ? 'disabled' : ''}>保存</button>
          <button type="button" class="secondary-button" data-ae-load ${editor.running ? 'disabled' : ''}>加载</button>
          <button type="button" class="secondary-button" data-ae-delete-flow ${editor.running ? 'disabled' : ''}>删除</button>
          <button type="button" class="secondary-button" data-ae-export ${editor.running ? 'disabled' : ''}>导出</button>
          <button type="button" class="secondary-button" data-ae-import ${editor.running ? 'disabled' : ''}>导入</button>
          `}
          <span class="ae-toolbar-divider"></span>
          <button type="button" class="secondary-button" data-ae-group-collapse-all ${editor.running ? 'disabled' : ''}>全部折叠</button>
          <button type="button" class="secondary-button" data-ae-group-expand-all ${editor.running ? 'disabled' : ''}>全部展开</button>
          <button type="button" class="secondary-button" data-ae-group-new ${editor.running ? 'disabled' : ''}>+ 新建合集</button>
        </div>
        <div class="ae-toolbar-right">
          <input type="text" id="ae-test-artno" class="ae-test-artno" placeholder="${editor.blocks.some(b=>b.params?.listing_batch_start) ? '试运行货号，留空批量' : '试运行货号, 模拟任务中心'}" title="${editor.blocks.some(b=>b.params?.listing_batch_start) ? '填货号只执行一款，留空循环处理商品状态为空的商品' : editor.blocks.some(b => b.action === 'listing_row') ? '输入商品编码或商品编号精确试运行；留空取抖音表中首条商品状态为空的商品' : '填商品数据表里真实存在的货号，留空则不传'}" value="${escapeHtml(window.localStorage.getItem('aeTestArtno') || '')}" ${editor.running ? 'disabled' : ''} />
          ${editor.rerunFrom != null && !editor.running ? `<button type="button" class="secondary-button" data-ae-rerun title="跳过前 ${editor.rerunFrom} 步, 从上次失败的第 ${editor.rerunFrom + 1} 步开始执行">从失败处重跑</button>` : ''}
          <button type="button" class="secondary-button" data-ae-clear ${editor.running ? 'disabled' : ''}>清空画布</button>
          <button type="button" class="secondary-button" data-ae-run ${editor.running ? 'disabled' : ''}>${editor.running ? '执行中…' : '执行流程'}</button>
          ${editor.running ? '<button type="button" class="secondary-button" data-ae-stop>停止</button>' : ''}
        </div>
        ${editor.workspace ? listingFields(editor) : ''}
      </div>
      <div class="ae-layout">
        <aside class="ae-library" data-ae-library><p class="ae-panel-title">动作库</p>${libraryHtml}<p class="ae-lib-hint">拖到中间画布编排顺序执行</p></aside>
        <div class="ae-canvas" data-ae-canvas>
          <p class="ae-panel-title">流程画布</p>
          <div class="ae-chain${(editor.groups || []).length ? '' : ' no-groups'}" data-ae-chain style="${(editor.groups || []).length ? 'padding-left:50px' : 'padding-left:0'}" >${blocksHtml || '<div class="ae-canvas-empty">从左侧拖入动作开始编排</div>'}<svg class="ae-links" data-ae-links></svg></div>
        </div>
        <aside class="ae-props" data-ae-props><p class="ae-panel-title">动作参数</p>${mouseCapHtml}${webCapHtml}${propsHtml}
          <p class="ae-lib-hint">提示: 要用上一步的结果、循环序号或变量, 点输入框右侧「🧩 插入引用」按钮选择即可, 不用手写代码</p>
        </aside>
      </div>
      <div class="ae-log">
        <div class="ae-log-head">
          <p class="ae-panel-title">执行记录</p>
          <div class="ae-log-tabs">
            <button type="button" data-ae-logtab="log" class="${editor.logTab !== 'history' ? 'active' : ''}">日志</button>
            <button type="button" data-ae-logtab="history" class="${editor.logTab === 'history' ? 'active' : ''}">历史</button>
            ${editor.logTab === 'history' ? '<button type="button" class="ae-history-clear" data-ae-clear-history>清空历史</button>' : ''}
          </div>
        </div>
        ${editor.logTab === 'history' ? `<div class="ae-hist-list">${historyHtml}</div>` : `<div id="ae-log-lines" class="ae-log-lines">${logHtml}</div>`}
      </div>
      ${captureConfirmHtml}
      ${columnPickerHtml}
      ${keyKeyboardHtml}
    </section>`;
}

function aeRefreshRoute() {
  if (state.route !== 'action-editor') return;
  render();
}

// 「保存参数」只更新单个动作的界面基线，不代表整个流程已经写盘。
function flowSnapshot(editor, name = editor.flowName) {
  return JSON.stringify([name, editor.platform, editor.category, editor.shops, editor.listingSheet,
    editor.groups, editor.blocks.map(b => [b.action, b.params, b.groupId || null])]);
}

function populateFlow(editor, flow, name) {
    editor.checkedIds = [];
    editor.blocks = (flow.blocks || []).map((block) => {
      const meta = aeMeta(block.action);
      if (!meta) { console.warn('未知动作被跳过:', block.action); return null; }
      return {
        uid: `ae-${Date.now()}-${++aeUidSeed}`,
        action: block.action,
        label: meta.label || block.action,
        params: Object.assign(aeDefaultParams(meta), block.params || {}),
        groupId: block.groupId || null,
        status: 'idle',
        output: ''
      };
    }).filter(Boolean);
    editor.groups = Array.isArray(flow.groups) ? flow.groups : [];
    // 兜底: block有groupId但groups里找不到时自动补一个合集
    const gidsInBlocks = [...new Set(editor.blocks.filter(b=>b.groupId).map(b=>b.groupId))];
    gidsInBlocks.forEach(gid => {
      if (!editor.groups.find(g => g.id === gid)) {
        editor.groups.push({ id: gid, name: '未命名合集', collapsed: false });
      }
    });
    // 加载即基线: 每个动作的参数视为「已保存」状态
    editor.paramSnapshot = {};
    editor.blocks.forEach((block) => { editor.paramSnapshot[block.uid] = JSON.stringify(block.params); });
    editor.flowName = editor.savedName = name;
    editor.category = typeof flow.category === 'string' ? flow.category : '';
    editor.platform = typeof flow.platform === 'string' ? flow.platform : '';
    editor.shops = flow.shops || [];
    editor.listingSheet = editor.workspace ? flow.listingSheet || '' : '';
    editor.savedDraft = flowSnapshot(editor);
    editor.listingLock = null;
    editor.selectedUid = null;
    editor.logs = [];
    editor.rerunFrom = null;
}

async function aeLoadFlowByName(name) {
  const editor = ensureAeState();
  if (workspaceBusy || editor.running) return false;
  if (editor.workspace && !(await switchWorkspace(''))) return false;
  workspaceBusy = true;
  try {
    const flow = await api.actionEditor.loadFlow(name);
    populateFlow(editor, flow, name);
    appendAeLog(`已加载流程「${name}」, 共 ${editor.blocks.length} 个动作`, 'info');
    aeRefreshRoute();
    return true;
  } catch (error) {
    console.error('加载流程失败:', error, error.stack);
    toast('加载失败: ' + (error.message || error), 'error');
    return false;
  } finally { workspaceBusy = false; }
}

// The auto-publish runtime (same renderer window) uses this entry to jump
// from a connector straight into editing its bound action-editor flow.
window.__openAeFlow = (name) => {
  const flowName = String(name || '').trim();
  if (!flowName) return;
  navigate('action-editor');
  void aeLoadFlowByName(flowName);
};

function drawGroupLines() {
  const editor = ensureAeState();
  const chain = document.querySelector('[data-ae-chain]');
  const svg = document.querySelector('[data-ae-links]');
  if (!chain || !svg) return;
  const crect = chain.getBoundingClientRect();
  svg.setAttribute('width', String(crect.width));
  svg.setAttribute('height', String(crect.height));
  let html = '';
  const NS = 'http://www.w3.org/2000/svg';
  const COLOR = '#94a3b8';
  const W = 1.5;

  const groupEls = [...chain.querySelectorAll('.ae-tree-group:not(.is-orphan)')];
  if (groupEls.length === 0) { svg.innerHTML = ''; return; }

  // 合集框位置
  const parentBoxes = groupEls.map((grp) => {
    const p = grp.querySelector('.ae-tree-parent');
    const r = p.getBoundingClientRect();
    return { grp, p, left: r.left - crect.left, right: r.right - crect.left, cy: r.top - crect.top + r.height / 2 };
  });

  // 主竖线：合集框左边 36px
  const mainX = parentBoxes[0].left - 36;
  const topY = parentBoxes[0].cy;
  const botY = parentBoxes[parentBoxes.length - 1].cy;
  html += `<line x1="${mainX}" y1="${topY}" x2="${mainX}" y2="${botY}" stroke="${COLOR}" stroke-width="${W}"/>`;

  // 主竖线 → 合集框 短横线
  parentBoxes.forEach((pb) => {
    html += `<line x1="${mainX}" y1="${pb.cy}" x2="${pb.left}" y2="${pb.cy}" stroke="${COLOR}" stroke-width="${W}"/>`;
  });

  // 每个合集 → 动作
  groupEls.forEach((grp) => {
    const gid = grp.dataset.aeGroupId;
    const g = (editor.groups || []).find((x) => x.id === gid);
    if (!g) return;
    const pb = parentBoxes.find((p) => p.grp === grp);
    const x1 = pb.right;
    const y1 = pb.cy;
    const children = [...grp.querySelectorAll('.ae-tree-children .ae-block')];
    const branchX = x1 + 36;
    if (g.collapsed || children.length === 0) {
      html += `<line x1="${x1}" y1="${y1}" x2="${branchX}" y2="${y1}" stroke="${COLOR}" stroke-width="${W}"/>`;
      return;
    }
    const ys = children.map((c) => {
      const r = c.getBoundingClientRect();
      return r.top - crect.top + r.height / 2;
    });
    const yTop = ys[0], yBot = ys[ys.length - 1];
    // 合集框 → 分叉点
    html += `<line x1="${x1}" y1="${y1}" x2="${branchX}" y2="${y1}" stroke="${COLOR}" stroke-width="${W}"/>`;
    // 垂直分叉线
    html += `<line x1="${branchX}" y1="${yTop}" x2="${branchX}" y2="${yBot}" stroke="${COLOR}" stroke-width="${W}"/>`;
    // 分叉到动作
    children.forEach((c, k) => {
      const r = c.getBoundingClientRect();
      html += `<line x1="${branchX}" y1="${ys[k]}" x2="${r.left - crect.left - 8}" y2="${ys[k]}" stroke="${COLOR}" stroke-width="${W}"/>`;
    });
  });
  svg.innerHTML = html;
}

// 自定义弹窗（Electron 禁用了 window.prompt/confirm）
function aePrompt(title, defaultVal) {
  return new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'ae-modal-mask';
    mask.innerHTML = `<div class="ae-modal">
      <p class="ae-modal-title">${escapeHtml(title)}</p>
      <input class="ae-modal-input" maxlength="12" value="${escapeHtml(defaultVal || '')}" />
      <div class="ae-modal-btns">
        <button type="button" class="secondary-button" data-cancel>取消</button>
        <button type="button" class="primary-button" data-ok>确定</button>
      </div>
    </div>`;
    document.body.appendChild(mask);
    const input = mask.querySelector('.ae-modal-input');
    input.focus(); input.select();
    const close = (val) => { mask.remove(); resolve(val); };
    mask.querySelector('[data-cancel]').addEventListener('click', () => close(null));
    mask.querySelector('[data-ok]').addEventListener('click', () => close(input.value.trim()));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') close(input.value.trim()); if (e.key === 'Escape') close(null); });
    mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(null); });
  });
}
function aeConfirm(title) {
  return new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'ae-modal-mask';
    mask.innerHTML = `<div class="ae-modal">
      <p class="ae-modal-title">${escapeHtml(title)}</p>
      <div class="ae-modal-btns">
        <button type="button" class="secondary-button" data-cancel>取消</button>
        <button type="button" class="primary-button" data-ok>确定</button>
      </div>
    </div>`;
    document.body.appendChild(mask);
    const close = (val) => { mask.remove(); resolve(val); };
    mask.querySelector('[data-cancel]').addEventListener('click', () => close(false));
    mask.querySelector('[data-ok]').addEventListener('click', () => close(true));
    mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(false); });
  });
}
// 删除合集专用：竖排三按钮
function aeDeleteGroupModal(title, memberCount) {
  return new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'ae-modal-mask';
    mask.innerHTML = `<div class="ae-modal">
      <p class="ae-modal-title">${escapeHtml(title)}</p>
      <p style="font-size:12px;color:#6b7280;margin-bottom:14px;">合集内有 ${memberCount} 个动作：</p>
      <div class="ae-modal-btns column">
        <button type="button" class="primary-button" data-keep>删除合集（动作保留）</button>
        <button type="button" class="secondary-button" data-delete>删除合集（全部删除）</button>
        <button type="button" class="secondary-button" data-cancel>取消</button>
      </div>
    </div>`;
    document.body.appendChild(mask);
    const close = (val) => { mask.remove(); resolve(val); };
    mask.querySelector('[data-keep]').addEventListener('click', () => close('keep'));
    mask.querySelector('[data-delete]').addEventListener('click', () => close('delete'));
    mask.querySelector('[data-cancel]').addEventListener('click', () => close(null));
    mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(null); });
  });
}

function bindActionEditorEvents() {
  const editor = ensureAeState();
  if (editor.workspace) bindListingFields(editor);
  setTimeout(drawGroupLines, 100);
  setTimeout(drawGroupLines, 400);
  window.addEventListener('resize', drawGroupLines);
  window.addEventListener('scroll', drawGroupLines, true);
  if (!aeEventBound && api.actionEditor) {
    aeEventBound = true;
    api.actionEditor.onEvent((data) => handleAeEvent(data));
  }
  if (api.actionEditor && editor.engine.pythonAvailable === null) {
    api.actionEditor.status()
      .then((status) => { editor.engine = status; aeRefreshRoute(); })
      .catch(() => { editor.engine = { pythonAvailable: false }; aeRefreshRoute(); });
  }
  if (api.getDebugPort && editor.appDebugPort === undefined) {
    editor.appDebugPort = null;
    api.getDebugPort()
      .then((port) => { editor.appDebugPort = Number(port) || null; aeRefreshRoute(); })
      .catch(() => { editor.appDebugPort = null; });
  }
  // 用一次性标记兜底: 已保存流程为空数组时, 若按 flows.length 判断, 每次 render 都会
  // 重新发 listFlows, 其回调再触发 render, 形成无限循环把整个页面DOM反复重建。
  if (api.actionEditor && !editor.flowsLoaded) {
    editor.flowsLoaded = true;
    api.actionEditor.listFlows()
      .then((flows) => { editor.flows = flows || []; aeRefreshRoute(); })
      .catch(() => { editor.flowsLoaded = false; });
  }
  container.querySelector('[data-ae-category]')?.addEventListener('change', event => {
    const category = event.target.value;
    event.target.value = editor.category;
    void switchWorkspace(editor.workspace,category);
  });
  container.querySelector('[data-flow-title]')?.addEventListener('input',event=>{ editor.flowName=event.target.value; });
  if (api.actionEditor && !editor.historyLoaded) {
    editor.historyLoaded = true;
    api.actionEditor.getHistory()
      .then((history) => { editor.history = history || []; aeRefreshRoute(); })
      .catch(() => { editor.historyLoaded = false; });
  }

  // 动作库分类折叠: 只切换当前 DOM 节点, 不触发整页 render
  container.querySelectorAll('[data-ae-cat-toggle]').forEach((node) => node.addEventListener('click', () => {
    const cat = node.dataset.aeCatToggle;
    editor.collapsedCats = editor.collapsedCats || {};
    editor.collapsedCats[cat] = !editor.collapsedCats[cat];
    const group = node.closest('.ae-lib-group');
    if (group) group.classList.toggle('is-collapsed', Boolean(editor.collapsedCats[cat]));
  }));

  container.querySelectorAll('[data-ae-action]').forEach((node) => {
    node.addEventListener('dragstart', (event) => {
      event.dataTransfer.setData('text/ae-action', node.dataset.aeAction);
      event.dataTransfer.effectAllowed = 'copy';
    });
  });

  const chain = container.querySelector('[data-ae-chain]');
  const canvas = container.querySelector('[data-ae-canvas]');

  // 落点归属: 在 blocks(已排除被移动块) 的 insertIndex 处插入时应属于哪个合集
  // 前后同组→入组; 仅前侧是组(组尾外)→入该组; 仅后侧是组(组头外)→入该组;
  // 前后是两个不同组/都是散动作→散动作(null)
  const resolveGroupAt = (blocks, insertIndex) => {
    const k = Math.max(0, Math.min(insertIndex, blocks.length));
    const prev = k > 0 ? blocks[k - 1] : null;
    const next = k < blocks.length ? blocks[k] : null;
    const pg = prev ? (prev.groupId || null) : null;
    const ng = next ? (next.groupId || null) : null;
    if (pg && ng) return pg === ng ? pg : null;
    return pg || ng || null;
  };

  // 空合集(无成员)插入位置: 排在它后面的第一个合集成员之前, 找不到则末尾
  const emptyGroupInsertIndex = (gid) => {
    const order = (editor.groups || []).map((g) => g.id);
    const myPos = order.indexOf(gid);
    if (myPos < 0) return editor.blocks.length;
    const laterGids = new Set(order.slice(myPos + 1));
    for (let i = 0; i < editor.blocks.length; i++) {
      const bGid = editor.blocks[i].groupId;
      if (bGid && laterGids.has(bGid)) return i;
    }
    return editor.blocks.length;
  };

  // 组合动作展开: meta.combo 存在时一块变多块, 参数全部预填好
  const buildBlocksForAction = (actionId) => {
    const meta = aeMeta(actionId);
    if (!meta) return [];
    if (Array.isArray(meta.combo) && meta.combo.length) {
      return meta.combo.map((item) => {
        const itemMeta = aeMeta(item.action);
        if (!itemMeta) return null;
        return {
          uid: `ae-${Date.now()}-${++aeUidSeed}`,
          action: item.action,
          label: item.label || itemMeta.label,
          params: Object.assign(aeDefaultParams(itemMeta), item.params || {}),
          status: 'idle',
          output: ''
        };
      }).filter(Boolean);
    }
    return [{ uid: `ae-${Date.now()}-${++aeUidSeed}`, action: actionId, label: meta.label, params: aeDefaultParams(meta), status: 'idle', output: '' }];
  };

  const insertBlock = (actionId, index) => {
    const meta = aeMeta(actionId);
    if (!meta) return;
    const blocks = buildBlocksForAction(actionId);
    if (!blocks.length) return;
    let at = index;
    if (at === null || at === undefined || at < 0 || at > editor.blocks.length) at = editor.blocks.length;
    // 新动作默认不进合集; 仅当落点严格位于同一合集两成员中间时才入组
    const k = Math.max(0, Math.min(at, editor.blocks.length));
    const prevAt = k > 0 ? editor.blocks[k - 1] : null;
    const nextAt = k < editor.blocks.length ? editor.blocks[k] : null;
    const gid = (prevAt && nextAt && prevAt.groupId && prevAt.groupId === nextAt.groupId) ? prevAt.groupId : null;
    if (gid) blocks.forEach((b) => { b.groupId = gid; });
    editor.blocks.splice(at, 0, ...blocks);
    editor.selectedUid = blocks[blocks.length - 1].uid;
    if (blocks.length > 1) toast(`已插入组合「${meta.label}」, 共 ${blocks.length} 步, 参数已预填`, 'ok');
    aeRefreshRoute();
  };

  // 拖到合集名称按钮: 新动作直接加入指定合集(追加组尾; 空合集按合集顺序定位)
  const insertBlockInGroup = (actionId, gid) => {
    if (!(editor.groups || []).some((g) => g.id === gid)) return;
    let at = -1;
    for (let i = editor.blocks.length - 1; i >= 0; i--) {
      if (editor.blocks[i].groupId === gid) { at = i + 1; break; }
    }
    if (at < 0) at = emptyGroupInsertIndex(gid);
    const meta = aeMeta(actionId);
    if (!meta) return;
    const blocks = buildBlocksForAction(actionId);
    if (!blocks.length) return;
    blocks.forEach((b) => { b.groupId = gid; });
    editor.blocks.splice(at, 0, ...blocks);
    editor.selectedUid = blocks[blocks.length - 1].uid;
    if (blocks.length > 1) toast(`已插入组合「${meta.label}」, 共 ${blocks.length} 步, 参数已预填`, 'ok');
    aeRefreshRoute();
  };

  // 拖到合集名称按钮: 把已有动作移入指定合集
  const moveBlockToGroup = (uid, gid) => {
    if (!(editor.groups || []).some((g) => g.id === gid)) return;
    const fromIndex = editor.blocks.findIndex((b) => b.uid === uid);
    if (fromIndex < 0) return;
    const [moved] = editor.blocks.splice(fromIndex, 1);
    let at = -1;
    for (let i = editor.blocks.length - 1; i >= 0; i--) {
      if (editor.blocks[i].groupId === gid) { at = i + 1; break; }
    }
    if (at < 0) at = emptyGroupInsertIndex(gid);
    moved.groupId = gid;
    editor.blocks.splice(at, 0, moved);
    aeRefreshRoute();
  };

  const clearDropMarks = () => {
    container.querySelectorAll('.ae-block.drop-before, .ae-block.drop-after').forEach((node) => node.classList.remove('drop-before', 'drop-after'));
    container.querySelectorAll('.ae-tree-parent.drop-on-group').forEach((node) => node.classList.remove('drop-on-group'));
  };

  // 合集名称按钮接收拖放: 拖到按钮上 = 加入该合集(折叠时这是唯一入口)
  if (chain) {
    chain.querySelectorAll('.ae-tree-parent[data-ae-group-toggle]').forEach((head) => {
      const headGid = head.dataset.aeGroupToggle;
      head.addEventListener('dragover', (event) => {
        if (editor.running) return;
        event.preventDefault();
        event.stopPropagation();
        clearDropMarks();
        head.classList.add('drop-on-group');
      });
      head.addEventListener('dragleave', () => head.classList.remove('drop-on-group'));
      head.addEventListener('drop', (event) => {
        if (editor.running) return;
        event.preventDefault();
        event.stopPropagation();
        head.classList.remove('drop-on-group');
        const actionId = event.dataTransfer.getData('text/ae-action');
        const uid = event.dataTransfer.getData('text/ae-uid');
        if (actionId) insertBlockInGroup(actionId, headGid);
        else if (uid) moveBlockToGroup(uid, headGid);
      });
    });
  }

  if (canvas) {
    canvas.addEventListener('dragover', (event) => {
      if (editor.running) return;
      event.preventDefault();
    });
    canvas.addEventListener('drop', (event) => {
      if (editor.running) return;
      event.preventDefault();
      const actionId = event.dataTransfer.getData('text/ae-action');
      if (actionId) insertBlock(actionId, editor.blocks.length);
    });
  }

  if (chain) {
    chain.querySelectorAll('.ae-block').forEach((node) => {
      node.addEventListener('click', (event) => {
        if (event.target.closest('button')) return;
        const uid = node.dataset.aeUid;
        if (event.ctrlKey || event.metaKey) {
          // Ctrl+多选
          const idx = editor.checkedIds.indexOf(uid);
          if (idx >= 0) editor.checkedIds.splice(idx, 1);
          else editor.checkedIds.push(uid);
          node.classList.toggle('is-checked', idx < 0);
        } else {
          editor.checkedIds = [];
          editor.selectedUid = uid;
          aeRefreshRoute();
        }
      });
      node.addEventListener('dragstart', (event) => {
        event.dataTransfer.setData('text/ae-uid', node.dataset.aeUid);
        event.dataTransfer.effectAllowed = 'move';
      });
      node.addEventListener('dragover', (event) => {
        if (editor.running) return;
        event.preventDefault();
        clearDropMarks();
        const rect = node.getBoundingClientRect();
        node.classList.add(event.clientY < rect.top + rect.height / 2 ? 'drop-before' : 'drop-after');
      });
      node.addEventListener('dragleave', clearDropMarks);
      node.addEventListener('drop', (event) => {
        if (editor.running) return;
        event.preventDefault();
        event.stopPropagation();
        clearDropMarks();
        const actionId = event.dataTransfer.getData('text/ae-action');
        const uid = event.dataTransfer.getData('text/ae-uid');
        const rect = node.getBoundingClientRect();
        const before = event.clientY < rect.top + rect.height / 2;
        const targetIndex = Number(node.dataset.aeIndex);
        if (actionId) {
          insertBlock(actionId, before ? targetIndex : targetIndex + 1);
          return;
        }
        if (uid) {
          const fromIndex = editor.blocks.findIndex((block) => block.uid === uid);
          if (fromIndex < 0) return;
          const [moved] = editor.blocks.splice(fromIndex, 1);
          let toIndex = targetIndex + (before ? 0 : 1);
          if (fromIndex < toIndex) toIndex -= 1;
          toIndex = Math.max(0, Math.min(toIndex, editor.blocks.length));
          // 按落点前后邻居重算归属: 拖进合集自动入组, 拖到散动作区自动出组
          const moveGid = resolveGroupAt(editor.blocks, toIndex);
          moved.groupId = moveGid || null;
          editor.blocks.splice(toIndex, 0, moved);
          aeRefreshRoute();
        }
      });
    });
  }

  container.querySelectorAll('[data-ae-del]').forEach((button) => button.addEventListener('click', () => {
    const uid = button.dataset.aeDel;
    editor.blocks = editor.blocks.filter((block) => block.uid !== uid);
    if (editor.selectedUid === uid) editor.selectedUid = null;
    if (editor.paramSnapshot) delete editor.paramSnapshot[uid];
    aeRefreshRoute();
  }));
  container.querySelectorAll('[data-ae-up]').forEach((button) => button.addEventListener('click', () => {
    const index = editor.blocks.findIndex((block) => block.uid === button.dataset.aeUp);
    if (index > 0) { [editor.blocks[index - 1], editor.blocks[index]] = [editor.blocks[index], editor.blocks[index - 1]]; aeRefreshRoute(); }
  }));
  container.querySelectorAll('[data-ae-down]').forEach((button) => button.addEventListener('click', () => {
    const index = editor.blocks.findIndex((block) => block.uid === button.dataset.aeDown);
    if (index >= 0 && index < editor.blocks.length - 1) { [editor.blocks[index + 1], editor.blocks[index]] = [editor.blocks[index], editor.blocks[index + 1]]; aeRefreshRoute(); }
  }));

  // ===== 合集事件 =====
  // 点合集框折叠/展开
  container.querySelectorAll('[data-ae-group-toggle]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-ae-group-rename], [data-ae-group-del]')) return;
      const gid = el.dataset.aeGroupToggle;
      const g = (editor.groups || []).find((x) => x.id === gid);
      if (g) { g.collapsed = !g.collapsed; aeRefreshRoute(); }
    });
  });
  // 重命名
  container.querySelectorAll('[data-ae-group-rename]').forEach((el) => el.addEventListener('click', async (e) => {
    e.stopPropagation();
    const gid = el.dataset.aeGroupRename;
    const g = (editor.groups || []).find((x) => x.id === gid);
    if (!g) return;
    const name = await aePrompt('合集名称（最多12个汉字）', g.name || '');
    if (name && name.trim()) { g.name = name.trim().slice(0, 12); aeRefreshRoute(); }
  }));
  // 删除合集
  container.querySelectorAll('[data-ae-group-del]').forEach((el) => el.addEventListener('click', async (e) => {
    e.stopPropagation();
    const gid = el.dataset.aeGroupDel;
    const g = (editor.groups || []).find((x) => x.id === gid);
    if (!g) return;
    const memberCount = editor.blocks.filter((b) => b.groupId === gid).length;
    const choice = await aeDeleteGroupModal(`删除合集「${g.name}」？`, memberCount);
    if (choice === 'keep') {
      editor.blocks.forEach((b) => { if (b.groupId === gid) b.groupId = null; });
      editor.groups = editor.groups.filter((x) => x.id !== gid);
      aeRefreshRoute();
    } else if (choice === 'delete') {
      editor.blocks = editor.blocks.filter((b) => b.groupId !== gid);
      editor.groups = editor.groups.filter((x) => x.id !== gid);
      aeRefreshRoute();
    }
  }));
  // 全部折叠/展开
  container.querySelector('[data-ae-group-collapse-all]')?.addEventListener('click', () => {
    (editor.groups || []).forEach((g) => { g.collapsed = true; });
    aeRefreshRoute();
  });
  container.querySelector('[data-ae-group-expand-all]')?.addEventListener('click', () => {
    (editor.groups || []).forEach((g) => { g.collapsed = false; });
    aeRefreshRoute();
  });
  // 新建空合集
  container.querySelector('[data-ae-group-new]')?.addEventListener('click', async () => {
    const name = await aePrompt('新建合集名称（最多12个汉字）', '新建合集');
    if (!name || !name.trim()) return;
    const gid = `g-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    editor.groups = editor.groups || [];
    editor.groups.push({ id: gid, name: name.trim().slice(0, 12), collapsed: false });
    aeRefreshRoute();
  });

  // 右键动作块：组合为合集 / 移出合集
  container.querySelectorAll('.ae-block').forEach((el) => {
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const uid = el.dataset.aeUid;
      const block = editor.blocks.find((b) => b.uid === uid);
      if (!block) return;
      // 移除旧菜单
      document.querySelectorAll('.ae-ctxmenu').forEach((m) => m.remove());
      const menu = document.createElement('div');
      menu.className = 'ae-ctxmenu';
      menu.style.left = e.clientX + 'px';
      menu.style.top = e.clientY + 'px';
      let html = '<div class="ae-ctxmenu-title">合集操作</div>';
      const checkedCount = (editor.checkedIds || []).length;
      if (checkedCount > 0) {
        html += `<div class="ae-ctxmenu-item" data-gid="__group_checked__">📦 组合为合集（已选 ${checkedCount} 个）</div>`;
      }
      html += `<div class="ae-ctxmenu-item" data-gid="__new__">＋ 新建合集并放入此动作</div>`;
      menu.innerHTML = html;
      document.body.appendChild(menu);
      menu.querySelectorAll('.ae-ctxmenu-item').forEach((item) => {
        item.addEventListener('click', async () => {
          const gid = item.dataset.gid;
          if (gid === '__new__') {
            const name = await aePrompt('新建合集名称（最多12个汉字）', '新建合集');
            if (name && name.trim()) {
              const newGid = `g-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
              editor.groups.push({ id: newGid, name: name.trim().slice(0, 12), collapsed: false });
              block.groupId = newGid;
            }
          } else if (gid === '__group_checked__') {
            const checked = [...(editor.checkedIds || [])];
            if (checked.length === 0) { toast('没有选中的动作，请先 Ctrl+点击多选', 'error'); return; }
            const name = await aePrompt(`组合为合集（选中了 ${checked.length} 个动作，最多12个汉字）`, '合集');
            if (name && name.trim()) {
              const newGid = `g-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
              editor.groups.push({ id: newGid, name: name.trim().slice(0, 12), collapsed: false });
              editor.blocks.forEach((b) => { if (checked.includes(b.uid)) b.groupId = newGid; });
              editor.checkedIds = [];
              toast(`已打包 ${checked.length} 个动作为「${name.trim().slice(0, 12)}」`, 'success');
            }
          } else if (gid === '__ungroup__') {
            block.groupId = null;
          } else {
            block.groupId = gid;
          }
          menu.remove();
          aeRefreshRoute();
        });
      });
      const close = (ev) => { if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener('click', close); } };
      setTimeout(() => document.addEventListener('click', close), 0);
    });
  });

  container.querySelectorAll('[data-ae-param]').forEach((input) => {
    const selected = editor.blocks.find((block) => block.uid === editor.selectedUid);
    if (!selected) return;
    const eventName = input.type === 'checkbox' || input.tagName === 'SELECT' ? 'change' : 'input';
    input.addEventListener(eventName, () => {
      selected.params[input.dataset.aeParam] = input.type === 'checkbox' ? input.checked : input.value;
      // 组合键存储一律规范化小写无空格(ctrl+v), 显示层才做大写美化
      if (selected.action === 'hotkey' && input.dataset.aeParam === 'keys') {
        selected.params.keys = String(selected.params.keys || '').toLowerCase().replace(/\s+/g, '');
      }
      // 「同时保存为变量」勾选时, 变量名留空则自动用列名, 省得手工起名
      if (selected.action === 'data_get_field' && input.dataset.aeParam === 'save_var' && input.checked) {
        const fieldName0 = String(selected.params.field || '').trim();
        if (fieldName0 && !String(selected.params.var_name || '').trim()) {
          selected.params.var_name = fieldName0;
          const vnInput = container.querySelector('[data-ae-param="var_name"]');
          if (vnInput) vnInput.value = fieldName0;
        }
      }
      if (selected.action === 'web_attach' && input.dataset.aeParam === 'preset') {
        const portInput = container.querySelector('[data-ae-param="port"]');
        if (portInput) {
          const presetPort = input.value === 'rpa' ? '19753' : (input.value === 'app' ? String(editor.appDebugPort || '') : portInput.value);
          if (input.value) portInput.value = presetPort;
          selected.params.port = portInput.value;
        }
      }
      aeRefreshSaveIndicator(selected.uid);
    });
  });
  container.querySelectorAll('[data-ae-choose]').forEach((button) => button.addEventListener('click', async () => {
    const selected = editor.blocks.find((block) => block.uid === editor.selectedUid);
    if (!selected || !api.actionEditor) return;
    const chosen = await api.actionEditor.choosePath({ kind: button.dataset.aeKind });
    if (!chosen) return;
    selected.params[button.dataset.aeChoose] = chosen;
    const input = container.querySelector(`[data-ae-param="${button.dataset.aeChoose}"]`);
    if (input) input.value = chosen;
  }));

  // 通用: 在按钮下方插入点选列表(同时清掉其它选择器列表)
  const insertAePicker = (button, label, itemsHtml, hint) => {
    container.querySelectorAll('.ae-picker-row').forEach((node) => node.remove());
    const row = document.createElement('div');
    row.className = 'ae-prop-row ae-picker-row';
    row.innerHTML = `<span>${escapeHtml(label)}</span><span class="ae-prop-input"><div class="ae-page-list">${itemsHtml}</div><span class="ae-page-list-hint">${escapeHtml(hint)}</span></span>`;
    button.closest('.ae-prop-row')?.after(row);
    return row;
  };
  const aeFillParam = (name, value) => {
    const block = editor.blocks.find((b) => b.uid === editor.selectedUid);
    if (block) block.params[name] = value;
    const input = container.querySelector(`[data-ae-param="${name}"]`);
    if (input) input.value = value;
    aeRefreshSaveIndicator(editor.selectedUid);
  };

  // 保存状态指示: 面板状态文字 + 保存按钮样式 + 画布块上的未保存圆点, 全部就地更新不打断输入
  const aeRefreshSaveIndicator = (uid) => {
    const block = editor.blocks.find((b) => b.uid === uid);
    if (!block) return;
    const baseline = (editor.paramSnapshot || {})[uid];
    const dirty = baseline === undefined || baseline !== JSON.stringify(block.params);
    const stateEl = container.querySelector('.ae-save-state');
    if (stateEl) {
      stateEl.className = 'ae-save-state ' + (dirty ? 'is-dirty' : 'is-saved');
      stateEl.textContent = baseline === undefined ? '尚未保存过参数' : dirty ? '有未保存的修改' : '✓ 已保存';
    }
    const saveBtn = container.querySelector('[data-ae-save-params]');
    if (saveBtn) saveBtn.className = 'primary-button' + (dirty ? ' is-active' : '');
    const blockEl = container.querySelector(`.ae-block[data-ae-uid="${uid}"]`);
    if (blockEl) {
      let dot = blockEl.querySelector('.ae-block-dirty');
      if (dirty) {
        if (!dot) {
          dot = document.createElement('span');
          dot.className = 'ae-block-dirty';
          dot.title = '参数有未保存的修改';
          dot.textContent = '●';
          blockEl.querySelector('.ae-block-label')?.after(dot);
        }
      } else if (dot) {
        dot.remove();
      }
    }
  };

  // 保存参数: 把面板里所有输入框的值固化到当前动作块, 并作为后续对比基线
  container.querySelector('[data-ae-save-params]')?.addEventListener('click', () => {
    const block = editor.blocks.find((b) => b.uid === editor.selectedUid);
    if (!block) return;
    container.querySelectorAll('[data-ae-param]').forEach((input) => {
      let paramValue = input.type === 'checkbox' ? input.checked : input.value;
      // 组合键保存时规范回 ctrl+v 形式(输入框里显示的是美化后的 Ctrl + V)
      if (block.action === 'hotkey' && input.dataset.aeParam === 'keys') {
        paramValue = String(paramValue || '').toLowerCase().replace(/\s+/g, '');
      }
      block.params[input.dataset.aeParam] = paramValue;
    });
    editor.paramSnapshot = editor.paramSnapshot || {};
    editor.paramSnapshot[block.uid] = JSON.stringify(block.params);
    aeRefreshSaveIndicator(block.uid);
    appendAeLog(`动作「${block.label || block.action}」参数已保存`, 'success');
    toast('参数已保存', 'success');
  });

  // 元素选择器: 名称/代码 视图切换(默认只显示友好名称)
  container.querySelector('[data-ae-sel-code]')?.addEventListener('click', () => {
    editor.aeShowCode = editor.aeShowCode || {};
    editor.aeShowCode[editor.selectedUid] = true;
    render();
  });
  container.querySelector('[data-ae-sel-name]')?.addEventListener('click', () => {
    if (editor.aeShowCode) editor.aeShowCode[editor.selectedUid] = false;
    render();
  });

  // 虚拟键盘: 点选修饰键 + 主键, 自动拼接填入
  container.querySelector('[data-ae-hotkey-kb]')?.addEventListener('click', () => {
    editor.keyKeyboard = { mods: [] };
    render();
  });

  // 插入引用: 点选上一步输出/循环序号/变量, 插到输入框光标处, 全程免手写
  container.querySelectorAll('[data-ae-ref]').forEach((button) => button.addEventListener('click', () => {
    const target = container.querySelector(`[data-ae-param="${button.dataset.aeRef}"]`);
    if (!target) return;
    const refs = [{ token: '{{last}}', label: '上一步输出', desc: '紧跟的上一步产生的结果' }];
    const selectedIdx = editor.blocks.findIndex((b) => b.uid === editor.selectedUid);
    let loopDepth = 0;
    for (let i = 0; i < selectedIdx; i += 1) {
      const act = editor.blocks[i].action;
      if (act === 'loop_start') loopDepth += 1;
      else if (act === 'loop_end') loopDepth = Math.max(0, loopDepth - 1);
    }
    if (loopDepth > 0) {
      refs.push({ token: '{{i}}', label: '循环序号', desc: '所在循环的当前序号' });
      const loopStack = [];
      for (let i = 0; i < selectedIdx; i += 1) {
        const act = editor.blocks[i].action;
        if (act === 'loop_start') loopStack.push(String(editor.blocks[i].params.item_var || '').trim() || '当前项');
        else if (act === 'loop_end') loopStack.pop();
      }
      const itemVar = loopStack[loopStack.length - 1];
      if (itemVar) refs.push({ token: `{{var:${itemVar}}}`, label: `循环变量 · ${itemVar}`, desc: '循环「按列表遍历」模式的当前项, 每轮自动换成清单里的下一项' });
    }
    refs.push({ token: '{{var:货号}}', label: '任务变量 · 货号', desc: '任务中心传入的商品货号(试运行框里填的那个)' });
    refs.push({ token: '{{var:数据行}}', label: '任务变量 · 数据行', desc: '任务中心传入的数据行行号' });
    editor.blocks.forEach((b) => {
      if (b.action !== 'set_variable') return;
      const name = String(b.params.name || '').trim();
      if (name && !refs.some((r) => r.token === '{{var:' + name + '}}')) {
        refs.push({ token: `{{var:${name}}}`, label: '变量 · ' + name, desc: '本流程「设置变量」动作定义' });
      }
    });
    const items = refs.map((r, i) => `<button type="button" class="ae-page-item" data-ae-ref-index="${i}" title="${escapeHtml(r.desc)}"><span class="ae-page-item-title">${escapeHtml(r.label)}</span><span class="ae-page-item-url">${escapeHtml(r.token)}</span></button>`).join('');
    const row = insertAePicker(button, '插入引用', items, '点选一项, 自动插到输入框光标处, 不会覆盖已有内容');
    row.querySelectorAll('[data-ae-ref-index]').forEach((item) => item.addEventListener('click', () => {
      const ref = refs[Number(item.dataset.aeRefIndex)];
      if (!ref) return;
      const start = target.selectionStart ?? target.value.length;
      const end = target.selectionEnd ?? target.value.length;
      target.value = target.value.slice(0, start) + ref.token + target.value.slice(end);
      target.setSelectionRange(start + ref.token.length, start + ref.token.length);
      target.focus();
      target.dispatchEvent(new Event('input', { bubbles: true }));
      aeRefreshSaveIndicator(editor.selectedUid);
      row.remove();
    }));
  }));

  // 热键录制: 点击后按组合键自动填入
  container.querySelector('[data-ae-hotkey-record]')?.addEventListener('click', (event) => {
    const button = event.currentTarget;
    if (button.classList.contains('is-recording')) {
      button.__cleanup?.();
      return;
    }
    button.classList.add('is-recording');
    button.textContent = '请按组合键… (ESC 取消)';
    const finish = () => {
      document.removeEventListener('keydown', onKey, true);
      button.classList.remove('is-recording');
      button.textContent = '⌨ 录制按键';
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); finish(); return; }
      const parts = [];
      if (e.ctrlKey) parts.push('ctrl');
      if (e.altKey) parts.push('alt');
      if (e.shiftKey) parts.push('shift');
      if (e.metaKey) parts.push('win');
      const named = { ' ': 'space', 'Enter': 'enter', 'Tab': 'tab', 'Backspace': 'backspace', 'Delete': 'delete', 'ArrowUp': 'up', 'ArrowDown': 'down', 'ArrowLeft': 'left', 'ArrowRight': 'right', 'Home': 'home', 'End': 'end', 'PageUp': 'pageup', 'PageDown': 'pagedown', 'Insert': 'insert', 'Escape': 'esc' };
      const key = named[e.key] || (e.key.length === 1 ? e.key.toLowerCase() : (/^F\d{1,2}$/i.test(e.key) ? e.key.toLowerCase() : null));
      if (!key || !parts.length) return; // 纯单键不算组合键, 继续等待
      e.preventDefault();
      e.stopPropagation();
      aeFillParam('keys', parts.join('+') + '+' + key);
      finish();
    };
    button.__cleanup = finish;
    document.addEventListener('keydown', onKey, true);
  });

  // 桌面窗口选择: 列出可见窗口, 点选置顶预览并填入标题
  container.querySelector('[data-ae-win-list]')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = '正在获取…';
    try {
      const result = await api.actionEditor.windowList({});
      if (!result || result.ok !== true) return toast('获取窗口列表失败: ' + ((result && result.error) || '未知错误'), 'error');
      const wins = (Array.isArray(result.windows) ? result.windows : []).filter((w) => String(w.title || '').trim());
      if (!wins.length) return toast('没有找到带标题的可见窗口', 'warn');
      const items = wins.map((w, i) => `<button type="button" class="ae-page-item" data-ae-win-index="${i}" title="${escapeHtml(w.title)}"><span class="ae-page-item-title">${escapeHtml(w.title)}</span><span class="ae-page-item-url">${escapeHtml(w.exe || '')}</span></button>`).join('');
      const row = insertAePicker(button, '可见窗口', items, '点选窗口: 立即置顶预览, 同时填入标题');
      row.querySelectorAll('[data-ae-win-index]').forEach((item) => item.addEventListener('click', () => {
        row.querySelectorAll('.is-on').forEach((node) => node.classList.remove('is-on'));
        item.classList.add('is-on');
        const title = String(wins[Number(item.dataset.aeWinIndex)].title || '').trim();
        aeFillParam('title', title);
        api.actionEditor.windowList({ keyword: title }).catch(() => {});
      }));
    } catch (error) {
      toast('获取窗口列表失败: ' + error.message, 'error');
    } finally {
      button.disabled = false;
      button.textContent = '📋 获取窗口';
    }
  });

  // Excel 工作表选择: 列出已打开 Excel 的工作簿/工作表
  container.querySelector('[data-ae-sheets]')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = '正在获取…';
    try {
      const result = await api.actionEditor.excelSheets();
      if (!result || result.ok !== true) return toast('获取工作表失败: ' + ((result && result.error) || '未知错误'), 'error');
      const books = Array.isArray(result.books) ? result.books : [];
      const entries = [];
      books.forEach((b) => (Array.isArray(b.sheets) ? b.sheets : []).forEach((s) => entries.push({ book: b.name, sheet: s })));
      if (!entries.length) return toast('没有已打开的 Excel 工作簿', 'warn');
      const items = entries.map((en, i) => `<button type="button" class="ae-page-item" data-ae-sheet-index="${i}"><span class="ae-page-item-title">${escapeHtml(en.book)} › ${escapeHtml(en.sheet)}</span><span class="ae-page-item-url">工作表</span></button>`).join('');
      const row = insertAePicker(button, '工作表', items, '点选工作表, 自动填入名称');
      row.querySelectorAll('[data-ae-sheet-index]').forEach((item) => item.addEventListener('click', () => {
        row.querySelectorAll('.is-on').forEach((node) => node.classList.remove('is-on'));
        item.classList.add('is-on');
        aeFillParam('sheet', entries[Number(item.dataset.aeSheetIndex)].sheet);
      }));
    } catch (error) {
      toast('获取工作表失败: ' + error.message, 'error');
    } finally {
      button.disabled = false;
      button.textContent = '📥 获取工作表';
    }
  });

  // 从已打开网页窗口获取网址
  container.querySelector('[data-ae-url-list]')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const port = aeResolveAttachPort();
    if (!port) return toast('请先在画布中添加「附加已打开网页」动作并选好连接预设', 'error');
    button.disabled = true;
    button.textContent = '正在获取…';
    try {
      const result = await api.actionEditor.webListPages({ port });
      if (!result || result.ok !== true) return toast('获取窗口列表失败: ' + ((result && result.error) || '未知错误'), 'error');
      const pages = (Array.isArray(result.pages) ? result.pages : []).filter((page) => {
        const url = String(page.url || '').trim();
        const title = String(page.title || '').trim();
        return (title || url) && !url.startsWith('data:');
      });
      if (!pages.length) return toast('该端口下没有已打开的窗口', 'warn');
      const items = pages.map((page, i) => `<button type="button" class="ae-page-item" data-ae-url-index="${i}" title="${escapeHtml(aeDecodeUrl(String(page.url || '')))}"><span class="ae-page-item-title">${escapeHtml(String(page.title || '').trim() || '(无标题窗口)')}</span><span class="ae-page-item-url">${escapeHtml(aeFriendlyPageLine(page))}</span></button>`).join('');
      const row = insertAePicker(button, '窗口网址', items, '点选窗口, 把它的网址填入上方');
      row.querySelectorAll('[data-ae-url-index]').forEach((item) => item.addEventListener('click', () => {
        row.querySelectorAll('.is-on').forEach((node) => node.classList.remove('is-on'));
        item.classList.add('is-on');
        aeFillParam('url', String(pages[Number(item.dataset.aeUrlIndex)].url || '').trim());
      }));
    } catch (error) {
      toast('获取窗口列表失败: ' + error.message, 'error');
    } finally {
      button.disabled = false;
      button.textContent = '📋 从窗口获取网址';
    }
  });

  // 数据动作: 解析来源首行表头点选列
  container.querySelectorAll('[data-ae-col-pick]').forEach((button) => button.addEventListener('click', () => {
    const block = editor.blocks.find((b) => b.uid === editor.selectedUid);
    const source = String(block?.params.source || '');
    const firstLine = source.split(/\r?\n/).find((line) => line.trim()) || '';
    const cols = [...new Set(firstLine.split(/\t|,|\|/).map((s) => s.trim()).filter(Boolean))];
    if (!cols.length) return toast('请先在「数据来源」中放入带表头的数据(可用「📥 从Excel获取」)', 'warn');
    const paramName = button.dataset.aeColPick;
    const items = cols.map((col, i) => `<button type="button" class="ae-page-item" data-ae-col-index="${i}"><span class="ae-page-item-title">${escapeHtml(col)}</span><span class="ae-page-item-url">第 ${i + 1} 列</span></button>`).join('');
    const row = insertAePicker(button, '选择列', items, '点选列, 自动填入列名/列号');
    row.querySelectorAll('[data-ae-col-index]').forEach((item) => item.addEventListener('click', () => {
      row.querySelectorAll('.is-on').forEach((node) => node.classList.remove('is-on'));
      item.classList.add('is-on');
      aeFillParam(paramName, cols[Number(item.dataset.aeColIndex)]);
    }));
  }));

  // 试运行货号: 边打字边记住, 引擎状态轮询重渲染时输入框内容不丢
  container.querySelector('#ae-test-artno')?.addEventListener('input', (event) => {
    try { window.localStorage.setItem('aeTestArtno', event.target.value); } catch { /* 忽略持久化失败 */ }
  });

  // 商品数据动作: 「选列名」打开弹窗, 列名带示例值, 点选填入「列名」参数
  container.querySelectorAll('[data-ae-prod-cols]').forEach((button) => button.addEventListener('click', async () => {
    const targetParam = button.dataset.aeProdCols || 'field';
    if (!api.actionEditor?.productColumns) return toast('当前运行环境不支持读取商品数据表', 'error');
    button.disabled = true;
    button.textContent = '读取中…';
    try {
      const result = await api.actionEditor.productColumns();
      if (!result?.ok) return toast('读取商品数据表失败: ' + (result?.message || '请先在 上架AUTO-商品队列 上传 Excel 同步'), 'error');
      const items = [
        ...(Array.isArray(result.headers) ? result.headers : []).map((h) => ({ name: h.name, sample: h.sample || '', tag: '商品列' })),
        ...(Array.isArray(result.skuHeaders) ? result.skuHeaders : []).map((h) => ({ name: h.name, sample: h.sample || '', tag: 'SKU列' })),
      ];
      if (!items.length) return toast('商品数据表里还没有列, 请先在 上架AUTO-商品队列 上传 Excel 同步', 'warn');
      const block = editor.blocks.find((b) => b.uid === editor.selectedUid);
      editor.columnPicker = { items, selected: String((block?.params || {})[targetParam] || ''), param: targetParam };
      render();
    } finally {
      button.disabled = false;
      button.textContent = '选列名';

    }
  }));

  // 「选变量」: 分组列出 本流程变量 + 商品/SKU表头, 点选填入变量名输入框, 不用手打
  container.querySelector('[data-ae-var-pick]')?.addEventListener('click', async () => {
    const button = container.querySelector('[data-ae-var-pick]');
    if (!button) return;
    const selected = editor.blocks.find((b) => b.uid === editor.selectedUid);
    const targetParam = selected && selected.action === 'loop_start' ? 'item_var' : 'name';
    const names = [];
    editor.blocks.forEach((b) => {
      if (b.action !== 'set_variable') return;
      const n = String(b.params.name || '').trim();
      if (n && !names.includes(n)) names.push(n);
    });
    let headers = [];
    try {
      const result = await api.actionEditor?.productColumns?.();
      if (result?.ok) {
        headers = [
          ...(Array.isArray(result.headers) ? result.headers : []).map((h) => ({ name: h.name, tag: '商品列' })),
          ...(Array.isArray(result.skuHeaders) ? result.skuHeaders : []).map((h) => ({ name: h.name, tag: 'SKU列' })),
        ].filter((h) => h.name && !names.includes(h.name));
      }
    } catch { /* 读不到商品数据表时只显示流程变量 */ }
    const groupHead = (t) => `<div style="padding:6px 8px 2px;font-size:12px;color:#94a3b8;">${escapeHtml(t)}</div>`;
    const parts = [];
    if (names.length) {
      parts.push(groupHead('本流程变量（已保存的取值）'));
      parts.push(...names.map((n, i) => `<button type="button" class="ae-page-item" data-ae-var-index="${i}" title="填入变量名「${escapeHtml(n)}」"><span class="ae-page-item-title">🔤 ${escapeHtml(n)}</span></button>`));
    }
    if (headers.length) {
      parts.push(groupHead('Excel 表头（点选 = 变量与表头同名, 推荐）'));
      parts.push(...headers.map((h, i) => `<button type="button" class="ae-page-item" data-ae-hdr-index="${i}" title="填入表头名「${escapeHtml(h.name)}」"><span class="ae-page-item-title">📋 ${escapeHtml(h.name)}</span><span class="ae-page-item-url">${escapeHtml(h.tag)}</span></button>`));
    }
    if (!parts.length) parts.push('<span class="ae-page-list-hint">本流程还没有已保存的变量, 商品数据表也未同步; 直接在输入框里起个新名字即可</span>');
    const row = insertAePicker(button, '选变量', parts.join(''), '变量名自己起, 和表头没有强制关系; 循环里的「当前项」请在「插入引用」里选');
    row.querySelectorAll('[data-ae-var-index]').forEach((item) => item.addEventListener('click', () => {
      const name = names[Number(item.dataset.aeVarIndex)];
      if (!name) return;
      aeFillParam(targetParam, name);
      row.remove();
    }));
    row.querySelectorAll('[data-ae-hdr-index]').forEach((item) => item.addEventListener('click', () => {
      const h = headers[Number(item.dataset.aeHdrIndex)];
      if (!h) return;
      aeFillParam(targetParam, h.name);
      row.remove();
    }));
  });

  container.querySelector('[data-ae-list-pages]')?.addEventListener('click', async () => {
    const selected = editor.blocks.find((block) => block.uid === editor.selectedUid);
    if (!selected || !api.actionEditor?.webListPages) return;
    const port = aeResolveAttachPort();
    if (!port) return toast('请先在画布中添加「附加已打开网页」动作并选好连接预设', 'error');
    const button = container.querySelector('[data-ae-list-pages]');
    button.disabled = true;
    button.textContent = '正在获取…';
    try {
      const result = await api.actionEditor.webListPages({ port });
      if (!result || result.ok !== true) return toast('获取窗口列表失败: ' + ((result && result.error) || '未知错误'), 'error');
      // 无独立窗口的条目(内嵌 data: 页 / 空标题空网址)不显示, 点了也无法置顶预览
      const rawPages = Array.isArray(result.pages) ? result.pages : [];
      const pages = rawPages.filter((page) => {
        const url = String(page.url || '').trim();
        const title = String(page.title || '').trim();
        if (!title && !url) return false;
        if (url.startsWith('data:')) return false;
        return true;
      });
      if (rawPages.length && !pages.length) return toast('打开的窗口都不是独立窗口(内嵌页面无法置顶), 请从动作库拖入「启动浏览器」打开新窗口', 'warn');
      if (!pages.length) return toast('该端口下没有已打开的窗口', 'warn');
      container.querySelectorAll('.ae-picker-row, #ae-page-picker-row').forEach((node) => node.remove());
      const titleCount = {};
      pages.forEach((page) => { const title = String(page.title || '').trim(); titleCount[title] = (titleCount[title] || 0) + 1; });
      const items = pages.map((page, index) => {
        const title = String(page.title || '').trim();
        const dup = !title || titleCount[title] > 1;
        const fullUrl = aeDecodeUrl(String(page.url || '').trim());
        return `<button type="button" class="ae-page-item${dup ? ' is-dup' : ''}" data-ae-page-index="${index}" title="${escapeHtml(fullUrl || '(无网址)')}">
          <span class="ae-page-item-title">${escapeHtml(title || '(无标题窗口)')}${dup ? '<em class="ae-page-dup-badge">重名·按网址匹配</em>' : ''}</span>
          <span class="ae-page-item-url">${escapeHtml(aeFriendlyPageLine(page))}</span>
        </button>`;
      }).join('');
      const row = document.createElement('div');
      row.className = 'ae-prop-row ae-picker-row ae-page-picker-row';
      row.id = 'ae-page-picker-row';
      row.innerHTML = `<span>已打开窗口</span><span class="ae-prop-input"><div class="ae-page-list">${items}</div><span class="ae-page-list-hint" id="ae-page-list-hint">点选窗口: 该窗口立即置顶到屏幕最前, 同时自动填入匹配方式与关键字</span></span>`;
      button.closest('.ae-prop-row')?.after(row);
      row.querySelectorAll('[data-ae-page-index]').forEach((item) => item.addEventListener('click', () => {
        const index = Number(item.dataset.aePageIndex);
        if (!Number.isInteger(index) || !pages[index]) return;
        row.querySelectorAll('.ae-page-item.is-on').forEach((node) => node.classList.remove('is-on'));
        item.classList.add('is-on');
        const title = String(pages[index].title || '').trim();
        const useUrl = !title || titleCount[title] > 1;
        selected.params.match_by = useUrl ? 'url' : 'title';
        selected.params.keyword = useUrl ? String(pages[index].url || '').trim() : title;
        // 记住窗口显示名, 参数面板用名称标签代替 URL/标题代码
        selected.params.__pageName__ = title || ('窗口 ' + aeFriendlyPageLine(pages[index]));
        const bySelect = container.querySelector('select[data-ae-param="match_by"]');
        const keywordInput = container.querySelector('input[data-ae-param="keyword"]');
        if (bySelect) bySelect.value = selected.params.match_by;
        if (keywordInput) keywordInput.value = selected.params.keyword;
        // 选中即预览: 把该窗口置顶, 让用户亲眼确认是哪扇
        const hint = row.querySelector('#ae-page-list-hint');
        api.actionEditor?.webListPages({ port, keyword: selected.params.keyword }).then((preview) => {
          if (!hint) return;
          const raised = preview && preview.activated && preview.activated.raised;
          hint.textContent = raised
            ? '已置顶预览: ' + raised + ' · 已填入匹配方式与关键字'
            : '已切换窗口并填入匹配方式与关键字(未能置顶, 请确认该窗口未最小化)';
        }).catch(() => {});
      }));
    } catch (error) {
      toast('获取窗口列表失败: ' + error.message, 'error');
    } finally {
      button.disabled = false;
      button.textContent = '📋 获取已打开窗口';
    }
  });

  container.querySelector('[data-ae-run]')?.addEventListener('click', () => { void runAeFlow(); });
  container.querySelector('[data-ae-stop]')?.addEventListener('click', () => { api.actionEditor?.stop(); appendAeLog('已发送停止指令', 'warn'); });
  container.querySelectorAll('[data-ae-logtab]').forEach((button) => button.addEventListener('click', () => {
    editor.logTab = button.dataset.aeLogtab;
    aeRefreshRoute();
  }));
  container.querySelector('[data-ae-clear-history]')?.addEventListener('click', async () => {
    if (!window.confirm('清空全部执行历史?')) return;
    try {
      await api.actionEditor.clearHistory();
      editor.history = [];
      editor.historyExpanded = null;
      toast('执行历史已清空', 'success');
      aeRefreshRoute();
    } catch (error) { toast('清空失败: ' + error.message, 'error'); }
  });
  container.querySelectorAll('[data-ae-hist]').forEach((node) => node.addEventListener('click', () => {
    const id = Number(node.dataset.aeHist);
    editor.historyExpanded = editor.historyExpanded === id ? null : id;
    aeRefreshRoute();
  }));
  container.querySelector('[data-ae-clear]')?.addEventListener('click', () => {
    if (editor.running) return;
    editor.blocks = [];
    editor.selectedUid = null;
    editor.groups = [];
    editor.checkedIds = [];
    editor.paramSnapshot = {};
    editor.logs = [];
    editor.rerunFrom = null;
    aeRefreshRoute();
  });
  container.querySelector('[data-ae-new-flow]')?.addEventListener('click', async () => {
    const name = await aePrompt('新建流程名称（最多12个汉字）', '未命名流程');
    if (!name || !name.trim()) return;
    editor.blocks = [];
    editor.groups = [];
    editor.checkedIds = [];
    editor.selectedUid = null;
    editor.category = '';
    editor.platform = '';
    editor.shops = [];
    editor.flowName = name.trim().slice(0, 20);
    editor.savedName = '';
    editor.savedDraft = null;
    editor.paramSnapshot = {};
    editor.rerunFrom = null;
    editor.logs = [];
    aeRefreshRoute();
    toast(`已新建流程「${editor.flowName}」`, 'success');
  });
  // 保存前体检: 扫所有 {{var:名}} 引用, 找出流程里没有定义的变量名(定义处: 设置变量/循环遍历变量/任务变量)
  const aeCollectUndefinedVarRefs = () => {
    const defined = new Set(['货号', '数据行']);
    if (editor.blocks.some(b=>b.action==='listing_row')) {
      for (const key of ['商品编码','商品编号','商品标题','导购短标题']) defined.add(key);
    }
    editor.blocks.forEach((b) => {
      if (b.action === 'set_variable') {
        const n = String(b.params.name || '').trim();
        if (n) defined.add(n);
      } else if (b.action === 'loop_start') {
        defined.add(String(b.params.item_var || '').trim() || '当前项');
      } else if (b.action === 'data_get_field' && b.params.save_var) {
        const n = String(b.params.var_name || b.params.field || '').trim();
        if (n) defined.add(n);
      }
    });
    const problems = [];
    editor.blocks.forEach((b, idx) => {
      const text = JSON.stringify(b.params || {});
      const seen = new Set();
      const re = /\{\{var:([^}]+)\}\}/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const n = String(m[1] || '').trim();
        if (!n || defined.has(n) || seen.has(n)) continue;
        seen.add(n);
        problems.push({ step: idx + 1, action: b.label || b.action, name: n });
      }
    });
    return problems;
  };
  const aeConfirmUndefinedRefs = (problems) => new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'ae-modal-mask';
    const modal = document.createElement('div');
    modal.className = 'ae-modal';
    modal.style.maxWidth = '420px';
    const title = document.createElement('p');
    title.className = 'ae-modal-title';
    title.textContent = `发现 ${problems.length} 个未定义的变量引用, 保存后运行会因取不到值而失败:`;
    modal.appendChild(title);
    const listDiv = document.createElement('div');
    listDiv.style.cssText = 'max-height:220px;overflow-y:auto;';
    problems.forEach((p) => {
      const item = document.createElement('div');
      item.className = 'ae-modal-item';
      item.style.cursor = 'default';
      item.textContent = `第 ${p.step} 步「${p.action}」引用了不存在的变量「${p.name}」`;
      listDiv.appendChild(item);
    });
    modal.appendChild(listDiv);
    const btns = document.createElement('div');
    btns.className = 'ae-modal-btns';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'primary-button';
    cancelBtn.textContent = '先回去修改';
    cancelBtn.addEventListener('click', () => { mask.remove(); resolve(false); });
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'secondary-button';
    okBtn.textContent = '仍然保存';
    okBtn.addEventListener('click', () => { mask.remove(); resolve(true); });
    btns.appendChild(cancelBtn);
    btns.appendChild(okBtn);
    modal.appendChild(btns);
    mask.appendChild(modal);
    document.body.appendChild(mask);
    mask.addEventListener('mousedown', (ev) => { if (ev.target === mask) { mask.remove(); resolve(false); } });
  });
  container.querySelector('[data-ae-save]')?.addEventListener('click', async () => {
    const nameInput = container.querySelector('#ae-flow-name');
    const name = nameInput ? nameInput.value.trim() : '';
    if (!name) return toast('请先填写流程名称', 'error');
    if (workspaceBusy) return;
    const undefinedRefs = aeCollectUndefinedVarRefs();
    if (undefinedRefs.length && !(await aeConfirmUndefinedRefs(undefinedRefs))) return;
    try {
      workspaceBusy = true;
      const snapshot = flowSnapshot(editor, name);
      const flow = {
        blocks: editor.blocks.map(({action,label,params,groupId}) => ({action,label,params,groupId:groupId || null})),
        groups: editor.groups || [], category: editor.category, platform: editor.platform
      };
      if (editor.workspace) {
        await api.actionEditor.saveTemplate({...flow,shops:editor.shops,listingSheet:editor.listingSheet});
      } else {
        if (name !== editor.savedName && editor.flows.includes(name) && !(await aeConfirm(`覆盖已有流程「${name}」？`))) return;
        await api.actionEditor.saveFlow({name,flow:{...flow,shops:editor.shops}});
        editor.flowName = editor.savedName = name;
        editor.flows = await api.actionEditor.listFlows();
      }
      editor.savedDraft = snapshot;
      toast(`流程「${name}」已保存`, 'success');
      aeRefreshRoute();
    } catch (error) { toast('保存失败: ' + error.message, 'error'); } finally { workspaceBusy = false; }
  });
  container.querySelector('[data-ae-load]')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      const flows = await api.actionEditor.listFlows();
      if (!flows.length) return toast('暂无已保存的流程', 'info');
      const mask = document.createElement('div');
      mask.className = 'ae-modal-mask';
      const listDiv = document.createElement('div');
      listDiv.style.cssText = 'max-height:300px;overflow-y:auto;';
      flows.forEach((fname) => {
        const item = document.createElement('div');
        item.className = 'ae-modal-item';
        item.textContent = '📁 ' + fname;
        item.addEventListener('click', () => {
          mask.remove();
          void aeLoadFlowByName(fname);
        });
        listDiv.appendChild(item);
      });
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'secondary-button';
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', () => mask.remove());
      const btns = document.createElement('div');
      btns.className = 'ae-modal-btns';
      btns.appendChild(cancelBtn);
      const modal = document.createElement('div');
      modal.className = 'ae-modal';
      modal.style.maxWidth = '360px';
      const title = document.createElement('p');
      title.className = 'ae-modal-title';
      title.textContent = '选择要加载的流程';
      modal.appendChild(title);
      modal.appendChild(listDiv);
      modal.appendChild(btns);
      mask.appendChild(modal);
      document.body.appendChild(mask);
      mask.addEventListener('mousedown', (ev) => { if (ev.target === mask) mask.remove(); });
    } catch (err) { toast('加载列表失败: ' + err.message, 'error'); }
  });
  container.querySelector('[data-ae-delete-flow]')?.addEventListener('click', async () => {
    const nameInput = container.querySelector('#ae-flow-name');
    const name = nameInput ? nameInput.value.trim() : '';
    if (!name) return toast('请先填写要删除的流程名称', 'error');
    try {
      await api.actionEditor.deleteFlow(name);
      editor.flows = await api.actionEditor.listFlows();
      toast(`流程「${name}」已删除`, 'success');
      aeRefreshRoute();
    } catch (error) { toast('删除失败: ' + error.message, 'error'); }
  });
  container.querySelector('[data-ae-export]')?.addEventListener('click', async () => {
    const nameInput = container.querySelector('#ae-flow-name');
    const name = nameInput ? nameInput.value.trim() : '';
    if (!name) return toast('请先填写要导出的流程名称(需已保存)', 'error');
    try {
      const filePath = await api.actionEditor.exportFlow(name);
      toast(filePath ? `已导出到 ${filePath}` : '已取消导出', filePath ? 'success' : 'info');
    } catch (error) { toast('导出失败: ' + error.message, 'error'); }
  });
  container.querySelector('[data-ae-import]')?.addEventListener('click', async () => {
    try {
      const imported = await api.actionEditor.importFlow();
      if (!imported) return toast('已取消导入', 'info');
      editor.flows = await api.actionEditor.listFlows();
      editor.blocks = (imported.flow.blocks || []).map((block) => {
        const meta = aeMeta(block.action);
        if (!meta) return null;
        return {
          uid: `ae-${Date.now()}-${++aeUidSeed}`,
          action: block.action,
          label: meta.label || block.action,
          params: Object.assign(aeDefaultParams(meta), block.params || {}),
          groupId: block.groupId || null,
          status: 'idle',
          output: ''
        };
      }).filter(Boolean);
      editor.groups = Array.isArray(imported.flow.groups) ? imported.flow.groups : [];
      editor.flowName = editor.savedName = imported.name;
      editor.category = typeof imported.flow.category === 'string' ? imported.flow.category : '';
      editor.platform = typeof imported.flow.platform === 'string' ? imported.flow.platform : '';
      editor.shops = imported.flow.shops || [];
      editor.savedDraft = flowSnapshot(editor);
      editor.selectedUid = null;
      // 导入即基线: 参数视为已保存状态
      editor.paramSnapshot = {};
      editor.blocks.forEach((block) => { editor.paramSnapshot[block.uid] = JSON.stringify(block.params); });
      editor.rerunFrom = null;
      appendAeLog(`已导入流程「${imported.name}」, 共 ${editor.blocks.length} 个动作`, 'info');
      aeRefreshRoute();
    } catch (error) { toast('导入失败: ' + error.message, 'error'); }
  });
  container.querySelector('[data-ae-rerun]')?.addEventListener('click', () => { void runAeFlow(true); });

  // 影刀式坐标/元素捕获: 选中对应类型动作时自动启动捕获进程, 切走即停
  const selectedBlock = editor.blocks.find((block) => block.uid === editor.selectedUid);
  const wantsMouseTracking = Boolean(selectedBlock) && (selectedBlock.action === 'mouse_move' || selectedBlock.action === 'mouse_click' || selectedBlock.action === 'mouse_scroll' || selectedBlock.action === 'mouse_clicks' || selectedBlock.action === 'smart_move' || selectedBlock.action === 'smart_click') && !editor.running;
  const wantsWebCapture = Boolean(selectedBlock) && AE_WEB_ELE_ACTIONS.has(selectedBlock.action) && !editor.running;
  if (wantsMouseTracking && !editor.mouse.tracking) {
    api.actionEditor.mouseTrackStart()
      .then(() => {
        editor.mouse.tracking = true;
        const dot = container.querySelector('.ae-mouse-dot');
        if (dot) dot.classList.add('is-live');
      })
      .catch((error) => toast('鼠标坐标捕获启动失败: ' + error.message, 'error'));
  } else if (!wantsMouseTracking && editor.mouse.tracking) {
    stopAeMouseTracking();
  }
  if (editor.webCapture.active && (!wantsWebCapture || editor.webCapture.uid !== editor.selectedUid)) {
    stopAeWebCapture();
  }
  container.querySelector('[data-ae-webcap-toggle]')?.addEventListener('click', async () => {
    if (editor.running) return;
    if (editor.webCapture.active) {
      stopAeWebCapture();
      updateAeWebCapButton();
      return;
    }
    await startAeWebCapture();
  });
  // 智能鼠标: 全屏框选目标小图存为模板, 回填坐标/窗口基准
  container.querySelector('[data-ae-tmpl-pick]')?.addEventListener('click', async () => {
    if (editor.running) return;
    const target = editor.blocks.find((block) => block.uid === editor.selectedUid);
    if (!target || !api.actionEditor?.templatePick) return;
    const button = container.querySelector('[data-ae-tmpl-pick]');
    if (button) { button.disabled = true; button.textContent = '🖼 框选中...'; }
    try {
      const result = await api.actionEditor.templatePick();
      if (!result || !result.ok) {
        toast('框选取消: ' + ((result && result.error) || '未框选'), 'info');
        return;
      }
      target.params.template = String(result.path || '');
      target.params.x = String(result.x);
      target.params.y = String(result.y);
      Promise.resolve(api.actionEditor.storeGeometry ? api.actionEditor.storeGeometry() : null)
        .then((geo) => {
          if (!geo) return;
          target.params.__capwx = String(geo.x);
          target.params.__capwy = String(geo.y);
          target.params.__capww = String(geo.width);
          target.params.__capwh = String(geo.height);
          target.params.__capmax = geo.maximized ? '1' : '';
        })
        .catch(() => {});
      target.output = '';
      appendAeLog(`已框选目标图 (${result.x}, ${result.y}) ${result.w}x${result.h}`, 'ok');
      toast(`已框选目标图 ${result.w}×${result.h}${Number(result.w) <= 160 && Number(result.h) <= 48 ? '（单击默认小图，建议拖框选大区域）' : ''}`, 'success');
      render();
    } catch (error) {
      toast('框选目标图失败: ' + error.message, 'error');
    } finally {
      if (button) { button.disabled = false; button.textContent = '🖼 框选目标图'; }
    }
  });
  // Excel 区域框选: 置顶已打开的 Excel, 鼠标框选 + Ctrl+Alt 确认, 回填参数
  container.querySelectorAll('[data-ae-excel-pick]').forEach((button) => button.addEventListener('click', async () => {
    if (editor.running) return;
    const selectedBlock = editor.blocks.find((block) => block.uid === editor.selectedUid);
    if (!selectedBlock || !api.actionEditor?.excelPick) return;
    const kind = button.dataset.aeExcelPick;
    button.disabled = true;
    const original = button.textContent;
    button.textContent = '等待框选…';
    toast('请在 Excel 中框选区域, 按 Ctrl+Alt 确认 · ESC 取消', 'info');
    try {
      const result = await api.actionEditor.excelPick();
      if (!result || !result.ok) {
        toast((result && result.error) || '框选已取消', 'error');
        return;
      }
      if (kind === 'area') {
        selectedBlock.params.start_col = result.start_col;
        selectedBlock.params.end_col = result.end_col;
        selectedBlock.params.start_row = String(result.start_row);
        selectedBlock.params.end_row = String(result.end_row);
        render();
        toast(`已填入区域 ${result.address}`, 'ok');
      } else {
        if (!Array.isArray(result.values) || !result.values.length) {
          toast('选区没有读到值' + (result.note ? `(${result.note})` : ''), 'error');
          return;
        }
        selectedBlock.params.source = JSON.stringify(result.values);
        render();
        toast(`已填入 ${result.address} 共 ${result.values.length} 行`, 'ok');
      }
    } catch (error) {
      toast('框选失败: ' + (error.message || ''), 'error');
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }));
  bindAeCaptureConfirmEvents();

  // 列名选择弹窗: 搜索过滤 + 点选填入并关闭
  if (editor.columnPicker) {
    const closePicker = () => { if (!editor.columnPicker) return; editor.columnPicker = null; render(); };
    container.querySelector('.ae-colpick-modal')?.addEventListener('click', (event) => event.stopPropagation());
    container.querySelectorAll('[data-ae-colpick-close]').forEach((el) => el.addEventListener('click', closePicker));
    // 页签切换: 只换显示, 不重渲染, 保住搜索框里的字
    const applyColpickFilter = () => {
      const tab = container.querySelector('[data-ae-colpick-tab].is-on')?.dataset.aeColpickTab || 'product';
      const kw = (container.querySelector('[data-ae-colpick-search]')?.value || '').trim().toLowerCase();
      let visible = 0;
      container.querySelectorAll('.ae-colpick-item').forEach((item) => {
        const show = item.dataset.aeColpickTag === tab && (!kw || item.textContent.toLowerCase().includes(kw));
        item.style.display = show ? '' : 'none';
        if (show) visible += 1;
      });
      const empty = container.querySelector('.ae-colpick-empty');
      if (empty) {
        empty.style.display = visible ? 'none' : '';
        if (!visible) empty.textContent = kw
          ? '没有匹配的列, 换个关键字试试'
          : (tab === 'sku' ? '该商品数据表暂无 SKU 列, 请确认上传的 Excel 带「商家编码」子表' : '商品数据表暂无列, 请先在 上架AUTO-商品队列 上传 Excel 同步');
      }
    };
    container.querySelectorAll('[data-ae-colpick-tab]').forEach((btn) => btn.addEventListener('click', () => {
      container.querySelectorAll('[data-ae-colpick-tab]').forEach((b) => b.classList.toggle('is-on', b === btn));
      applyColpickFilter();
    }));
    const search = container.querySelector('[data-ae-colpick-search]');
    if (search) {
      search.focus();
      search.addEventListener('input', applyColpickFilter);
    }
    container.querySelectorAll('.ae-colpick-item').forEach((item) => item.addEventListener('click', () => {
      const name = item.dataset.aeColpickName;
      aeFillParam(editor.columnPicker?.param || 'field', name);
      const gfBlock = editor.blocks.find((b) => b.uid === editor.selectedUid);
      if (gfBlock && gfBlock.action === 'data_get_field' && gfBlock.params.save_var && !String(gfBlock.params.var_name || '').trim()) aeFillParam('var_name', name);
      closePicker();
      toast('已填入列名: ' + name, 'ok');
    }));
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      document.removeEventListener('keydown', onKey);
      closePicker();
    };
    document.addEventListener('keydown', onKey);
  }

  // 虚拟键盘弹窗: 修饰键开关 + 主键点选拼接填入
  if (editor.keyKeyboard) {
    const closeKb = () => { if (!editor.keyKeyboard) return; editor.keyKeyboard = null; render(); };
    container.querySelector('.ae-kb-modal')?.addEventListener('click', (event) => event.stopPropagation());
    container.querySelectorAll('[data-ae-kb-close]').forEach((el) => el.addEventListener('click', closeKb));
    const MOD_ORDER = ['ctrl', 'alt', 'shift', 'win'];
    container.querySelectorAll('[data-ae-kb-mod]').forEach((btn) => btn.addEventListener('click', () => {
      const mod = btn.dataset.aeKbMod;
      const mods = (editor.keyKeyboard?.mods || []).slice();
      const at = mods.indexOf(mod);
      if (at >= 0) mods.splice(at, 1); else mods.push(mod);
      mods.sort((a, b) => MOD_ORDER.indexOf(a) - MOD_ORDER.indexOf(b));
      if (editor.keyKeyboard) editor.keyKeyboard.mods = mods;
      render();
    }));
    container.querySelectorAll('[data-ae-kb-key]').forEach((btn) => btn.addEventListener('click', () => {
      const key = btn.dataset.aeKbKey;
      const mods = editor.keyKeyboard?.mods || [];
      const value = mods.length ? mods.join('+') + '+' + key : key;
      aeFillParam('keys', value);
      closeKb();
      toast('已填入按键组合: ' + value, 'ok');
    }));
    const onKbKey = (event) => {
      if (event.key !== 'Escape') return;
      document.removeEventListener('keydown', onKbKey);
      closeKb();
    };
    document.addEventListener('keydown', onKbKey);
  }
}

function handleAeEvent(data) {
  const editor = ensureAeState();
  const reloadHistory = () => {
    api.actionEditor?.getHistory()
      .then((history) => {
        editor.history = history || [];
        if (state.route === 'action-editor' && editor.logTab === 'history') render();
      })
      .catch(() => {});
  };
  if (data.type === 'listing_locked') {
    editor.listingLock = data.lock;
    appendAeLog(`已锁定抖音表第 ${data.lock.row} 行：${data.lock.code}`, 'ok');
  } else if (data.type === 'block_start') {
    const block = editor.blocks[data.index];
    if (block) block.status = 'running';
    appendAeLog(`▶ ${data.index + 1}. ${data.label || data.action}`, 'info');
    aeUpdateBlockDom(data.index);
  } else if (data.type === 'block_retry') {
    const block = editor.blocks[data.index];
    if (block) block.status = 'running';
    appendAeLog(`↻ ${data.index + 1}. ${(aeMeta(data.action) || {}).label || data.action} 第 ${data.attempt} 次失败, 正在重试: ${String(data.message || '').split('\n')[0].slice(0, 100)}`, 'warn');
    aeUpdateBlockDom(data.index);
  } else if (data.type === 'block_result') {
    const block = editor.blocks[data.index];
    if (block) { block.status = data.ok ? 'ok' : 'error'; block.output = data.output || ''; }
    appendAeLog(`${data.ok ? '✓' : '✗'} ${data.index + 1}. ${(aeMeta(data.action) || {}).label || data.action} (${data.elapsed_ms}ms)${data.output ? ': ' + String(data.output).split('\n')[0].slice(0, 120) : ''}`, data.ok ? 'ok' : 'error');
    aeUpdateBlockDom(data.index);
  } else if (data.type === 'done') {
    editor.running = false;
    editor.rerunFrom = data.ok ? null : (data.finished || 0);
    appendAeLog(`流程结束: ${data.ok ? '全部成功' : `第 ${(data.finished || 0) + 1} 步失败(可从失败处重跑)`}, 共 ${data.total} 步, 耗时 ${data.elapsed_ms}ms`, data.ok ? 'ok' : 'error');
    reloadHistory();
    aeRefreshRoute();
  } else if (data.type === 'error') {
    editor.running = false;
    editor.rerunFrom = null;
    appendAeLog('错误: ' + (data.message || '未知错误'), 'error');
    reloadHistory();
    aeRefreshRoute();
  } else if (data.type === 'mouse_move') {
    editor.mouse.x = data.x;
    editor.mouse.y = data.y;
    const xNode = document.getElementById('ae-mouse-x');
    const yNode = document.getElementById('ae-mouse-y');
    if (xNode) xNode.textContent = data.x;
    if (yNode) yNode.textContent = data.y;
  } else if (data.type === 'mouse_hotkey') {
    editor.mouse.x = data.x;
    editor.mouse.y = data.y;
    const target = editor.blocks.find((block) => block.uid === editor.selectedUid);
    if (!target || (target.action !== 'mouse_move' && target.action !== 'mouse_click' && target.action !== 'mouse_scroll' && target.action !== 'mouse_clicks' && target.action !== 'smart_move' && target.action !== 'smart_click')) return;
    target.params.x = String(data.x);
    target.params.y = String(data.y);
    // P1 窗口状态对齐: 同时记录捕捉瞬间店铺窗口的位置/大小/是否最大化,
    // 执行时先把窗口恢复成这个状态, 绝对坐标才可靠(影刀同款思路)
    Promise.resolve(api.actionEditor.storeGeometry ? api.actionEditor.storeGeometry() : null)
      .then((geo) => {
        if (!geo) return;
        target.params.__capwx = String(geo.x);
        target.params.__capwy = String(geo.y);
        target.params.__capww = String(geo.width);
        target.params.__capwh = String(geo.height);
        target.params.__capmax = geo.maximized ? '1' : '';
      })
      .catch(() => {});
    // 坐标已更新, 清掉上一次运行的旧输出(如"左键点击 (1848, 872)"), 避免画布显示过期坐标
    target.output = '';
    const staleOutput = container.querySelector(`.ae-block[data-ae-uid="${CSS.escape(target.uid)}"] small.ae-block-output`);
    if (staleOutput) staleOutput.remove();
    ['x', 'y'].forEach((name) => {
      const input = container.querySelector(`[data-ae-param="${name}"]`);
      if (input) {
        input.value = String(data[name]);
        input.classList.add('ae-flash');
        setTimeout(() => input.classList.remove('ae-flash'), 500);
      }
    });
    const cap = container.querySelector('.ae-mouse-cap');
    if (cap) {
      cap.classList.add('ae-flash');
      setTimeout(() => cap.classList.remove('ae-flash'), 500);
    }
    appendAeLog(`已捕获坐标 (${data.x}, ${data.y})`, 'ok');
  } else if (data.type === 'web_capture_ready') {
    if (!editor.webCapture.active) return;
    editor.webCapture.port = data.port;
    Object.assign(editor.webCapture.ctx, { matchBy: 'tab', keyword: data.id });
    aeCaptureStatus('ready', `捕捉中 · 端口 ${data.port} · ${data.title || '无标题'} ${data.url || ''}`);
  } else if (data.type === 'web_captured') {
    if (!editor.webCapture.active || editor.selectedUid !== editor.webCapture.uid) return;
    stopAeWebCapture('exited');
    openAeCaptureConfirm(data);
  } else if (data.type === 'web_capture_exit') {
    stopAeWebCapture('exited');
  } else if (data.type === 'web_capture_no_browser') {
    if (!editor.webCapture.active) return;
    const text = document.getElementById('ae-webcap-text');
    if (text) text.textContent = '未检测到浏览器, 正在自动启动…';
    api.actionEditor.webLaunch({ profile: editor.webCapture.launchProfile || '' })
      .catch((error) => {
        const node = document.getElementById('ae-webcap-text');
        if (node) node.textContent = '自动启动浏览器失败: ' + error.message;
      });
  } else if (data.type === 'web_capture_closed') {
    if (!editor.webCapture.active) return;
    editor.webCapture.active = false;
    aeCaptureStatus('idle', '捕捉进程已退出，请重新开始捕捉');
  } else if (data.type === 'web_capture_error') {
    if (!editor.webCapture.active) return;
    stopAeWebCapture();
    aeCaptureStatus('idle', data.message);
  } else if (data.type === 'web_capture_no_tab') {
    if (!editor.webCapture.active) return;
    stopAeWebCapture();
    aeChooseCapturePage(data);
  } else if (data.type === 'log') {
    appendAeLog(String(data.text || ''), data.kind || 'info');
  }
}

function aeUpdateBlockDom(index) {
  if (state.route !== 'action-editor') return;
  const block = ensureAeState().blocks[index];
  const node = container.querySelector(`[data-ae-index="${index}"]`);
  if (!block || !node) return;
  node.classList.remove('is-running', 'is-ok', 'is-error');
  if (block.status !== 'idle') node.classList.add(`is-${block.status}`);
  const oldOutput = node.querySelector('.ae-block-output');
  if (oldOutput) oldOutput.remove();
  if (block.output) {
    const small = document.createElement('small');
    small.className = 'ae-block-output';
    small.title = block.output;
    small.textContent = block.output.slice(0, 60);
    node.appendChild(small);
  }
}

async function runAeFlow(fromFailure = false) {
  const editor = ensureAeState();
  if (editor.running) return;
  if (!editor.blocks.length) return toast('画布为空, 请先拖入动作', 'error');
  if (!api.actionEditor) return toast('当前运行环境不支持动作编辑', 'error');
  const problem = aeValidateFlow(editor.blocks);
  if (problem) return toast(problem, 'error');
  const testArtno = (document.getElementById('ae-test-artno')?.value || '').trim();
  const needsSheet = editor.blocks.some(b => b.action === 'listing_row');
  if (needsSheet && (!editor.listingSheet || editor.workspace !== '抖音')) {
    return toast('请先在抖音模板中选择上架表格', 'error');
  }
  const needsShops = editor.blocks.some(b => ['web_jst_shops', 'web_jst_brands','jst_freight'].includes(b.action));
  if (needsShops && (editor.workspace !== '抖音' || !editor.shops.length || editor.shops.length > 20)) {
    return toast('请在抖音模板的「要上架的店铺」中勾选 1 至 20 家店铺', 'error');
  }
  editor.logs = [];
  const logNode = document.getElementById('ae-log-lines');
  if (logNode) logNode.innerHTML = '';
  const startIndex = fromFailure ? (editor.rerunFrom || 0) : 0;
  if (!fromFailure) { editor.rerunFrom = null; editor.listingLock = null; }
  editor.blocks.forEach((block, index) => {
    block.status = index < startIndex ? 'skipped' : 'idle';
    block.output = '';
  });
  editor.running = true;
  aeRefreshRoute();
  appendAeLog(startIndex ? `从第 ${startIndex + 1} 步开始续跑, 共 ${editor.blocks.length} 个动作` : `开始执行, 共 ${editor.blocks.length} 个动作`, 'info');
  try {
    const flowName = (document.getElementById('ae-flow-name')?.value || '').trim();
    if (flowName) editor.flowName = flowName;
    try { window.localStorage.setItem('aeTestArtno', testArtno); } catch { /* 忽略持久化失败 */ }
    const flow = {
      name: flowName,
      start: startIndex,
      ...(needsShops ? { platform: editor.workspace, shops: editor.shops } : {}),
      ...(needsSheet ? { listingSheet: editor.listingSheet, listingLock: editor.listingLock, platform: editor.workspace } : {}),
      blocks: editor.blocks.map(({ action, label, params }) => ({ action, label, params })),
      variables: testArtno ? { '货号': testArtno, '数据行': '试运行' } : {},
    };
    if (testArtno) appendAeLog(`试运行货号: ${testArtno} (模拟任务中心传入)`, 'info');
    const result = await api.actionEditor.run(flow);
    if (result && !result.ok) {
      appendAeLog(result.code === null || result.code === undefined
        ? '流程已被停止(未正常结束)'
        : `流程未全部成功(退出码 ${result.code})`, 'error');
    }
  } catch (error) {
    editor.rerunFrom = null;
    appendAeLog('运行失败: ' + error.message, 'error');
  } finally {
    // 无论正常结束/失败/中途停止都要解锁: 中途 kill 时 worker 来不及发 done 事件,
    // 只靠事件会把编辑器永久锁定(保存/加载/新建/执行全禁用)
    editor.running = false;
    aeRefreshRoute();
  }
}

function aeValidateFlow(blocks) {
  const stack = [];
  for (let index = 0; index < blocks.length; index++) {
    const action = blocks[index].action;
    const label = (aeMeta(action) || {}).label || action;
    if (action === 'loop_start') stack.push(['loop', label, index]);
    else if (action === 'if_start') stack.push(['if', label, index]);
    else if (action === 'if_else') {
      if (!stack.length || stack[stack.length - 1][0] !== 'if') return `第 ${index + 1} 块「${label}」前面缺少「条件开始」`;
    } else if (action === 'loop_end' || action === 'if_end') {
      const want = action === 'loop_end' ? 'loop' : 'if';
      const wantLabel = action === 'loop_end' ? '循环开始' : '条件开始';
      if (!stack.length) return `第 ${index + 1} 块「${label}」缺少配对的「${wantLabel}」`;
      const [kind, openLabel, openIndex] = stack.pop();
      if (kind !== want) return `第 ${openIndex + 1} 块「${openLabel}」与第 ${index + 1} 块「${label}」不配对, 请检查嵌套顺序`;
    }
  }
  if (stack.length) {
    const [kind, label] = stack[stack.length - 1];
    return `「${label}」未闭合, 请添加「${kind === 'loop' ? '循环结束' : '条件结束'}」`;
  }
  for (let index = 0; index < blocks.length; index++) {
    if (blocks[index].action !== 'loop_start') continue;
    const times = String((blocks[index].params || {}).times || '').trim();
    if (!times) return `第 ${index + 1} 块「循环开始」请填写循环次数`;
    if (!Number.isNaN(Number(times)) && Number(times) <= 0) return `第 ${index + 1} 块「循环开始」循环次数必须大于 0`;
  }
  return null;
}

// ===================== 独立版启动 =====================
document.querySelector('#app-refresh-button')?.addEventListener('click', async event => {
  const editor = ensureAeState();
  if (workspaceBusy || editor.running || editor.mouse.tracking || editor.webCapture.active || editor.captureConfirm) {
    return toast('请先结束当前操作再刷新流程', 'error');
  }
  const button = event.currentTarget;
  const {workspace, category, savedName} = editor;
  const before = flowSnapshot(editor);
  workspaceBusy = true;
  button.disabled = container.inert = true;
  try {
    let message = '已刷新列表和历史记录，未保存的画布已保留';
    if (workspace || savedName) {
      const flow = workspace
        ? await api.actionEditor.loadTemplate({platform:workspace, category, requireSaved:true})
        : await api.actionEditor.loadFlow(savedName);
      if (!Array.isArray(flow?.blocks) || flow.blocks.some(b => !aeMeta(b?.action)) ||
          (flow.groups != null && (!Array.isArray(flow.groups) || flow.groups.some(g => !g?.id))) ||
          (workspace && typeof flow.listingSheet !== 'string')) {
        throw Error('流程格式异常或含未识别的动作，已保留当前画布');
      }
      // 先在临时对象中完整解析；读取失败、取消或并发编辑都不覆盖现有草稿。
      const next = {workspace, aeShowCode:{}};
      populateFlow(next, flow, workspace ? flow.name : savedName);
      if (before !== next.savedDraft && before !== editor.savedDraft &&
          !(await aeConfirm(`「${savedName}」有未保存的修改。确定放弃这些修改，重新加载已保存的流程、店铺和表格设置吗？`))) return;
      if (editor.running || before !== flowSnapshot(editor)) throw Error('画布已发生变化，请重新刷新');
      if (before !== next.savedDraft) {
        const index = editor.blocks.findIndex(b => b.uid === editor.selectedUid);
        if (index >= 0 && next.blocks[index]?.action === editor.blocks[index].action) {
          next.selectedUid = next.blocks[index].uid;
        }
        Object.assign(editor, next);
        workspaceDrafts.delete(workspace ? `${workspace}:${category}` : '');
      } else {
        editor.savedDraft = next.savedDraft;
      }
      message = `已刷新「${editor.flowName}」，共 ${editor.blocks.length} 步`;
    }
    editor.flowsLoaded = false;
    editor.historyLoaded = false;
    render();
    toast(message);
  } catch (error) {
    toast('刷新失败：' + error.message, 'error');
  } finally {
    workspaceBusy = false;
    button.disabled = container.inert = false;
  }
});

render();
