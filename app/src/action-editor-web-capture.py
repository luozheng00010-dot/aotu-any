# -*- coding: utf-8 -*-
# 网页元素捕获进程: 连接 RPA 浏览器, 注入悬浮提示窗与捕获监听。
# 页面内 Ctrl+左键: 捕获元素; Ctrl+Shift+左键: 捕获悬停元素;
# Alt+C: 隐藏/显示浮窗; ESC: 退出捕获。
# 启动参数: python web-capture.py <port|''> <profile标记> [匹配方式 title|url] [窗口关键字]
# 输出协议: 每行一个 JSON 对象:
#   {"type":"web_capture_ready","port":int}
#   {"type":"web_capture_no_tab","keyword":"..."}   指定了关键字但还没找到匹配窗口
#   {"type":"web_captured","selector":"css selector"}
#   {"type":"web_capture_exit"}
import json
import os
import re
import sys
import time

try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

INJECT_JS = r"""
(function () {
  if (window.__aeCaptureInstalled) return;  // 已安装则保留会话状态, 避免轮询竞争
  window.__aeCaptureInstalled = true;
  window.__ae_captured = '';      // 仅在首次安装时初始化, 防止旧页面残留标志
  window.__ae_capture_exit = false;
  // 捕获用途(web_input 时自动落到真正的 input/textarea), 由注入端替换
  var AE_CAPTURE_PURPOSE = '__AE_CAPTURE_PURPOSE__';

  var overlay = document.createElement('div');
  overlay.setAttribute('style', 'position:fixed;z-index:2147483647;left:0;top:0;display:none;' +
    'background:#1f2733f2;color:#e8edf5;padding:10px 12px;border-radius:8px;' +
    'font:12px/1.9 "Microsoft YaHei",sans-serif;box-shadow:0 4px 16px #0006;user-select:none;pointer-events:none;');
  function kbd(t) {
    return '<span style="display:inline-block;background:#39424f;border:1px solid #55606e;border-bottom-width:2px;' +
      'border-radius:4px;padding:0 6px;margin:0 2px;font:11px/1.7 Consolas,monospace;color:#dbe6f5;">' + t + '</span>';
  }
  overlay.innerHTML =
    '<div style="font-weight:bold;font-size:13px;margin-bottom:5px;color:#fff;">捕获元素</div>' +
    '<div>捕获元素 ' + kbd('Ctrl') + '+' + kbd('单击') + '</div>' +
    '<div>捕获悬停元素 ' + kbd('Ctrl') + kbd('Shift') + '+' + kbd('单击') + '</div>' +
    '<div>隐藏本浮窗 ' + kbd('Alt') + '+' + kbd('C') + '</div>' +
    '<div>退出捕获 ' + kbd('ESC') + '</div>';
  (document.documentElement || document.body).appendChild(overlay);

  var visible = true;
  document.addEventListener('mousemove', function (e) {
    if (!visible) return;
    overlay.style.display = '';
    overlay.style.left = (e.clientX + 18) + 'px';
    overlay.style.top = (e.clientY + 18) + 'px';
  }, true);

  document.addEventListener('mousedown', function (e) {
    if (e.button !== 0 || !e.ctrlKey) return;
    e.preventDefault();
    e.stopPropagation();
    var el;
    if (e.shiftKey) {
      el = document.elementFromPoint(e.clientX, e.clientY);
    } else {
      el = e.target;
    }
    if (AE_CAPTURE_PURPOSE === 'web_click' && el && el.closest) {
      el = el.closest('button,[role="button"]') || el;
    }
    // 填写类动作: 点到输入框外壳/包装元素时, 自动落到内部真正的 input/textarea
    if (AE_CAPTURE_PURPOSE === 'web_input' && el && el.nodeType === 1 &&
        !/^(input|textarea)$/i.test(el.tagName)) {
      var innerInput = el.querySelector ? el.querySelector('input:not([type=hidden]), textarea') : null;
      if (innerInput) {
        el = innerInput;
      } else if (el.closest) {
        var nearInput = el.closest('input, textarea');
        if (nearInput) el = nearInput;
      }
    }
    // 上传类动作: 点到上传区域外壳时, 自动落到内部/附近的 input[type=file]
    if (AE_CAPTURE_PURPOSE === 'web_upload' && el && el.nodeType === 1 &&
        !(/^input$/i.test(el.tagName) && el.type === 'file')) {
      var host = el;
      for (var up = 0; up < 4 && host; up += 1) {
        var fileInput = host.querySelector ? host.querySelector('input[type=file]') : null;
        if (fileInput) { el = fileInput; break; }
        host = host.parentElement;
      }
    }
    if (el) window.__ae_captured = JSON.stringify({selector: aeSelector(el), meta: aeMeta(el), chain: aeChain(el)});
    highlight.style.display = 'none';
  }, true);

  document.addEventListener('click', function (e) {
    if (e.ctrlKey) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  // 影刀式悬停高亮: 按住 Ctrl 悬停时罩红框
  var highlight = document.createElement('div');
  highlight.setAttribute('style', 'position:fixed;z-index:2147483646;display:none;pointer-events:none;' +
    'border:2px solid #f5222d;background:#f5222d14;border-radius:2px;');
  (document.documentElement || document.body).appendChild(highlight);
  document.addEventListener('mouseover', function (e) {
    if (!e.ctrlKey || !e.target || !e.target.getBoundingClientRect) return;
    var r = e.target.getBoundingClientRect();
    highlight.style.display = '';
    highlight.style.left = r.left + 'px';
    highlight.style.top = r.top + 'px';
    highlight.style.width = r.width + 'px';
    highlight.style.height = r.height + 'px';
  }, true);
  document.addEventListener('keyup', function (e) {
    if (e.key === 'Control') highlight.style.display = 'none';
  }, true);

  // 心跳看门狗: 捕获进程每 0.15s 刷新 __aeCapturePing, 失联 3s 自动摘除浮窗,
  // 这样删除动作块/停止捕捉/进程被杀后, 目标页面不会残留浮窗
  var aeWatchdog = setInterval(function () {
    var ping = window.__aeCapturePing;
    if (!ping || Date.now() - ping > 3000) {
      clearInterval(aeWatchdog);
      try { overlay.remove(); } catch (err) {}
      try { highlight.remove(); } catch (err) {}
      try { delete window.__aeCaptureInstalled; } catch (err) { window.__aeCaptureInstalled = false; }
    }
  }, 1000);

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      window.__ae_capture_exit = true;
      e.preventDefault(); e.stopPropagation();
    } else if (e.altKey && (e.key === 'c' || e.key === 'C')) {
      visible = !visible;
      if (!visible) overlay.style.display = 'none';
      e.preventDefault(); e.stopPropagation();
    }
  }, true);

  function aeSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el === document.body || el === document.documentElement) return el.tagName.toLowerCase();
    if (el.id) return '#' + CSS.escape(el.id);
    var parts = [];
    var node = el;
    for (var depth = 0; node && node.nodeType === 1 && depth < 6; depth++) {
      var part = node.tagName.toLowerCase();
      var stableCls = aeStableClasses(node);
      if (stableCls.length) {
        part += '.' + stableCls.slice(0, 2).map(function (c) { return CSS.escape(c); }).join('.');
      }
      var parent = node.parentElement;
      if (parent) {
        var same = Array.prototype.filter.call(parent.children, function (c) { return c.tagName === node.tagName; });
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      var sel = parts.join(' > ');
      try { if (document.querySelectorAll(sel).length === 1) return sel; } catch (err) {}
      if (node === document.body) break;
      node = parent;
    }
    return parts.join(' > ');
  }

  // 状态类: 只有被点击/悬停/选中时才出现, 写进选择器会导致自动化执行时永远匹配不上
  var AE_STATE_CLASS = /(focused|focus|active|hover|selected|checked|disabled|enabled|open|shown?|hidden|current|visited)$/i;
  function aeStableClasses(el) {
    if (!el || !el.classList) return [];
    return Array.prototype.filter.call(el.classList, function (c) {
      return c && !AE_STATE_CLASS.test(c);
    });
  }

  function aeMeta(el) {
    if (!el || el.nodeType !== 1) return {};
    var text = '';
    try { text = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60); } catch (err) {}
    var rect = el.getBoundingClientRect();
    return {
      tag: el.tagName ? el.tagName.toLowerCase() : '',
      id: el.id || '',
      cls: (typeof el.className === 'string' ? el.className : '').trim().slice(0, 80),
      text: text,
      url: location.href,
      size: Math.round(rect.width) + 'x' + Math.round(rect.height)
    };
  }

  var AE_ATTR_CANDIDATES = ['id', 'class', 'name', 'href', 'src', 'placeholder', 'type', 'value', 'title', 'alt', 'role'];

  function aeAttrs(el, index, indexOfType) {
    var rows = [];
    var text = '';
    try { text = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40); } catch (err) {}
    if (text) rows.push({ name: 'innerText', kind: 'text', value: text });
    AE_ATTR_CANDIDATES.forEach(function (name) {
      var v = el.getAttribute(name);
      // class 只保留稳定类, 剔除 focused/active/hover 等状态类(留着会导致执行时匹配不上)
      if (name === 'class') {
        var stable = aeStableClasses(el);
        if (!stable.length) return;
        v = stable.join(' ');
      }
      if (v == null && name === 'value' && 'value' in el) v = el.value;
      if (v == null || String(v).trim() === '') return;
      rows.push({ name: name, kind: 'attr', value: String(v).trim().slice(0, 160) });
    });
    rows.push({ name: 'index-of-type', kind: 'pos', value: String(indexOfType) });
    rows.push({ name: 'index', kind: 'pos', value: String(index) });
    return rows;
  }

  // 祖先链: 从 body 下一级到目标元素, 每级带定位属性候选(供元素编辑器左侧结构链+右侧属性表)
  function aeChain(el) {
    var levels = [];
    var node = el;
    for (var depth = 0; node && node.nodeType === 1 && node !== document.body &&
         node !== document.documentElement && depth < 8; depth++) {
      var parent = node.parentElement;
      var index = parent ? Array.prototype.indexOf.call(parent.children, node) : 0;
      var same = parent ? Array.prototype.filter.call(parent.children, function (c) { return c.tagName === node.tagName; }) : [node];
      var iot = same.length ? Math.max(0, same.indexOf(node)) : 0;
      levels.unshift({
        tag: node.tagName.toLowerCase(),
        id: node.id || '',
        cls: (typeof node.className === 'string' ? node.className : '').trim().slice(0, 160),
        index: index,
        indexOfType: iot,
        attrs: aeAttrs(node, index, iot)
      });
      node = parent;
    }
    return levels;
  }
})();
"""


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def resolve_target_tab(page, match_by, keyword):
    """匹配当前动作对应的标签页，多个候选交给用户选择。"""
    if not keyword:
        return page, []
    pages, matches = [], []
    for tab in page.browser.get_tabs():
        try:
            title = (tab.title or "").strip()
            url = (tab.url or "").strip()
        except Exception:
            continue
        if url.startswith(('data:', 'devtools:', 'chrome-extension:')):
            continue
        pages.append({'id': tab.tab_id, 'title': title, 'url': url.split('?')[0].split('#')[0]})
        if match_by == 'tab':
            if tab.tab_id == keyword:
                return tab, []
            continue
        hay = url if match_by == "url" else title
        if keyword in hay or (not hay and (keyword in title or keyword in url)):
            matches.append(tab)
    return (matches[0] if len(matches) == 1 else None), pages


