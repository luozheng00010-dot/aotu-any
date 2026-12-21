# -*- coding: utf-8 -*-
# Excel 区域框选探针(一次性): 置顶已打开的 Excel, 鼠标框选后按 Ctrl+Alt 确认, ESC 取消。
# 输出协议: 末行一个 JSON:
#   确认: {"ok": true, "start_col": "A", "end_col": "D", "start_row": 2, "end_row": 29,
#          "address": "A2:D29", "values": [[...]] 或 null(超上限)}
#   取消/失败: {"ok": false, "error": "原因"}
import json
import sys
import time

try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

import win32api
import win32com.client
import win32gui
import win32process

MAX_CELLS = 3000
TIMEOUT = 70


def col_letter(n):
    letters = ""
    while n > 0:
        n, rem = divmod(n - 1, 26)
        letters = chr(65 + rem) + letters
    return letters


def norm_cell(v):
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        return int(v)
    return v


def bring_front(hwnd):
    try:
        fg = win32gui.GetForegroundWindow()
        fg_tid = win32process.GetWindowThreadProcessId(fg)[0]
        cur_tid = win32api.GetCurrentThreadId()
        win32process.AttachThreadInput(cur_tid, fg_tid, True)
        try:
            win32gui.BringWindowToTop(hwnd)
        finally:
            win32process.AttachThreadInput(cur_tid, fg_tid, False)
    except Exception:
        pass
    for func in (win32gui.BringWindowToTop, win32gui.SetForegroundWindow):
        try:
            func(hwnd)
        except Exception:
            pass


def main():
    excel = None
    for _ in range(10):
        try:
            excel = win32com.client.GetActiveObject("Excel.Application")
            break
        except Exception:
            time.sleep(1)
    if excel is None:
        print(json.dumps({"ok": False, "error": "未检测到已打开的 Excel, 请先双击打开目标表格"}, ensure_ascii=False), flush=True)
        return
    try:
        hwnd = int(excel.Hwnd)
    except Exception:
        hwnd = 0
    if hwnd:
        bring_front(hwnd)

    VK_ESCAPE = 0x1B
    VK_CONTROL, VK_MENU = 0x11, 0x12
    deadline = time.time() + TIMEOUT
    prev_combo = False
    while time.time() < deadline:
        if win32api.GetAsyncKeyState(VK_ESCAPE) & 1:
            print(json.dumps({"ok": False, "error": "已取消(ESC)"}, ensure_ascii=False), flush=True)
            return
        combo = bool(win32api.GetAsyncKeyState(VK_CONTROL) & 0x8000) and bool(win32api.GetAsyncKeyState(VK_MENU) & 0x8000)
        if combo and not prev_combo:
            try:
                sel = excel.Selection
                row1 = int(sel.Row)
                col1 = int(sel.Column)
                rows = int(sel.Rows.Count)
                cols = int(sel.Columns.Count)
            except Exception:
                print(json.dumps({"ok": False, "error": "当前选中不是单元格区域, 请在表格内框选后重试"}, ensure_ascii=False), flush=True)
                return
            row2 = row1 + rows - 1
            col2 = col1 + cols - 1
            payload = {
                "ok": True,
                "start_col": col_letter(col1),
                "end_col": col_letter(col2),
                "start_row": row1,
                "end_row": row2,
                "address": "%s%d:%s%d" % (col_letter(col1), row1, col_letter(col2), row2),
            }
            if rows * cols <= MAX_CELLS:
                try:
                    raw = sel.Value
                    if raw is None:
                        values = [[""]]
                    elif not isinstance(raw, tuple):
                        values = [[norm_cell(raw)]]
                    elif raw and isinstance(raw[0], tuple):
                        values = [[norm_cell(c) for c in r] for r in raw]
                    else:
                        values = [[norm_cell(c) for c in raw]]
                    payload["values"] = values
                except Exception:
                    payload["values"] = None
            else:
                payload["values"] = None
                payload["note"] = "选区超过 %d 格, 仅回填区域参数" % MAX_CELLS
            print(json.dumps(payload, ensure_ascii=False), flush=True)
            return
        prev_combo = combo
        time.sleep(0.05)
    print(json.dumps({"ok": False, "error": "等待框选超时(%d 秒)" % TIMEOUT}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
