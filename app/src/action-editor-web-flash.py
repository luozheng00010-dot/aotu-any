# -*- coding: utf-8 -*-
# 元素高亮探针(一次性): 在 RPA 浏览器中红框闪烁匹配到的第一个元素
# 用法: python action-editor-web-flash.py <port> <by:css|xpath> <selector> [匹配方式 title|url] [窗口关键字]
import json
import sys
import time

try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def main():
    port = sys.argv[1] if len(sys.argv) > 1 else ""
    by = (sys.argv[2] if len(sys.argv) > 2 else "css").lower()
    selector = sys.argv[3] if len(sys.argv) > 3 else ""
    match_by = sys.argv[4] if len(sys.argv) > 4 else ""
    keyword = sys.argv[5] if len(sys.argv) > 5 else ""
    if not port or not selector:
        print(json.dumps({"ok": False, "error": "参数不足"}, ensure_ascii=False), flush=True)
        return
    try:
        from DrissionPage import ChromiumOptions, ChromiumPage
        page = ChromiumPage(ChromiumOptions().set_address("127.0.0.1:%s" % port).existing_only())
        target = _target_page(page, match_by, keyword)
        prefix = 'xpath:' if by == 'xpath' else 'css:'
        elements = target.eles(selector if selector.startswith(prefix) else prefix + selector, timeout=0)
        if not elements:
            print(json.dumps({"ok": True, "count": 0}, ensure_ascii=False), flush=True)
            return
        elements[0].run_js(
            "var el = this;"
            "var r = el.getBoundingClientRect();"
            "var box = document.createElement('div');"
            "box.setAttribute('style', 'position:fixed;z-index:2147483646;pointer-events:none;'"
            " + 'border:3px solid #f5222d;background:#f5222d22;border-radius:2px;'"
            " + 'left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;');"
            "(document.documentElement || document.body).appendChild(box);"
            "setTimeout(function () { box.remove(); }, 1600);"
        )
        time.sleep(0.3)
        print(json.dumps({"ok": True, "count": len(elements)}, ensure_ascii=False), flush=True)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)[:200]}, ensure_ascii=False), flush=True)


def _target_page(page, match_by, keyword):
    """手动选页后只高亮本次捕捉的标签页。"""
    if not keyword:
        return page
    if match_by == 'tab':
        for tab in page.browser.get_tabs():
            if tab.tab_id == keyword:
                return tab
        raise RuntimeError('捕捉页面已关闭，请重新捕捉')
    try:
        for tab in page.browser.get_tabs():
            try:
                title = (tab.title or "").strip()
                url = (tab.url or "").strip()
            except Exception:
                continue
            hay = url if match_by == "url" else title
            if hay and keyword in hay:
                return tab
            if not hay and (keyword in title or keyword in url):
                return tab
    except Exception:
        pass
    return page


if __name__ == "__main__":
    main()
