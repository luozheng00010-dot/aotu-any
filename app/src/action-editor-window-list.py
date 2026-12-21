# -*- coding: utf-8 -*-
# 桌面可见窗口列表探针(一次性): 列出桌面上所有带标题的可见顶层窗口
# 用法: python action-editor-window-list.py [关键字]
#   无关键字: 只列出, 输出 {"ok": true, "windows": [{"title": ..., "exe": ...}]}
#   带关键字: 列出并把标题包含关键字的窗口置顶, 输出多一个 raised 字段
import json
import os
import sys

try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

import win32api
import win32gui
import win32process


def window_exe(pid):
    try:
        handle = win32api.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        try:
            path = win32process.GetModuleFileNameEx(handle, 0)
        finally:
            win32api.CloseHandle(handle)
        return os.path.basename(path)
    except Exception:
        return ""


def list_windows(own_pid):
    result = []
    def _cb(hwnd, _):
        if not win32gui.IsWindowVisible(hwnd):
            return
        title = (win32gui.GetWindowText(hwnd) or "").strip()
        if not title:
            return
        _, pid = win32process.GetWindowThreadProcessId(hwnd)
        if pid == own_pid:
            return
        result.append({"title": title, "exe": window_exe(pid), "hwnd": hwnd, "pid": pid})
    win32gui.EnumWindows(_cb, None)
    return result


def raise_window(keyword, windows):
    matched = [w for w in windows if keyword in w["title"]]
    if not matched:
        return None
    hwnd = matched[0]["hwnd"]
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
    return matched[0]["title"]


def main():
    keyword = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        own_pid = os.getpid()
        windows = list_windows(own_pid)
        public = [{"title": w["title"], "exe": w["exe"]} for w in windows]
        raised = raise_window(keyword, windows) if keyword else None
        print(json.dumps({"ok": True, "windows": public, "raised": raised}, ensure_ascii=False), flush=True)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)[:200]}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
