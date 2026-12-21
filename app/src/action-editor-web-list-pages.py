# -*- coding: utf-8 -*-
# 已打开窗口列表探针(一次性): 列出调试端口下所有页面/窗口的标题与URL
# 用法: python action-editor-web-list-pages.py <port> [关键字]
#   带关键字时: 先列出全部页面, 再把标题/网址包含该关键字的窗口置顶(预览), 返回 activated 信息
import json
import sys

try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def main():
    port = sys.argv[1] if len(sys.argv) > 1 else ""
    keyword = sys.argv[2] if len(sys.argv) > 2 else ""
    if not port:
        print(json.dumps({"ok": False, "error": "参数不足"}, ensure_ascii=False), flush=True)
        return
    def raise_window(title_keyword):
        """把标题包含关键字的可见顶层窗口抬到屏幕最前(绕过 Windows 前台锁)"""
        try:
            import win32gui
            import win32api
            matched = []
            def _cb(hwnd, _):
                if not win32gui.IsWindowVisible(hwnd):
                    return
                text = (win32gui.GetWindowText(hwnd) or "").strip()
                if text and title_keyword in text:
                    matched.append((hwnd, text))
            win32gui.EnumWindows(_cb, None)
            if not matched:
                return None
            hwnd, text = matched[0]
            if win32gui.IsIconic(hwnd):
                win32gui.ShowWindow(hwnd, 9)  # SW_RESTORE: 最小化到任务栏的窗口先恢复
            win32gui.BringWindowToTop(hwnd)
            try:
                win32gui.SetForegroundWindow(hwnd)
            except Exception:
                # 前台锁限制: 借助 Alt 键绕过
                win32api.keybd_event(0x12, 0, 0, 0)
                try:
                    win32gui.SetForegroundWindow(hwnd)
                finally:
                    win32api.keybd_event(0x12, 0, 2, 0)
            return text
        except Exception:
            return None
    try:
        from DrissionPage import ChromiumOptions, ChromiumPage
        page = ChromiumPage(ChromiumOptions().set_address("127.0.0.1:%s" % port).existing_only())
        pages = []
        tabs = page.browser.get_tabs()
        for tab in tabs:
            try:
                pages.append({"title": (tab.title or "").strip(), "url": (tab.url or "").strip()})
            except Exception:
                continue
        activated = None
        if keyword:
            for tab in tabs:
                try:
                    title = (tab.title or "").strip()
                    url = (tab.url or "").strip()
                except Exception:
                    continue
                if keyword in title or keyword in url:
                    try:
                        page.browser.activate_tab(tab)
                        activated = {"title": title, "url": url}
                    except Exception as exc:
                        activated = {"title": title, "url": url, "error": str(exc)[:120]}
                    if activated and not activated.get("error"):
                        raised = raise_window(activated["title"] or activated["url"])
                        if raised:
                            activated["raised"] = raised
                    break
        print(json.dumps({"ok": True, "pages": pages, "activated": activated}, ensure_ascii=False), flush=True)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)[:200]}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
