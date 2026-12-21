# -*- coding: utf-8 -*-
# 目标图框选捕捉(一次性): 全屏半透明覆盖层, 按住左键拖框选中目标(如「尺码表」标签),
# 松手后自动截下该区域存为模板图; 直接单击(不拖)则以点击点为中心取 160x48 默认区域。
# ESC 取消。输出协议: 末行一个 JSON:
#   成功: {"ok": true, "path": "模板png路径", "x": 中心点物理X, "y": 中心点物理Y, "w": 宽, "h": 高}
#   取消/失败: {"ok": false, "error": "原因"}
import json
import os
import sys
import time

try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

import win32api
import win32con
import win32gui

TIMEOUT = 60
DEFAULT_W, DEFAULT_H = 160, 48  # 单击(未拖框)时的默认模板尺寸(物理像素)


def norm_rect(a, b):
    x0, x1 = sorted((a[0], b[0]))
    y0, y1 = sorted((a[1], b[1]))
    return (x0, y0, x1, y1)


def draw_rubber(rect):
    if not rect:
        return
    try:
        hdc = win32gui.GetDC(0)
        win32gui.SetROP2(hdc, win32con.R2_NOT)
        old = win32gui.SelectObject(hdc, win32gui.GetStockObject(win32con.NULL_BRUSH))
        win32gui.Rectangle(hdc, rect[0], rect[1], rect[2], rect[3])
        win32gui.SelectObject(hdc, old)
    finally:
        try:
            win32gui.ReleaseDC(0, hdc)
        except Exception:
            pass


def main(out_path):
    sw = win32api.GetSystemMetrics(win32con.SM_CXSCREEN)
    sh = win32api.GetSystemMetrics(win32con.SM_CYSCREEN)

    state = {"dragging": False, "start": None, "end": None, "rect": None, "cancel": False}

    def wnd_proc(hwnd, msg, wparam, lparam):
        if msg == win32con.WM_LBUTTONDOWN:
            x, y = (lparam & 0xFFFF), ((lparam >> 16) & 0xFFFF)
            state.update(dragging=True, start=(x, y), end=(x, y))
            return 0
        if msg == win32con.WM_MOUSEMOVE and state["dragging"]:
            x, y = (lparam & 0xFFFF), ((lparam >> 16) & 0xFFFF)
            draw_rubber(norm_rect(state["start"], state["end"]))
            state["end"] = (x, y)
            draw_rubber(norm_rect(state["start"], state["end"]))
            return 0
        if msg == win32con.WM_LBUTTONUP:
            x, y = (lparam & 0xFFFF), ((lparam >> 16) & 0xFFFF)
            draw_rubber(norm_rect(state["start"], state["end"]))
            x0, y0, x1, y1 = norm_rect(state["start"], (x, y))
            if x1 - x0 < 4 and y1 - y0 < 4:  # 视为单击: 以点为中心取默认大小
                x0, x1 = max(0, x - DEFAULT_W // 2), min(sw, x + DEFAULT_W // 2)
                y0, y1 = max(0, y - DEFAULT_H // 2), min(sh, y + DEFAULT_H // 2)
            state["rect"] = (x0, y0, x1, y1)
            state["dragging"] = False
            win32gui.DestroyWindow(hwnd)
            return 0
        if msg == win32con.WM_KEYDOWN and wparam == win32con.VK_ESCAPE:
            draw_rubber(norm_rect(state["start"], state["end"])) if state["dragging"] else None
            state["cancel"] = True
            win32gui.DestroyWindow(hwnd)
            return 0
        if msg == win32con.WM_DESTROY:
            win32gui.PostQuitMessage(0)
            return 0
        return win32gui.DefWindowProc(hwnd, msg, wparam, lparam)

    wc = win32gui.WNDCLASS()
    wc.lpszClassName = "AeTemplateCapture%d" % int(time.time())
    wc.hInstance = win32gui.GetModuleHandle(None)
    wc.lpfnWndProc = wnd_proc
    wc.hCursor = win32gui.LoadCursor(0, win32con.IDC_CROSS)
    class_atom = win32gui.RegisterClass(wc)

    hwnd = win32gui.CreateWindowEx(
        win32con.WS_EX_TOPMOST | win32con.WS_EX_LAYERED | win32con.WS_EX_TOOLWINDOW,
        class_atom, "框选目标图",
        win32con.WS_POPUP | win32con.WS_VISIBLE,
        0, 0, sw, sh,
        0, 0, wc.hInstance, None,
    )
    win32gui.SetLayeredWindowAttributes(hwnd, 0, 70, win32con.LWA_ALPHA)

    deadline = time.time() + TIMEOUT
    while time.time() < deadline:
        if state["rect"] or state["cancel"]:
            break
        if win32api.GetAsyncKeyState(win32con.VK_ESCAPE) & 1:
            draw_rubber(norm_rect(state["start"], state["end"])) if state["dragging"] else None
            state["cancel"] = True
            try:
                win32gui.DestroyWindow(hwnd)
            except Exception:
                pass
            break
        win32gui.PumpWaitingMessages()
        time.sleep(0.02)

    if state["cancel"]:
        print(json.dumps({"ok": False, "error": "已取消(ESC)"}, ensure_ascii=False), flush=True)
        return
    if not state["rect"]:
        print(json.dumps({"ok": False, "error": "框选超时(60秒未操作)"}, ensure_ascii=False), flush=True)
        return

    x0, y0, x1, y1 = state["rect"]
    try:
        from PIL import ImageGrab

        time.sleep(0.15)  # 等覆盖层销毁, 避免把半透明层截进模板
        grab = ImageGrab.grab()
        phys_w = win32api.GetSystemMetrics(win32con.SM_CXSCREEN)
        scale = grab.width / phys_w if phys_w else 1.0
        img = grab.crop((int(x0 * scale), int(y0 * scale), int(x1 * scale), int(y1 * scale)))
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
        img.save(out_path)
    except Exception as e:
        print(json.dumps({"ok": False, "error": "模板截取失败: %s" % e}, ensure_ascii=False), flush=True)
        return

    print(json.dumps({
        "ok": True, "path": out_path,
        "x": (x0 + x1) // 2, "y": (y0 + y1) // 2,
        "w": x1 - x0, "h": y1 - y0,
    }, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "缺少输出路径参数"}, ensure_ascii=False), flush=True)
        raise SystemExit(1)
    try:
        main(sys.argv[1])
    except Exception as e:
        print(json.dumps({"ok": False, "error": "框选失败: %s" % e}, ensure_ascii=False), flush=True)
