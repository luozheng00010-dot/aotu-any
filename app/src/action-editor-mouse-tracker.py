# -*- coding: utf-8 -*-
# 鼠标坐标捕获进程: 实时上报全局鼠标位置, 检测 Ctrl+Alt 组合键(边沿触发)。
# 输出协议: 每行一个 JSON 对象:
#   {"type":"mouse_move","x":int,"y":int}
#   {"type":"mouse_hotkey","x":int,"y":int}   # 按下 Ctrl+Alt 的瞬间
import json
import sys
import time

try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

POLL_INTERVAL = 0.033  # ~30Hz


def main():
    import win32api
    import win32con

    hotkey_latch = False
    while True:
        x, y = win32api.GetCursorPos()
        ctrl = win32api.GetAsyncKeyState(win32con.VK_CONTROL) & 0x8000
        alt = win32api.GetAsyncKeyState(win32con.VK_MENU) & 0x8000
        pressed = bool(ctrl and alt)
        if pressed and not hotkey_latch:
            print(json.dumps({"type": "mouse_hotkey", "x": x, "y": y}), flush=True)
        hotkey_latch = pressed
        print(json.dumps({"type": "mouse_move", "x": x, "y": y}), flush=True)
        time.sleep(POLL_INTERVAL)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
