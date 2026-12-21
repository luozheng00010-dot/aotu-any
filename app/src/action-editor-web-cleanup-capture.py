# -*- coding: utf-8 -*-
# 捕获浮窗清理探针(一次性): 立即停止捕捉时主动摘除目标页面里的浮窗/高亮 DOM
# 用法: python action-editor-web-cleanup-capture.py <port>
import json
import sys

try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

CLEAN_JS = r"""(function(){
  var removed = 0;
  document.querySelectorAll('div[style*="2147483647"],div[style*="2147483646"]').forEach(function(d){ d.remove(); removed++; });
  try { delete window.__aeCaptureInstalled; } catch(e) { window.__aeCaptureInstalled = false; }
  window.__ae_capture_exit = false;
  window.__ae_captured = '';
  return removed;
})()"""


def main():
    port = sys.argv[1] if len(sys.argv) > 1 else ""
    if not port:
        print(json.dumps({"ok": False, "error": "参数不足"}, ensure_ascii=False), flush=True)
        return
    try:
        from DrissionPage import ChromiumOptions, ChromiumPage
        page = ChromiumPage(ChromiumOptions().set_address("127.0.0.1:%s" % port).existing_only())
        cleaned = 0
        for tab in page.browser.get_tabs():
            try:
                n = tab.run_js(CLEAN_JS)
                if isinstance(n, int):
                    cleaned += n
            except Exception:
                continue
        print(json.dumps({"ok": True, "cleaned": cleaned}, ensure_ascii=False), flush=True)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)[:200]}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