def find_debug_port(profile_marker):
    """从 Chrome 进程命令行按 user-data-dir 匹配解析调试端口。"""
    if not profile_marker:
        profile_marker = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..', '数据', 'runtime', 'rpa-browser'))
    try:
        import win32com.client

        wmi = win32com.client.GetObject("winmgmts:")
        query = "Select CommandLine from Win32_Process where Name='chrome.exe' or Name='msedge.exe'"
        for proc in wmi.ExecQuery(query):
            cmd = proc.CommandLine or ""
            if "--remote-debugging-port=" not in cmd:
                continue
            if profile_marker.lower() not in cmd.lower():
                continue
            match = re.search(r"--remote-debugging-port=(\d+)", cmd)
            if match:
                return int(match.group(1))
    except Exception:
        return None
    return None


def main():
    port = 0
    try:
        port = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1] else 0
    except ValueError:
        port = 0
    fixed_port = port
    profile = sys.argv[2] if len(sys.argv) > 2 else ""
    match_by = sys.argv[3] if len(sys.argv) > 3 else ""
    keyword = sys.argv[4] if len(sys.argv) > 4 else ""
    purpose = sys.argv[5] if len(sys.argv) > 5 else ""
    # 注入前替换用途标记(填写类动作点到外壳时自动落到内部 input)
    inject_js = INJECT_JS.replace("__AE_CAPTURE_PURPOSE__", purpose.replace("\\", "\\\\").replace("'", "\\'"))

    search_since = time.time()
    notified_no_browser = False
    while True:
        if not port:
            port = find_debug_port(profile)
            if not port:
                if not notified_no_browser and time.time() - search_since > 4:
                    notified_no_browser = True
                    emit({"type": "web_capture_no_browser"})
                time.sleep(2)
                continue
            search_since = time.time()
            notified_no_browser = False
        try:
            from DrissionPage import ChromiumPage, ChromiumOptions

            options = ChromiumOptions().set_address("127.0.0.1:%d" % port).existing_only()
            page = ChromiumPage(options)
        except Exception:
            if fixed_port:
                emit({'type': 'web_capture_error', 'message': '无法连接端口 %s，请检查「附加已打开网页」及目标浏览器' % port})
                return
            time.sleep(2)
            port = 0
            continue
        activated_tab_id = None
        last_page = None
        try:
            while True:
                work, pages = resolve_target_tab(page, match_by, keyword)
                if work is None:
                    emit({'type': 'web_capture_no_tab', 'port': port, 'pages': pages})
                    return
                tab_id = work.tab_id
                if tab_id is not None and tab_id != activated_tab_id:
                    activated_tab_id = tab_id
                    try:
                        page.browser.activate_tab(work)
                    except Exception:
                        pass
                    try:
                        work.run_js("try { window.__ae_capture_exit = false; window.__ae_captured = ''; } catch (e) {}")
                    except Exception:
                        pass
                # 幂等注入: 页面跳转后 __aeCaptureInstalled 消失, 自动补装
                work.run_js(inject_js)
                if not work.run_js("window.__aeCapturePing = Date.now(); return !!window.__aeCaptureInstalled;"):
                    raise RuntimeError('页面尚未准备好')
                current = (tab_id, work.title, (work.url or '').split('?')[0].split('#')[0])
                if current != last_page:
                    emit({'type': 'web_capture_ready', 'port': port, 'id': tab_id, 'title': current[1], 'url': current[2]})
                    last_page = current
                    match_by, keyword = 'tab', tab_id
                time.sleep(0.15)
                captured = work.run_js("return window.__ae_captured || ''")
                if captured:
                    work.run_js("window.__ae_captured = ''")
                    try:
                        payload = json.loads(str(captured))
                        emit({"type": "web_captured", "selector": payload.get("selector", ""), "meta": payload.get("meta", {}), "chain": payload.get("chain", [])})
                    except Exception:
                        emit({"type": "web_captured", "selector": str(captured)})
                if work.run_js("return window.__ae_capture_exit || false"):
                    emit({"type": "web_capture_exit"})
                    return
        except Exception:
            emit({'type': 'web_capture_error', 'message': '端口 %s 的页面连接中断，请等页面加载完成后重新捕捉' % port})
            return


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
