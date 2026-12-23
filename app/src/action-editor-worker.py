# -*- coding: utf-8 -*-
# 动作编辑执行 worker: 从 JSON 文件读取流程, 逐块调用 astronverse 引擎组件。
# 输出协议: 每行一个 JSON 对象:
#   {"type":"block_start","index":i,"action":"..."}
#   {"type":"block_result","index":i,"action":"...","ok":true,"output":"...","elapsed_ms":n}
#   {"type":"done","ok":true,"total":n,"elapsed_ms":n}
#   {"type":"error","message":"..."}
import json
import os
import re
import sys
import time
import traceback

try:
    # Windows 管道默认 GBK, 强制 UTF-8 输出, 避免中文事件经 Node 转发后乱码
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False), flush=True)


# 单次运行内的全局状态: 命名变量与已打开的工作簿句柄
VARS = {}
EXCEL_HANDLES = {}
DATA_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..', '数据'))
RPA_DEBUG_PORT = 19753
# 最近一次「选中的窗口」: 物理鼠标动作执行前先把它置前, 防止点击落到遮挡窗口上
LAST_TARGET = {"hwnd": None, "desc": ""}


def set_clipboard_text(text):
    from astronverse.system.clipboard import Clipboard, ContentType

    Clipboard.copy_clip(content_type=ContentType.MSG, message=text)
    for _ in range(25):
        if Clipboard.paste_clip(content_type=ContentType.MSG) == text:
            return
        time.sleep(0.2)
    raise RuntimeError("剪贴板写入校验失败")


def force_focus(handler, retries=10):
    import win32api
    import win32con
    import win32gui
    import win32process

    for _ in range(retries):
        if win32gui.IsIconic(handler):
            win32gui.ShowWindow(handler, win32con.SW_RESTORE)
            time.sleep(0.3)
        fg = win32gui.GetForegroundWindow()
        fg_tid = win32process.GetWindowThreadProcessId(fg)[0]
        cur_tid = win32api.GetCurrentThreadId()
        win32process.AttachThreadInput(cur_tid, fg_tid, True)
        try:
            win32gui.BringWindowToTop(handler)
            win32gui.SetActiveWindow(handler)
        finally:
            win32process.AttachThreadInput(cur_tid, fg_tid, False)
        try:
            win32gui.SetForegroundWindow(handler)
        except Exception:
            pass
        time.sleep(0.4)
        if win32gui.GetForegroundWindow() == handler:
            return True
    return False


def _pid_on_port(port):
    import subprocess

    try:
        out = subprocess.check_output(["netstat", "-ano", "-p", "tcp"], encoding="mbcs", errors="replace")
    except Exception:
        return None
    suffix = ":%d" % port
    for line in out.splitlines():
        parts = line.split()
        # 形如: TCP  127.0.0.1:17523  0.0.0.0:0  LISTENING  12345
        if len(parts) >= 4 and parts[1].endswith(suffix):
            try:
                return int(parts[-1])
            except ValueError:
                continue
    return None


def _registry_hwnd_sets():
    """读 App 主进程的窗口注册表(环境变量 AE_WINDOW_REGISTRY 指向的 JSON)。
    返回 (主窗口句柄集合, 店铺窗口句柄集合), 文件缺失/损坏时返回空集合。"""
    main_set, store_set = set(), set()
    path = (os.environ.get("AE_WINDOW_REGISTRY") or "").strip()
    if not path or not os.path.exists(path):
        return main_set, store_set
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return main_set, store_set
    rows = data.get("windows") if isinstance(data, dict) else data
    for rec in rows or []:
        if not isinstance(rec, dict):
            continue
        try:
            hwnd = int(rec.get("hwnd") or 0)
        except Exception:
            continue
        if not hwnd:
            continue
        kind = str(rec.get("kind") or "")
        if kind == "app-main":
            main_set.add(hwnd)
        elif kind == "store":
            store_set.add(hwnd)
    return main_set, store_set


def _browser_hwnd_by_port(port):
    """通过调试端口找到浏览器/OS 窗口: netstat 拿 PID, 再取该进程面积最大的可见顶层窗口。"""
    import win32gui
    import win32process

    pid = _pid_on_port(port)
    if not pid:
        return None, ""
    # 注册表(App 主进程维护的窗口清单): 排除主窗口, 优先店铺窗口
    main_hwnds, store_hwnds = _registry_hwnd_sets()
    candidates = []

    def cb(hwnd, _):
        try:
            if win32process.GetWindowThreadProcessId(hwnd)[1] != pid:
                return
            if not win32gui.IsWindowVisible(hwnd) or win32gui.GetWindowTextLength(hwnd) <= 0:
                return
            if hwnd in main_hwnds:
                return
            rect = win32gui.GetWindowRect(hwnd)
            area = max(0, rect[2] - rect[0]) * max(0, rect[3] - rect[1])
        except Exception:
            return
        candidates.append((hwnd, area))

    win32gui.EnumWindows(cb, None)
    if not candidates:
        return None, ""
    # 有店铺窗口则只在店铺窗口里挑, 否则退回面积最大
    store_candidates = [c for c in candidates if c[0] in store_hwnds]
    pool = store_candidates or candidates
    best = max(pool, key=lambda c: c[1])
    return best[0], win32gui.GetWindowText(best[0])


def _remember_target(hwnd, desc):
    LAST_TARGET["hwnd"] = hwnd
    LAST_TARGET["desc"] = desc or ""


def _cursor_glide(x, y, duration_ms=450, step_ms=15):
    """光标平滑滑动到目标坐标(替代 SetCursorPos 瞬移, 轨迹肉眼可见, 如真人移动)。
    总时长固定, 分步直线插值; 距离短时自然慢、长时略快。"""
    import win32api

    try:
        sx, sy = win32api.GetCursorPos()
    except Exception:
        sx, sy = x, y
    if abs(sx - x) <= 1 and abs(sy - y) <= 1:
        return
    steps = max(1, int(duration_ms / step_ms))
    for i in range(1, steps + 1):
        nx = int(sx + (x - sx) * i / steps)
        ny = int(sy + (y - sy) * i / steps)
        try:
            win32api.SetCursorPos((nx, ny))
        except Exception:
            break
        time.sleep(step_ms / 1000.0)


def _align_window_state(p):
    """P1 窗口状态对齐: 坐标捕捉时记录了窗口位置/大小/最大化状态(隐藏参数 __capwx 等),
    执行前先把店铺窗口恢复成捕捉时的基准状态, 绝对坐标才可靠; 旧流程无记录则什么都不做。"""
    if str(p.get("__capwx") or "").strip() == "":
        return
    try:
        rect = {"x": int(float(p.get("__capwx"))), "y": int(float(p.get("__capwy"))),
                "width": int(float(p.get("__capww"))), "height": int(float(p.get("__capwh")))}
    except (TypeError, ValueError):
        return
    emit({"type": "window_state_request", "rect": rect, "maximize": _truthy(p.get("__capmax"))})
    time.sleep(0.8)


def _physical_prepare(x=None, y=None):
    """物理鼠标动作执行前: 把最近选中的窗口置前; 坐标不在窗口内时给出警告文本。"""
    import win32gui

    hwnd = LAST_TARGET.get("hwnd")
    if not hwnd or not win32gui.IsWindow(hwnd):
        LAST_TARGET["hwnd"] = None
        return ""
    desc = LAST_TARGET.get("desc") or "目标窗口"
    if not force_focus(hwnd):
        raise RuntimeError("无法将「%s」置前, 可能有窗口强制置顶遮挡, 请先关闭遮挡窗口再执行" % desc)
    if x is None or y is None:
        return ""
    rect = win32gui.GetWindowRect(hwnd)
    if not (rect[0] <= x <= rect[2] and rect[1] <= y <= rect[3]):
        return "⚠ 坐标 (%d, %d) 不在「%s」范围内, 窗口位置/大小可能变了, 建议重新捕捉坐标" % (x, y, desc)
    return ""


def _win_pick(title="", cls=""):
    from astronverse.actionlib.types import WinPick

    return WinPick({"elementData": {"path": [{"name": title, "cls": cls}]}})


def run_folder_create(p):
    os.makedirs(p["target_path"], exist_ok=True)
    from astronverse.system.folder import Folder

    return Folder.folder_create(target_path=p["target_path"], folder_name=p["folder_name"])


def run_file_create(p):
    from astronverse.system.file import File, OptionType

    return File.file_create(
        dst_path=p["dst_path"],
        file_name=p["file_name"],
        exist_options=OptionType.OVERWRITE if p.get("overwrite") else OptionType.GENERATE,
    )


def run_file_write(p):
    from astronverse.system.file import File, StateType, WriteType

    File.file_write(
        file_path=p["file_path"],
        file_option=StateType.ERROR,
        msg=p["msg"],
        write_type=WriteType.OVERWRITE if p.get("overwrite", True) else WriteType.APPEND,
    )
    return p["file_path"]


def run_file_read(p):
    from astronverse.system.file import File

    return File.file_read(file_path=p["file_path"])


def run_file_info(p):
    from astronverse.system.file import File

    return json.dumps(File.file_info(file_path=p["file_path"]), ensure_ascii=False)


def run_file_exist(p):
    from astronverse.system.file import File

    return "存在" if File.file_exist(file_path=p["file_path"]) else "不存在"


def run_clipboard_set(p):
    set_clipboard_text(p["text"])
    return "剪贴板已写入 %d 字符" % len(p["text"])


def run_clipboard_read(p):
    from astronverse.system.clipboard import Clipboard, ContentType

    return Clipboard.paste_clip(content_type=ContentType.MSG)


def run_zip(p):
    from astronverse.system.compress import Compress, FileFolderType

    Compress.compress(
        file_type=FileFolderType.FOLDER,
        folder_path=p["folder_path"],
        compress_dir=p["compress_dir"],
        compress_name=p["compress_name"],
    )
    return os.path.join(p["compress_dir"], p["compress_name"] + ".zip")


def run_unzip(p):
    os.makedirs(p["target_path"], exist_ok=True)
    from astronverse.system.compress import Compress

    Compress.uncompress(source_path=p["source_path"], target_path=p["target_path"])
    return p["target_path"]


def run_keyboard_type(p):
    from astronverse.input import KeyboardType
    from astronverse.input.gui_key import GuiKeyBoard

    text = p["text"]
    lines = text.rstrip("\n").split("\n")
    for i, line in enumerate(lines):
        GuiKeyBoard.keyboard(keyboard_type=KeyboardType.NORMAL, message=line, interval=0.01)
        if i < len(lines) - 1:
            GuiKeyBoard.key_input(keys_str="enter")
    return "已输入 %d 字符" % len(text)


def run_hotkey(p):
    from astronverse.input.gui_key import GuiKeyBoard

    # 兼容界面美化格式: Ctrl + V / CTRL+V 都归一为小写无空格
    keys = re.sub(r"\s+", "", str(p.get("keys") or "")).lower()
    if not keys:
        raise RuntimeError("请填写组合键, 如 ctrl+v")
    GuiKeyBoard.key_input(keys_str=keys)
    return p["keys"]


def run_window_activate(p):
    import win32gui
    from astronverse.window.window import Window

    hwnd = win32gui.FindWindow(p.get("cls") or None, p.get("title") or None)
    if not hwnd:
        raise RuntimeError("未找到目标窗口")
    _remember_target(hwnd, p.get("title") or "目标窗口")
    Window.top(pick=_win_pick(p.get("title", ""), p.get("cls", "")))
    if not force_focus(hwnd):
        raise RuntimeError("窗口置前失败")
    return "窗口已置前"


def run_window_close(p):
    from astronverse.window.window import Window

    Window.close(pick=_win_pick(p.get("title", ""), p.get("cls", "")))
    return "窗口已关闭"


def run_window_maximize(p):
    import win32con
    import win32gui

    hwnd = win32gui.FindWindow(p.get("cls") or None, p.get("title") or None)
    if not hwnd:
        raise RuntimeError("未找到目标窗口")
    _remember_target(hwnd, p.get("title") or "目标窗口")
    if win32gui.IsIconic(hwnd):
        win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
        time.sleep(0.2)
    win32gui.ShowWindow(hwnd, win32con.SW_MAXIMIZE)
    if not force_focus(hwnd):
        raise RuntimeError("窗口最大化后置前失败")
    return "窗口已最大化"


def run_wait(p):
    seconds = float(p.get("seconds") or 1)
    if seconds < 0 or seconds > 3600:
        raise RuntimeError("等待秒数须在 0~3600 之间, 当前为: %s" % p.get("seconds"))
    time.sleep(seconds)
    return "等待 %.3g 秒" % seconds


def run_set_variable(p):
    name = (p.get("name") or "").strip()
    if not name:
        raise RuntimeError("变量名不能为空")
    value = p.get("value")
    VARS[name] = "" if value is None else value
    return VARS[name]


def run_mouse_move(p):
    import win32api

    x, y = int(float(p.get("x"))), int(float(p.get("y")))
    _align_window_state(p)
    warn = _physical_prepare(x, y)
    _cursor_glide(x, y)
    return "鼠标已移动到 (%d, %d)%s" % (x, y, (" | " + warn) if warn else "")


def run_mouse_click(p):
    import win32api
    import win32con

    x, y = int(float(p.get("x"))), int(float(p.get("y")))
    _align_window_state(p)
    warn = _physical_prepare(x, y)
    button = (p.get("button") or "left").lower()
    flags = {
        "left": (win32con.MOUSEEVENTF_LEFTDOWN, win32con.MOUSEEVENTF_LEFTUP),
        "right": (win32con.MOUSEEVENTF_RIGHTDOWN, win32con.MOUSEEVENTF_RIGHTUP),
        "middle": (win32con.MOUSEEVENTF_MIDDLEDOWN, win32con.MOUSEEVENTF_MIDDLEUP),
    }
    if button not in flags:
        raise RuntimeError("不支持的鼠标键: %s (可选 left/right/middle)" % button)
    _cursor_glide(x, y)
    time.sleep(0.05)
    win32api.mouse_event(flags[button][0], 0, 0, 0, 0)
    time.sleep(0.05)
    win32api.mouse_event(flags[button][1], 0, 0, 0, 0)
    labels = {"left": "左键", "right": "右键", "middle": "中键"}
    return "%s点击 (%d, %d)%s" % (labels[button], x, y, (" | " + warn) if warn else "")


def run_mouse_scroll(p):
    import win32api
    import win32con

    _align_window_state(p)
    warn = _physical_prepare()
    direction = (p.get("direction") or "down").lower()
    times = int(float(p.get("times") or 1))
    if times < 1 or times > 100:
        raise RuntimeError("滚动次数须在 1~100 之间, 当前为: %s" % p.get("times"))
    # 滚轮事件落在物理鼠标当前位置, 必须先保证鼠标在目标上:
    # 填了坐标就移过去; 没填但有选中窗口就移到窗口中心; 都没有就在原位置滚并明确警告
    pos_note = ""
    raw_x = str(p.get("x") or "").strip()
    raw_y = str(p.get("y") or "").strip()
    if raw_x and raw_y:
        try:
            _cursor_glide(int(float(raw_x)), int(float(raw_y)))
            pos_note = "(%d, %d)" % (int(float(raw_x)), int(float(raw_y)))
        except (TypeError, ValueError):
            raise RuntimeError("滚动位置坐标无效: x=%s y=%s, 请填数字或留空" % (raw_x, raw_y))
        time.sleep(0.15)
    else:
        hwnd = LAST_TARGET.get("hwnd")
        if hwnd:
            import win32gui
            rect = win32gui.GetWindowRect(hwnd)
            cx = (rect[0] + rect[2]) // 2
            cy = (rect[1] + rect[3]) // 2
            _cursor_glide(cx, cy)
            pos_note = "窗口中心(%d, %d)" % (cx, cy)
            time.sleep(0.15)
        else:
            warn = (warn + " | " if warn else "") + "⚠ 未填滚动位置也未选中窗口, 滚轮在鼠标当前位置生效"
    # 单次滚动一格 = 120 刻度; wheel 正值向上, hwheel 正值向右
    vertical = {"up": 120, "down": -120}
    horizontal = {"left": -120, "right": 120}
    if direction in vertical:
        flags, delta = win32con.MOUSEEVENTF_WHEEL, vertical[direction]
    elif direction in horizontal:
        flags, delta = win32con.MOUSEEVENTF_HWHEEL, horizontal[direction]
    else:
        raise RuntimeError("不支持的滚动方向: %s (可选 up/down/left/right)" % direction)
    for _ in range(times):
        win32api.mouse_event(flags, 0, 0, delta, 0)
        time.sleep(0.05)
    labels = {"up": "向上", "down": "向下", "left": "向左", "right": "向右"}
    return "已%s滚动 %d 次 %s%s" % (labels[direction], times, pos_note, (" | " + warn) if warn else "")


def run_mouse_clicks(p):
    import win32api
    import win32con

    _align_window_state(p)
    warn = _physical_prepare()
    times = int(float(p.get("times") or 1))
    if times < 1 or times > 100:
        raise RuntimeError("点击次数须在 1~100 之间, 当前为: %s" % p.get("times"))
    try:
        interval = max(0.0, float(str(p.get("interval") or "").strip()))
    except (TypeError, ValueError):
        raise RuntimeError("间隔秒数无效: %s, 请填 0~10 的数字" % p.get("interval"))
    if interval > 10:
        raise RuntimeError("间隔秒数须在 0~10 之间, 当前为: %s" % p.get("interval"))
    # 点击落在物理鼠标当前位置: 填坐标先移过去; 没填用选中窗口中心; 都没有原位置点并警告
    pos_note = ""
    raw_x = str(p.get("x") or "").strip()
    raw_y = str(p.get("y") or "").strip()
    if raw_x and raw_y:
        try:
            _cursor_glide(int(float(raw_x)), int(float(raw_y)))
            pos_note = "(%d, %d)" % (int(float(raw_x)), int(float(raw_y)))
        except (TypeError, ValueError):
            raise RuntimeError("点击位置坐标无效: x=%s y=%s, 请填数字或留空" % (raw_x, raw_y))
        time.sleep(0.15)
    else:
        hwnd = LAST_TARGET.get("hwnd")
        if hwnd:
            import win32gui
            rect = win32gui.GetWindowRect(hwnd)
            cx = (rect[0] + rect[2]) // 2
            cy = (rect[1] + rect[3]) // 2
            _cursor_glide(cx, cy)
            pos_note = "窗口中心(%d, %d)" % (cx, cy)
            time.sleep(0.15)
        else:
            warn = (warn + " | " if warn else "") + "⚠ 未填点击位置也未选中窗口, 在鼠标当前位置点击"
    for i in range(times):
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
        time.sleep(0.05)
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
        if i < times - 1:
            time.sleep(interval)
    return "已连点 %d 次 %s, 间隔 %.3g 秒%s" % (times, pos_note, interval, (" | " + warn) if warn else "")



def _match_template(tpl_path, win_rect_phys=None):
    """在屏幕截图里做模板匹配, 返回 (物理坐标中心 或 None, 置信度)。
    win_rect_phys 给定则只在窗口区域内搜(更快更准), 否则全屏搜。"""
    import cv2
    import numpy as np
    import win32api
    import win32con
    from PIL import ImageGrab

    tpl = cv2.imread(tpl_path, cv2.IMREAD_GRAYSCALE)
    if tpl is None:
        raise RuntimeError("模板图不存在或无法读取: %s" % tpl_path)
    grab = ImageGrab.grab()
    phys_w = win32api.GetSystemMetrics(win32con.SM_CXSCREEN)
    scale = grab.width / phys_w if phys_w else 1.0
    img = cv2.cvtColor(np.array(grab), cv2.COLOR_RGB2GRAY)

    x0 = y0 = 0
    if win_rect_phys:
        x0 = max(0, int(win_rect_phys[0] * scale))
        y0 = max(0, int(win_rect_phys[1] * scale))
        x1 = min(img.shape[1], int(win_rect_phys[2] * scale))
        y1 = min(img.shape[0], int(win_rect_phys[3] * scale))
        if x1 - x0 > tpl.shape[1] and y1 - y0 > tpl.shape[0]:
            img = img[y0:y1, x0:x1]
    if img.shape[0] < tpl.shape[0] or img.shape[1] < tpl.shape[1]:
        return None, 0.0
    res = cv2.matchTemplate(img, tpl, cv2.TM_CCOEFF_NORMED)
    _min_val, max_val, _min_loc, max_loc = cv2.minMaxLoc(res)
    if max_val < 0.75:
        return None, max_val
    cx_v = x0 + max_loc[0] + tpl.shape[1] / 2.0
    cy_v = y0 + max_loc[1] + tpl.shape[0] / 2.0
    return (int(cx_v / scale), int(cy_v / scale)), max_val


def _resolve_smart_pos(p):
    """智能鼠标: 有模板图就先按图找目标当前位置, 找不到回退到记录坐标。
    返回 (x, y, 说明文字)。"""
    import win32gui

    tpl = (p.get("template") or "").strip()
    x, y = int(float(p.get("x") or 0)), int(float(p.get("y") or 0))
    if not tpl:
        return x, y, "无模板图, 按记录坐标"
    rect = None
    hwnd = LAST_TARGET.get("hwnd")
    if hwnd and win32gui.IsWindow(hwnd):
        try:
            rect = win32gui.GetWindowRect(hwnd)
        except Exception:
            rect = None
    pos, score = _match_template(tpl, rect)
    if pos:
        return pos[0], pos[1], "图像匹配 置信度 %.2f" % score
    return x, y, "未找到目标图(最高 %.2f), 回退记录坐标" % score


def run_smart_move(p):
    import win32api

    _align_window_state(p)
    x, y, note = _resolve_smart_pos(p)
    warn = _physical_prepare(x, y)
    _cursor_glide(x, y)
    return "智能移动到 (%d, %d) | %s%s" % (x, y, note, (" | " + warn) if warn else "")


def run_smart_click(p):
    import win32api
    import win32con

    _align_window_state(p)
    x, y, note = _resolve_smart_pos(p)
    warn = _physical_prepare(x, y)
    button = (p.get("button") or "left").lower()
    flags = {
        "left": (win32con.MOUSEEVENTF_LEFTDOWN, win32con.MOUSEEVENTF_LEFTUP),
        "right": (win32con.MOUSEEVENTF_RIGHTDOWN, win32con.MOUSEEVENTF_RIGHTUP),
        "middle": (win32con.MOUSEEVENTF_MIDDLEDOWN, win32con.MOUSEEVENTF_MIDDLEUP),
    }
    if button not in flags:
        raise RuntimeError("不支持的鼠标键: %s (可选 left/right/middle)" % button)
    _cursor_glide(x, y)
    time.sleep(0.05)
    win32api.mouse_event(flags[button][0], 0, 0, 0, 0)
    time.sleep(0.05)
    win32api.mouse_event(flags[button][1], 0, 0, 0, 0)
    labels = {"left": "智能左键", "right": "智能右键", "middle": "智能中键"}
    return "%s点击 (%d, %d) | %s%s" % (labels[button], x, y, note, (" | " + warn) if warn else "")


def run_screenshot(p):
    from PIL import ImageGrab

    directory = (p.get("directory") or "").strip()
    if not directory:
        raise RuntimeError("请填写截图保存目录")
    os.makedirs(directory, exist_ok=True)
    name = (p.get("name") or "screenshot").strip()
    file_path = os.path.join(directory, time.strftime(name) + ".png")
    image = ImageGrab.grab(all_screens=True)
    image.save(file_path)
    return file_path


def _excel_handle(p):
    handle = (p.get("handle") or "default").strip()
    if handle not in EXCEL_HANDLES:
        raise RuntimeError("Excel 句柄「%s」尚未打开工作簿, 请先执行「打开Excel」" % handle)
    return EXCEL_HANDLES[handle]


JST_ATTRIBUTE_ACTIONS = {
    'jst_fabric': '面料材质', 'jst_style': '款式', 'jst_number': '货号',
    'jst_lining': '里料材质成分含量', 'jst_other': '其他属性',
}

# 表头、发布页区域、是否替换旧图。只允许在主图、详情内删除预览。
JST_IMAGE_ACTIONS = {
    'jst_wash': ('水洗标', '水洗标/吊牌图', False),
    'jst_main': ('主图路径', '主图', True),
    'jst_portrait': ('主图3:4', '3:4主图', False),
    'jst_white': ('白底图', '白底图', False),
    'jst_detail': ('商品详情', '商品详情', True),
}


JST_SERVICE_ACTIONS = ('jst_freight', 'jst_draft', 'jst_chart', 'jst_cups', 'jst_publish_draft')
JST_SKU_ACTIONS = ('jst_sku_clear', 'jst_sku_rows', 'jst_sku_colors', 'jst_sku_sizes', 'jst_sku_pictures', 'jst_sku_details', *JST_SERVICE_ACTIONS)


def listing_images(column, source):
    from pathlib import Path
    from PIL import Image
    path = Path(source.strip().strip('"'))
    if not path.is_absolute() or not path.exists():
        raise RuntimeError(f'「{column}」图片路径不存在：{path}')
    files = [f for f in (path.iterdir() if path.is_dir() else [path])
             if f.is_file() and f.suffix.lower() in ('.jpg', '.jpeg', '.png')]
    files.sort(key=lambda f: ([int(s) if i % 2 else s for i, s in enumerate(re.split(r'(\d+)', f.name.casefold()))], f.name))
    if not files:
        raise RuntimeError(f'「{column}」未找到 JPG、JPEG 或 PNG 图片：{path}')
    if (column == '主图路径' and not 3 <= len(files) <= 50) or (column == '主图3:4' and not 3 <= len(files) <= 5) or (column == '白底图' and len(files) != 1):
        raise RuntimeError(f'「{column}」图片数量不符合要求：{len(files)} 张，请检查目录')
    manifest = []
    for file in files:
        stat = file.stat()
        try:
            with Image.open(file) as image:
                w, h = image.size
                if image.format not in ('JPEG', 'PNG') or stat.st_size > 5 * 1024 * 1024:
                    raise ValueError('格式不符或超过5MB')
                if column in ('主图路径', '白底图') and min(w, h) < 600:
                    raise ValueError('宽高至少600像素')
                if column == '白底图' and w != h:
                    raise ValueError('白底图应为正方形')
                if column == 'SKU图片路径' and (w != h or w < 600):
                    raise ValueError('颜色图应为至少600×600的正方形')
                if column == '主图3:4' and (w < 375 or h < 500 or w * 4 != h * 3):
                    raise ValueError('需要3:4且至少375×500像素')
                if column == '商品详情' and (w > 5000 or h > 20000):
                    raise ValueError('超过5000×20000像素')
                image.load()
        except Exception as exc:
            raise RuntimeError(f'「{column}」无法上传 {file.name}：{exc}') from exc
        manifest.append([str(file), stat.st_size, str(stat.st_mtime_ns)])
    return {'source': str(path), 'files': manifest}


def listing_attributes(header, cells, code):
    # 同名款式只读第一列，即使为空也不能用后面的「基础款」替代。
    def get(key):
        if key not in header:
            return ''
        cell = cells[header.index(key)]
        if cell.data_type == 'e':
            raise RuntimeError('抖音表属性有错误值：' + key)
        return '' if cell.value is None else str(cell.value).strip()

    result = {'面料材质': get('面料'), '款式': get('款式') or 'V型',
              '货号': get('商品编号') if '商品编号' in header else code,
              '里料材质成分含量': get('里料')}
    if not result['货号']:
        raise RuntimeError('当前行商品编号为空，无法填写货号')
    # 只传类目字段，不能把素材路径、店名、商品标题等工作表数据传给页面。
    others = ('罩杯里料 侧翼里料 罩杯里料成分含量 侧翼里料成分含量 罩杯面料成分含量 组合件数 罩杯面料 图案 '
              '是否有钢圈 里料材质 是否有钢托 内里材质 肩带样式 体感 适用阶段 功能 插片类型 搭扣排数 '
              '适合胸型 模杯厚度 运动支撑强度 罩杯款式 适用人群 适用季节 风格 模杯面料 流行元素 主料材质 '
              '衣长 适用场景 服饰工艺 产地 商品条形码 闭合方式 产品名称 上市时间 厚度 是否商场同款 商品类型 '
              '安全等级 贴片材质').split()
    result['其他属性'] = {k: v for k in others if (v := get(k))}
    return result


def listing_skus(book, code, source):
    from pathlib import Path
    if '商家编码' not in book.sheetnames:
        raise RuntimeError('缺少「商家编码」子表')
    rows = book['商家编码'].iter_rows()
    header = [str(c.value or '').strip() for c in next(rows, ())]
    key = '商品编码' if '商品编码' in header else '商品编号'
    fields = ('颜色', '尺码', '商家编码', '价格')
    for name in (key, *fields):
        if header.count(name) != 1:
            raise RuntimeError('商家编码子表缺少或重复列：' + name)
    index = header.index(key)
    records, pairs = [], set()
    for n, cells in enumerate(rows, 2):
        if str(cells[index].value).strip() != code:
            continue
        record = {}
        for name in fields:
            cell = cells[header.index(name)]
            if cell.data_type == 'e' or cell.value is None or not str(cell.value).strip():
                raise RuntimeError(f'商家编码子表第{n}行「{name}」为空或错误')
            record[name] = str(cell.value).strip()
        pair = (record['颜色'], record['尺码'])
        if pair in pairs:
            raise RuntimeError(f'商家编码子表第{n}行颜色尺码重复：{pair}')
        pairs.add(pair)
        records.append(record)
    if not records:
        raise RuntimeError('商家编码子表未找到商品：' + code)
    colors = list(dict.fromkeys(r['颜色'] for r in records))
    sizes = list(dict.fromkeys(r['尺码'] for r in records))
    folder = Path(source.strip('"'))
    if not folder.is_absolute() or not folder.is_dir():
        raise RuntimeError('SKU图片路径不是有效目录：' + source)
    candidates = [f for f in folder.iterdir() if f.is_file() and f.suffix.lower() in ('.jpg','.jpeg','.png')]
    pictures = {}
    for color in colors:
        matches = [f for f in candidates if f.stem == color]
        if len(matches) != 1:
            raise RuntimeError(f'「{color}」同名SKU图片应有1张，实际{len(matches)}张')
        pictures[color] = listing_images('SKU图片路径', str(matches[0]))
    return dict(records=records, colors=colors, sizes=sizes, pictures=pictures)


def listing_cups(book, code, sizes, mappings):
    title = '尺码罩杯对照表'
    if title not in book.sheetnames:
        raise RuntimeError('上架表格缺少「尺码罩杯对照表」')
    rows = book[title].iter_rows()
    header = [str(c.value).strip() for c in next(rows, ())]
    keys = ('商品编号', '尺码', '罩杯')
    if any(header.count(k) != 1 for k in keys):
        raise RuntimeError('尺码罩杯对照表需有唯一的商品编号、尺码、罩杯列')
    indices = [header.index(k) for k in keys]
    found = {}
    for cells in rows:
        item, size, cup = (str(cells[i].value or '').strip() for i in indices)
        if item != code or size not in sizes:
            continue
        if size in found or not cup or cells[indices[2]].data_type == 'e':
            raise RuntimeError(f'{title}：{code} / {size} 罩杯重复、为空或错误')
        found[size] = cup
    targets = {m['source']: m['targets'] for m in mappings}
    result = []
    for size in sizes:
        if size not in found:
            raise RuntimeError(f'{title}缺少 {code} / {size}')
        source = found[size]
        if not targets.get(source):
            raise RuntimeError(f'{code} / {size}：请在设置的尺码映射中补充 {source}')
        result.append(dict(size=size, source=source, targets=targets[source]))
    return result


class NoPendingListing(RuntimeError):
    pass


def read_listing_row(path, trial='', *, with_attributes=False, image_columns=(), with_skus=False, cup_mappings=None):
    """只读选行，试运行不回退到其他编码；普通运行只取首条空状态。"""
    from openpyxl import load_workbook

    def text(value):
        return '' if value is None else str(value).strip()

    if not path or not os.path.isfile(path):
        raise RuntimeError('未找到上架表格，请在画布重新选择')
    trial = text(trial)
    book = load_workbook(path, read_only=True, data_only=True, keep_links=False)
    try:
        if '抖音' not in book.sheetnames:
            raise RuntimeError('上架表格缺少「抖音」子表')
        rows = enumerate(book['抖音'].iter_rows(), 1)
        for number, cells in rows:
            header = [text(c.value) for c in cells]
            if '商品状态' in header or '商品标题' in header:
                break
        else:
            raise RuntimeError('抖音表未找到商品标题和商品状态表头')
        code_header = '商品编码' if '商品编码' in header else '商品编号'
        columns = {}
        sku_columns = ('SKU图片路径',) if with_skus else ()
        for key in (code_header, '商品状态', '商品标题', '导购短标题', *image_columns, *sku_columns):
            if header.count(key) != 1:
                raise RuntimeError('抖音表缺少或重复列：' + ('商品编码（或商品编号）' if key == code_header else key))
            columns[key] = header.index(key)
        match = None
        for number, cells in rows:
            code = text(cells[columns[code_header]].value)
            if not code or (trial and code != trial):
                continue
            if not trial and text(cells[columns['商品状态']].value):
                continue
            if match is not None:
                raise RuntimeError('抖音表商品编码重复，无法唯一定位：' + trial)
            for key, idx in columns.items():
                if cells[idx].data_type == 'e' or (key != '商品状态' and not text(cells[idx].value)):
                    raise RuntimeError('抖音表第 %d 行「%s」为空或错误' % (number, key))
            match = {'row': number, 'code': code, '商品标题': text(cells[columns['商品标题']].value),
                     '导购短标题': text(cells[columns['导购短标题']].value)}
            if with_attributes:
                match['attributes'] = listing_attributes(header, cells, code)
            if image_columns:
                match['images'] = {key: listing_images(key, text(cells[columns[key]].value)) for key in image_columns}
            if with_skus:
                match['sku'] = listing_skus(book, code, text(cells[columns['SKU图片路径']].value))
                if cup_mappings is not None:
                    match['sku']['cups'] = listing_cups(book, code, match['sku']['sizes'], cup_mappings)
            if not trial:
                break
        if match is None:
            if trial:
                raise RuntimeError('抖音表未找到商品编码：' + trial)
            raise NoPendingListing('抖音表没有商品状态为空的待上架商品')
        return match
    finally:
        book.close()


def prepare_listing(flow, start):
    trial = str((flow.get('variables') or {}).get('货号') or '').strip()
    path = flow.get('listingSheet')
    needs_attributes = any(b.get('action') in JST_ATTRIBUTE_ACTIONS for b in flow.get('blocks', []))
    image_columns = list(dict.fromkeys(JST_IMAGE_ACTIONS[b['action']][0] for b in flow.get('blocks', [])
                                       if b.get('action') in JST_IMAGE_ACTIONS))
    needs_skus = any(b.get('action') in JST_SKU_ACTIONS for b in flow.get('blocks', []))
    actions = {b.get('action') for b in flow.get('blocks', [])}
    row = read_listing_row(path, trial, with_attributes=needs_attributes, image_columns=image_columns, with_skus=needs_skus,
                           cup_mappings=(flow.get('cupMappings') or []) if 'jst_cups' in actions else None)
    if 'jst_freight' in actions:
        freight = flow.get('freight') or []
        if not freight or [f['name'] for f in freight] != flow.get('douyinShops'):
            raise RuntimeError('请检查运费模板与画布勾选店铺')
        row['sku']['freight'] = freight
    if any(b.get('action') == 'jst_sku_details' for b in flow.get('blocks', [])):
        for record in row['sku']['records']:
            if not re.fullmatch(r'[0-9]+(?:\.[0-9]{1,2})?', record['价格']) or not re.search('[1-9]', record['价格']):
                raise RuntimeError('价格无效，请检查商家编码：' + record['商家编码'])
    lock = dict(row, path=path, trial=trial, shops=flow.get('douyinShops') or [])
    if start and flow.get('listingLock') != lock:
        raise RuntimeError('上架表、试运行货号、店铺或锁定商品已改变，不可续跑，请核对后重新执行')
    VARS.update({'数据行': str(row['row']), '商品编码': row['code'], '商品编号': row['code'],
                 '货号': row['code'], '商品标题': row['商品标题'], '导购短标题': row['导购短标题']})
    emit({'type': 'listing_locked', 'lock': lock})
    return row


def run_listing_row(p):
    return '抖音表第 %s 行 · %s' % (VARS['数据行'], VARS['商品编码'])


def run_excel_open(p):
    import astronverse.excel as xl
    from astronverse.excel.excel import Excel

    excel = Excel.open_excel(
        file_path=p["file_path"],
        default_application=xl.ApplicationType.DEFAULT,
        visible_flag=bool(p.get("visible", True)),
    )
    handle = (p.get("handle") or "default").strip()
    EXCEL_HANDLES[handle] = excel
    return "已打开工作簿: %s (句柄 %s)" % (p["file_path"], handle)


def run_excel_read(p):
    import astronverse.excel as xl
    from astronverse.excel.excel import Excel

    range_map = {
        "cell": xl.ReadRangeType.CELL,
        "row": xl.ReadRangeType.ROW,
        "column": xl.ReadRangeType.COLUMN,
        "area": xl.ReadRangeType.AREA,
        "all": xl.ReadRangeType.ALL,
    }
    range_type = range_map.get((p.get("range") or "cell").lower())
    if range_type is None:
        raise RuntimeError("未知的读取范围: %s" % p.get("range"))
    content = Excel.read_excel(
        excel=_excel_handle(p),
        sheet_name=p.get("sheet") or "",
        read_range=range_type,
        cell=p.get("cell") or "",
        row=p.get("row") or 1,
        column=p.get("col") or "",
        start_col=p.get("start_col") or "",
        end_col=p.get("end_col") or "",
        start_row=p.get("start_row") or 1,
        end_row=p.get("end_row") or 1,
    )
    text = json.dumps(content, ensure_ascii=False)
    return text[:4000] + ("...(截断)" if len(text) > 4000 else "")


def run_excel_write(p):
    import astronverse.excel as xl
    from astronverse.excel.excel import Excel

    range_map = {
        "cell": xl.EditRangeType.CELL,
        "row": xl.EditRangeType.ROW,
        "column": xl.EditRangeType.COLUMN,
        "area": xl.EditRangeType.AREA,
    }
    range_type = range_map.get((p.get("range") or "cell").lower())
    if range_type is None:
        raise RuntimeError("未知的写入范围: %s" % p.get("range"))
    Excel.edit_excel(
        excel=_excel_handle(p),
        edit_range=range_type,
        sheet_name=p.get("sheet") or "",
        start_col=p.get("start_col") or "A",
        start_row=p.get("start_row") or 1,
        value=p.get("value") if p.get("value") is not None else "",
        edit_type=xl.EditType.APPEND if p.get("append") else xl.EditType.OVERWRITE,
    )
    return "已写入工作表"


def run_excel_save(p):
    import astronverse.excel as xl
    from astronverse.excel.excel import Excel

    handle = (p.get("handle") or "default").strip()
    excel = _excel_handle(p)
    Excel.save_excel(excel=excel, save_type=xl.SaveType.SAVE, close_flag=False)
    if p.get("close"):
        Excel.close_excel(excel=excel)
        EXCEL_HANDLES.pop(handle, None)
        return "已保存并关闭工作簿"
    return "已保存工作簿"


# ---------------- 数据处理 (JSON 列表固定动作) ----------------

def _parse_list(value):
    """把参数解析成列表: JSON 列表优先(兼容截断标记), 否则按行拆分纯文本。"""
    text = "" if value is None else str(value).strip()
    if not text:
        return []
    if text.startswith("["):
        try:
            data = json.loads(text)
            return list(data) if isinstance(data, list) else [data]
        except Exception:
            pass
    return [line for line in text.splitlines() if line.strip()]


def _row_cell(row, col):
    """取行内第 col 列(1 起); 行可以是列表或字典。"""
    if isinstance(row, dict):
        keys = list(row.keys())
        return row.get(keys[col - 1]) if 1 <= col <= len(keys) else None
    if isinstance(row, (list, tuple)):
        return row[col - 1] if 1 <= col <= len(row) else None
    return row if col == 1 else None


def _cell_text(cell):
    return "" if cell is None else str(cell)


def run_list_unique(p):
    items = _parse_list(p.get("source"))
    seen = set()
    out = []
    for item in items:
        key = json.dumps(item, ensure_ascii=False, sort_keys=True) if isinstance(item, (dict, list)) else str(item)
        if key in seen:
            continue
        seen.add(key)
        out.append(item)
    return json.dumps(out, ensure_ascii=False)


def run_list_count(p):
    return str(len(_parse_list(p.get("source"))))


def run_list_extract_col(p):
    rows = _parse_list(p.get("source"))
    col = int(float(p.get("col") or 1))
    out = []
    for row in rows:
        cell = _row_cell(row, col)
        if cell is not None:
            out.append(cell)
    return json.dumps(out, ensure_ascii=False)


def _match_cell(cell_text, op, value):
    if op in ("contains",):
        return value in cell_text
    if op in ("!=", "not_equal"):
        return cell_text != value
    return cell_text == value


def run_list_filter(p):
    rows = _parse_list(p.get("source"))
    col = int(float(p.get("col") or 1))
    op = (p.get("op") or "==").lower()
    value = _cell_text(p.get("value"))
    out = [row for row in rows if _match_cell(_cell_text(_row_cell(row, col)), op, value)]
    return json.dumps(out, ensure_ascii=False)


def run_list_index(p):
    items = _parse_list(p.get("source"))
    if not items:
        return ""
    idx = int(float(p.get("index") or 1))
    pos = idx - 1 if idx > 0 else len(items) + idx
    if pos < 0 or pos >= len(items):
        raise RuntimeError("序号 %d 超出列表范围(共 %d 项)" % (idx, len(items)))
    item = items[pos]
    return json.dumps(item, ensure_ascii=False) if isinstance(item, (dict, list)) else _cell_text(item)


def run_list_lookup(p):
    rows = _parse_list(p.get("source"))
    conds = []
    for prefix in ("cond1", "cond2"):
        raw_col = _cell_text(p.get(prefix + "_col")).strip()
        if not raw_col:
            continue
        conds.append((int(float(raw_col)), (p.get(prefix + "_op") or "==").lower(), _cell_text(p.get(prefix + "_val"))))
    if not conds:
        raise RuntimeError("请至少填写一个条件列号")
    for row in rows:
        if all(_match_cell(_cell_text(_row_cell(row, col)), op, val) for col, op, val in conds):
            raw_out = _cell_text(p.get("out_col")).strip()
            if raw_out:
                cell = _row_cell(row, int(float(raw_out)))
            elif isinstance(row, dict):
                cell = list(row.values())[-1] if row else None
            elif isinstance(row, (list, tuple)):
                cell = row[-1] if row else None
            else:
                cell = row
            return _cell_text(cell)
    emit({"type": "log", "kind": "warn", "text": "查找行取值: 未找到匹配行, 输出空文本"})
    return ""


def run_text_split(p):
    text = "" if p.get("source") is None else str(p.get("source"))
    by = (p.get("by") or "newline").lower()
    if by == "comma":
        parts = text.replace("，", ",").split(",")
    elif by == "custom":
        sep = _cell_text(p.get("sep"))
        if not sep:
            raise RuntimeError("自定义分隔方式必须填写分隔符")
        parts = text.split(sep)
    else:
        parts = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    if not p.get("keep_blank"):
        parts = [part.strip() for part in parts]
        parts = [part for part in parts if part]
    return json.dumps(parts, ensure_ascii=False)


# ---------------- 商品数据表 (应用内数据库, 替代外部 Excel, 表头随数据走) ----------------
_PRODUCT_DATA_CACHE = {"path": None, "mtime": 0, "data": None}


def _product_data_path():
    configured = (os.environ.get("AE_PRODUCT_DATA") or "").strip()
    if configured:
        return configured
    return os.path.join(DATA_DIR, "auto-publish", "action-editor-product-data.json")


def _load_product_data():
    path = _product_data_path()
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        raise RuntimeError("商品数据表不存在, 请先在「上架AUTO - 商品队列」上传 Excel 完成同步")
    if _PRODUCT_DATA_CACHE["data"] is not None and _PRODUCT_DATA_CACHE["path"] == path and _PRODUCT_DATA_CACHE["mtime"] == mtime:
        return _PRODUCT_DATA_CACHE["data"]
    with open(path, "r", encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, dict) or not isinstance(data.get("products"), dict):
        raise RuntimeError("商品数据表格式不正确, 请重新在「商品队列」上传同步")
    _PRODUCT_DATA_CACHE.update({"path": path, "mtime": mtime, "data": data})
    return data


def _find_product(p):
    product_no = (p.get("product_no") or "").strip()
    if not product_no:
        raise RuntimeError("请填写货号(可写 {{var:货号}})")
    products = _load_product_data().get("products") or {}
    key = product_no.upper()
    if key in products:
        return products[key]
    for candidate, product in products.items():
        if candidate.upper() == key:
            return product
    raise RuntimeError("商品数据表中找不到货号「%s」" % product_no)


def run_data_read_product(p):
    product = _find_product(p)
    return json.dumps(product.get("fields") or {}, ensure_ascii=False)


def run_data_read_skus(p):
    product = _find_product(p)
    return json.dumps(product.get("skuRows") or [], ensure_ascii=False)


def run_data_get_field(p):
    source = _cell_text(p.get("source")).strip()
    field = (p.get("field") or "").strip()
    if not field:
        raise RuntimeError("请填写要取的列名(可点「选列名」从当前商品数据表里挑)")
    if not source:
        raise RuntimeError("请填写数据来源(可写 {{last}} 引用上一步输出)")
    # 勾选「同时保存为变量」时, 变量名留空自动用列名, 省得再拖设置变量
    var_name = (p.get("var_name") or "").strip()
    if _truthy(p.get("save_var")) and not var_name:
        var_name = field
    try:
        data = json.loads(source)
    except Exception:
        raise RuntimeError("数据来源不是有效的 JSON, 请接在「读取商品数据」或「读取SKU列表」之后")
    if isinstance(data, dict):
        if field not in data:
            raise RuntimeError("数据中没有列「%s」, 可用列: %s" % (field, "、".join(list(data.keys())[:15])))
        result = _cell_text(data.get(field))
    elif isinstance(data, list):
        out = []
        found = False
        for row in data:
            if isinstance(row, dict):
                if field in row:
                    found = True
                    out.append(_cell_text(row.get(field)))
                elif isinstance(row.get("fields"), dict) and field in row["fields"]:
                    found = True
                    out.append(_cell_text(row["fields"].get(field)))
        if not found:
            sample = next((row for row in data if isinstance(row, dict)), None)
            available = list(sample.keys())[:15] if sample else []
            raise RuntimeError("数据中没有列「%s」, 可用列: %s" % (field, "、".join(str(k) for k in available)))
        result = json.dumps(out, ensure_ascii=False)
    else:
        raise RuntimeError("数据来源必须是对象或列表")
    if var_name:
        VARS[var_name] = "" if result is None else str(result)
    return result


def run_data_dedup(p):
    """列表去重: 把 JSON 列表里的重复项去掉(保持原有顺序), SKU 颜色/尺码去重用"""
    source = _cell_text(p.get("source")).strip()
    if not source:
        raise RuntimeError("请填写数据来源(可写 {{last}} 引用上一步输出)")
    try:
        data = json.loads(source)
    except Exception:
        raise RuntimeError("数据来源不是有效的 JSON 列表, 请接在「取字段值」之后")
    if not isinstance(data, list):
        raise RuntimeError("「列表去重」的数据来源必须是 JSON 列表")
    seen = set()
    out = []
    for item in data:
        if isinstance(item, (dict, list)):
            key = json.dumps(item, ensure_ascii=False, sort_keys=True)
        else:
            key = _cell_text(item).strip()
        if key and key not in seen:
            seen.add(key)
            out.append(item)
    return json.dumps(out, ensure_ascii=False)


def run_file_find(p):
    """在文件夹里按文件名关键字找图片, 返回第一个匹配的完整路径(按文件名排序)"""
    folder = _cell_text(p.get("folder")).strip()
    contains = _cell_text(p.get("contains")).strip()
    if not folder:
        raise RuntimeError("请填写文件夹路径(可写 {{var:SKU图目录}} 或从「取字段值」来)")
    folder = os.path.abspath(os.path.expandvars(folder))
    if not os.path.isdir(folder):
        raise RuntimeError("文件夹不存在: %s" % folder)
    if not contains:
        raise RuntimeError("请填写文件名包含的关键字(如 {{var:颜色}})")
    exts = (".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp")
    try:
        names = sorted(os.listdir(folder))
    except OSError as exc:
        raise RuntimeError("读取文件夹失败: %s (%s)" % (folder, exc))
    for name in names:
        full = os.path.join(folder, name)
        if not os.path.isfile(full):
            continue
        if os.path.splitext(name)[1].lower() not in exts:
            continue
        if contains in name:
            return full
    raise RuntimeError("在文件夹 %s 里找不到文件名包含「%s」的图片" % (folder, contains))


# ---------------- 网页自动化 (DrissionPage / CDP) ----------------

WEB_HANDLES = {}
WEB_PORTS = {}

BROWSER_CANDIDATES = {
    "chrome": [
        os.path.join(os.path.expandvars("%LOCALAPPDATA%"), "Google\\Chrome\\Application\\chrome.exe"),
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    ],
    "edge": [
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ],
}


def _find_browser(name):
    name = (name or "auto").lower()
    order = ["chrome", "edge"] if name == "auto" else [name]
    for key in order:
        for candidate in BROWSER_CANDIDATES.get(key, []):
            if os.path.exists(candidate):
                return candidate
    raise RuntimeError("未找到浏览器, 请填写浏览器路径或安装 Chrome/Edge")


def _web_page(p):
    handle = (p.get("handle") or "default").strip()
    if handle not in WEB_HANDLES:
        raise RuntimeError("网页句柄「%s」未打开, 请先执行「打开网页」或「附加已打开网页」" % handle)
    page = WEB_HANDLES[handle]
    try:
        _ = page.browser  # 探测连接是否还活着
    except Exception:
        WEB_HANDLES.pop(handle, None)
        raise RuntimeError("网页句柄「%s」的浏览器连接已断开" % handle)
    # 只对本次动作定位子页面，找不到时不能退回到主页面。
    frame_css = (p.get('frame_css') or '').strip()
    if frame_css:
        deadline = time.monotonic() + _web_timeout(p)
        while time.monotonic() < deadline:
            frames = _visible_matches(page, 'css:' + frame_css)
            if len(frames) > 1:
                raise RuntimeError('匹配到多个可见子页面，请缩小定位范围')
            if frames:
                frame = frames[0]
                if not hasattr(frame, 'frame_ele'):
                    raise RuntimeError('子页面定位必须指向 iframe')
                if frame.url and frame.url != 'about:blank':
                    return frame
            time.sleep(0.15)
        raise RuntimeError('未找到已加载的可见子页面：' + frame_css)
    return page


def _web_timeout(p, default=10):
    try:
        return max(1, int(float(p.get("timeout") or default)))
    except (TypeError, ValueError):
        return default


def _web_selector(p):
    by = (p.get("by") or "css").lower()
    value = (p.get("selector") or "").strip()
    if not value:
        raise RuntimeError("请填写元素选择器")
    if by == "css":
        return value if value.startswith("css:") else "css:" + value
    if by == "xpath":
        return value if value.startswith("xpath:") else "xpath:" + value
    if by == "text":
        return value if value.startswith("@@") else "@@%s@@" % value
    raise RuntimeError("不支持的定位方式: %s (可选 css/xpath/text)" % by)


def run_web_open(p):
    from DrissionPage import ChromiumOptions, ChromiumPage

    url = (p.get("url") or "").strip()
    if url and not url.startswith(("http://", "https://", "file://")):
        url = "https://" + url
    co = ChromiumOptions()
    co.set_browser_path(_find_browser(p.get("browser")))
    profile = (p.get("user_profile") or "").strip()
    if profile:
        co.set_user_data_path(os.path.abspath(os.path.expandvars(profile)))
    else:
        co.set_user_data_path(os.path.join(DATA_DIR, "runtime", "rpa-browser"))
    co.set_local_port(RPA_DEBUG_PORT)
    page = ChromiumPage(co)
    if url:
        page.get(url)
    handle = (p.get("handle") or "default").strip()
    WEB_HANDLES[handle] = page
    return "已打开网页: %s (标题: %s)" % (page.url, page.title)


def run_web_attach(p):
    from DrissionPage import ChromiumOptions, ChromiumPage

    try:
        port = int(p.get("port") or RPA_DEBUG_PORT)
    except (TypeError, ValueError):
        raise RuntimeError("调试端口必须是数字, 当前为: %s" % p.get("port"))
    try:
        page = ChromiumPage(ChromiumOptions().set_address("127.0.0.1:%d" % port).existing_only())
    except Exception:
        raise RuntimeError("无法连接 127.0.0.1:%d, 请确认浏览器已用 --remote-debugging-port=%d 启动" % (port, port))
    handle = (p.get("handle") or "default").strip()
    WEB_HANDLES[handle] = page
    WEB_PORTS[handle] = port
    hwnd, title = _browser_hwnd_by_port(port)
    if hwnd:
        _remember_target(hwnd, title or "浏览器窗口")
    return "已附加浏览器 (127.0.0.1:%d), 标签页数 %d" % (port, page.tabs_count)


def _truthy(v):
    return v is True or (isinstance(v, (str, int)) and str(v).strip().lower() in ("1", "true", "on", "yes", "是"))


def _maximize_browser_window(port):
    import win32con
    import win32gui

    hwnd, title = _browser_hwnd_by_port(port)
    if not hwnd:
        return ""
    if win32gui.IsIconic(hwnd):
        win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
        time.sleep(0.3)
    win32gui.ShowWindow(hwnd, win32con.SW_MAXIMIZE)
    time.sleep(0.3)
    if not force_focus(hwnd):
        raise RuntimeError("窗口最大化后置前失败")
    _remember_target(hwnd, title or "浏览器窗口")
    return title or ""


def run_web_select_page(p, *, unique=False):
    page = _web_page(p)
    match_by = (p.get("match_by") or "url").strip().lower()
    keyword = (p.get("keyword") or "").strip()
    if not keyword:
        raise RuntimeError("请填写匹配关键字")
    target = None
    for tab in page.browser.get_tabs():
        try:
            haystack = tab.url if match_by == "url" else tab.title
        except Exception:
            continue
        if keyword in (haystack or ""):
            if unique and target is not None:
                raise RuntimeError('有多个页面匹配「%s」，为防止误点，请先关闭重复页面' % keyword)
            target = tab
            if not unique:
                break
    if target is None:
        raise RuntimeError("未找到%s包含「%s」的页面/窗口" % (("URL" if match_by == "url" else "标题"), keyword))
    handle = (p.get("handle") or "default").strip()
    WEB_HANDLES[handle] = target
    msg = "已切换页面: %s (标题: %s)" % (target.url, target.title)
    if _truthy(p.get("maximize")):
        # 窗口最大化/置前交给应用主进程: 按页面URL找到真正装着该标签页的
        # 应用窗口(App内可能同时开多个店铺窗口, 按端口反查会错打到主窗口)
        emit({"type": "window_focus_request", "keyword": target.url or target.title or "", "maximize": True})
        time.sleep(0.6)
        msg += " | 窗口最大化/置前指令已发送"
    return msg


def _resume_click_page(previous, params):
    """只恢复同句柄最近的选页，不重放导航或已完成的业务动作。"""
    handle = (params.get('handle') or 'default').strip()
    for block in reversed(previous):
        action = block.get('action')
        if action not in ('web_attach', 'web_open', 'web_select_page'):
            continue
        config = {k: substitute(v, None, None) for k, v in (block.get('params') or {}).items()}
        if (config.get('handle') or 'default').strip() != handle:
            continue
        if action == 'web_select_page':
            config['maximize'] = False
            msg = run_web_select_page(config, unique=True)
            emit({'type': 'log', 'kind': 'ok', 'text': '续跑恢复选页：' + msg})
        break


class ClickUnconfirmed(RuntimeError):
    """已尝试发送点击，自动重试可能造成重复提交。"""


_CLICK_READY = """
const e = this;
if (!e.isConnected || !e.getClientRects().length || getComputedStyle(e).visibility !== 'visible') return '不可见';
if (e.closest(':disabled,[aria-disabled="true"],.disabled,[inert]')) return '处于禁用状态';
e.scrollIntoView({block:'nearest', inline:'nearest', behavior:'instant'});
const r = e.getBoundingClientRect();
const hit = document.elementFromPoint(r.left+r.width/2, r.top+r.height/2);
if (!hit || !e.contains(hit)) return '被遮挡或不可点击';
return 'ready';
"""

_WATCH_CLICK = """
const el = this;
const type = arguments[0];
window.__aeClickObserved = false;
const listener = event => { window.__aeClickObserved = event.composedPath().includes(el); };
window.addEventListener(type, listener, {once:true, capture:true});
setTimeout(() => window.removeEventListener(type, listener, true), 3000);
"""


def _visible_matches(page, selector):
    return [el for el in page.eles(selector, timeout=0) if el.states.is_displayed]


def _confirm_click(page, selector, mode, expected, old_url, timeout):
    deadline = time.monotonic() + timeout
    stable_since = None
    while True:
        try:
            changed = bool(page.url and page.url != old_url)
            observed = page.run_js('return window.__aeClickObserved === true')
            if observed or changed:
                if mode == 'event':
                    return '已检测到页面跳转' if changed else '已确认目标收到点击事件（未检查页面结果）'
                if mode == 'url' and changed:
                    return '已确认网址变化'
                if mode == 'visible' and _visible_matches(page, expected):
                    return '已确认结果元素出现'
                if mode == 'gone':
                    if not _visible_matches(page, selector):
                        if stable_since is None:
                            stable_since = time.monotonic()
                        elif time.monotonic() - stable_since >= 0.35:
                            return '已确认目标消失'
                    else:
                        stable_since = None
        except Exception:
            # 页面切换期间读不到 DOM 不代表已消失。
            stable_since = None
        if time.monotonic() >= deadline:
            reason = {'gone': '目标未消失', 'url': '网址未变化', 'visible': '结果元素未出现',
                      'event': '未观察到目标点击事件'}[mode]
            raise RuntimeError('点击结果未确认：' + reason)
        time.sleep(0.12)


def run_web_click(p, *, check_before_click=None):
    page = _web_page(p)
    selector = _web_selector(p)
    timeout = _web_timeout(p)
    # 兼容已捕捉的旧抖店按钮：原选择器包含易变层级，或匹配所有主按钮。
    legacy_confirm = (p.get('__elemName__') in ('按钮「确认信息，继续生成」', '文字「确认信息，继续生成」')
                      and re.match(r'^https://fxg\.jinritemai\.com/ffa/g/create(?:[/?#]|$)', page.url or ''))
    if legacy_confirm:
        selector = "xpath://*[self::button or @role='button'][translate(normalize-space(.),' ，,','')='确认信息继续生成']"
    mode = p.get('verify_click') or 'auto'
    if mode == 'auto':
        mode = 'gone' if legacy_confirm else 'event'
    # 部分下拉框在 mousedown 时就卸载清空按钮，收不到 click。
    event_type = 'click'
    if mode == 'press_gone':
        event_type, mode = 'mousedown', 'gone'
    if mode not in ('event', 'visible', 'gone', 'url'):
        raise RuntimeError('不支持的点击验证方式')
    expected = ''
    if mode == 'visible':
        expected = _web_selector({'selector': p.get('verify_css'), 'by': 'css'})
        if _visible_matches(page, expected):
            raise RuntimeError('结果元素在点击前已可见，请更换验证条件，本次未点击')
    deadline = time.monotonic() + timeout
    reason = '未找到元素'
    found = False
    soft_ok = _truthy(p.get('not_found_ok'))
    while time.monotonic() < deadline:
        try:
            matches = _visible_matches(page, selector)
            if not matches:
                time.sleep(0.15)
                continue
            found = True
            if len(matches) > 1 and (legacy_confirm or not soft_ok):
                raise RuntimeError('匹配到 %d 个可见元素，请缩小定位范围，未点击' % len(matches))
            ele = matches[0]
            reason = ele.run_js(_CLICK_READY)
            if reason != 'ready':
                time.sleep(0.15)
                continue
            if check_before_click:
                check_before_click(page)
            old_url = page.url
            ele.run_js(_WATCH_CLICK, event_type)
        except Exception as exc:
            if _web_retryable(exc):
                time.sleep(0.15)
                continue
            raise RuntimeError(_ele_label(p) + _web_err_text(exc) + _web_fail_shot(page, 'web_click')) from exc
        try:
            if not ele.click():
                raise RuntimeError('浏览器未完成点击')
            return _confirm_click(page, selector, mode, expected, old_url, timeout)
        except Exception as exc:
            raise ClickUnconfirmed(_ele_label(p) + _web_err_text(exc) + '，已停止自动重试，请核对页面'
                                   + _web_fail_shot(page, 'web_click')) from exc
    if soft_ok and not found and not legacy_confirm:
        return "未找到元素(已按设置不报错, 循环可据此退出)"
    raise RuntimeError(_ele_label(p) + '等待 %d 秒后%s，未点击' % (timeout, reason) + _web_fail_shot(page, 'web_click'))


_JST_SHOPS = """
// 只处理当前弹窗的授权店铺组；不触及全选、只看未铺货或确定按钮。
const wanted = new Set(JSON.parse(arguments[0]));
const changed = new Set(JSON.parse(arguments[1]));
const visible = e => e.getClientRects().length && getComputedStyle(e).visibility === 'visible';
const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(d =>
  visible(d) && d.querySelector('.ant-modal-title')?.textContent.trim() === '上架到店铺');
if (dialogs.length !== 1) return {wait:'未找到唯一的「上架到店铺」弹窗'};
const d = dialogs[0];
const active = [...d.querySelectorAll('[class*="-platform-choose-list-index-isActive"]')].filter(visible);
if (active.length !== 1 || ![...active[0].querySelectorAll('div')].some(e => e.textContent.trim() === '抖音'))
  return {wait:'未确认当前平台为抖音'};
const groups = [...d.querySelectorAll('.ant-checkbox-group[class*="-storeList"]')].filter(visible);
if (groups.length !== 1 || d.querySelector('.ant-spin-spinning')) return {wait:'等待授权店铺列表加载'};
const shops = new Map();
for (const label of groups[0].querySelectorAll('label.ant-checkbox-wrapper')) {
  if (!visible(label)) continue;
  const name = label.querySelector('[class*="-store-index-name"]')?.textContent.trim();
  const box = label.querySelector('input[type="checkbox"]');
  if (!name || !box) return {wait:'店铺名称或复选框不完整'};
  if (shops.has(name)) return {error:'存在同名授权店铺：' + name};
  shops.set(name, box);
}
const missing = [...wanted].filter(n => !shops.has(n));
if (missing.length) return {wait:'授权列表未找到：' + missing.join('、')};
const checked = [...shops].filter(([,box]) => box.checked).map(([n]) => n);
const count = d.querySelector('.ant-modal-footer strong')?.textContent.trim();
if (count !== String(checked.length)) return {wait:'弹窗已选总数与抖音可见店铺不符，请检查其他平台或筛选条件'};
const changes = [...shops].filter(([name,box]) => wanted.has(name) !== box.checked);
for (const [name,box] of changes) {
  if (box.matches(':disabled') || box.closest('.ant-checkbox-wrapper-disabled,[aria-disabled="true"]'))
    return {error:'店铺不可勾选：' + name};
}
if (!changes.length) return {done:true};
if (arguments[2]) return {error:'勾选的店铺与画布不一致，未点确定'};
// 每次仅改一项，下一次重新读取 React 渲染后的勾选状态；优先取消多选项。
const [name,box] = changes.find(([,b]) => b.checked) || changes[0];
if (!changed.has(name)) box.click();
return {pending:name};
"""


def run_web_jst_shops(p):
    names = p.get('_douyin_shops')
    if (not isinstance(names, list) or not 1 <= len(names) <= 20
            or any(not isinstance(n, str) or not n.strip() for n in names)
            or len(set(names)) != len(names)):
        raise RuntimeError('请在画布选择 1 至 20 家名称不重复的抖音店铺')
    page = _web_page(p)
    payload = json.dumps(names, ensure_ascii=False)
    deadline = time.monotonic() + _web_timeout(p, 20)
    changed = set()
    stable_since = None
    reason = '等待聚水潭店铺列表'
    while time.monotonic() < deadline:
        state = page.run_js(_JST_SHOPS, payload, json.dumps(sorted(changed), ensure_ascii=False))
        if not isinstance(state, dict):
            raise RuntimeError('读取聚水潭店铺列表失败')
        if state.get('error'):
            raise RuntimeError(state['error'])
        if state.get('done'):
            if stable_since is None:
                stable_since = time.monotonic()
            elif time.monotonic() - stable_since >= 0.4:
                return '已核对 %d 家抖音店铺：%s（未点确定）' % (len(names), '、'.join(names))
        else:
            stable_since = None
            reason = state.get('wait') or '店铺勾选未生效，请核对：' + state['pending']
            if state.get('pending'):
                changed.add(state['pending'])
        time.sleep(0.15)
    raise RuntimeError(reason)


def run_web_jst_confirm(p):
    names = p.get('_douyin_shops')
    if not names:
        raise RuntimeError('请先在本次运行中完成「聚水潭 · 勾选画布店铺」，不能单独续跑确定步骤')

    def verify(page):
        state = page.run_js(_JST_SHOPS, json.dumps(names, ensure_ascii=False), '[]', True)
        if not isinstance(state, dict) or not state.get('done'):
            raise RuntimeError('抖音平台或已选店铺与画布不一致，未点确定')

    selector = ("//*[@role='dialog'][.//*[@class='ant-modal-title' and normalize-space(.)='上架到店铺']]"
                "//*[contains(concat(' ',normalize-space(@class),' '),' ant-modal-footer ')]"
                "//button[translate(normalize-space(.),' ','')='确定']")
    return run_web_click(dict(p, by='xpath', selector=selector, verify_click='gone',
                              not_found_ok=False, __elemName__='上架到店铺 · 确定'), check_before_click=verify)


_JST_BRAND_STEP = """
const shops = JSON.parse(arguments[0]), shop = arguments[1], phase = arguments[2];
const visible = e => e && e.getClientRects().length && getComputedStyle(e).visibility === 'visible';
const form = document.querySelector('#goodsReleaseDrawer.ant-drawer-open #douyin');
const root = form?.querySelector('#douyin_brandList');
if (!visible(root) || root.querySelector('.ant-spin-spinning')) return {wait:'等待品牌列表加载'};
const rows = [...root.querySelectorAll('[class*="-freight-item-index-row"]')].filter(visible);
const names = rows.map(r => r.querySelector('[class*="-freight-item-index-name"]')?.textContent.trim());
if (names.length !== shops.length || !shops.every(s => names.includes(s)))
  return {wait:'发布页的品牌店铺与画布不一致'};
const row = rows[names.indexOf(shop)];
const fields = row.querySelectorAll('input[role=combobox]');
if (fields.length !== 1) return {wait:'无法唯一定位品牌框'};
const input = fields[0], select = input.closest('.ant-select');
const trigger = select?.querySelector('.ant-select-selector');
if (!visible(trigger)) return {wait:'品牌选择框不可见'};
const expanded = input.getAttribute('aria-expanded') === 'true';
if (phase === 'check') {
  const picked = select.querySelector('.ant-select-selection-item');
  const label = picked?.querySelector('[class*="-branListSelectItem"]') || picked;
  const title = label?.getAttribute('title')?.trim();
  const text = label?.textContent.trim();
  if (expanded || !picked || ![title,text,text?.replace(/已授权$/, '').trim()].includes(arguments[3]))
    return {wait:'首个品牌未选中或回读不一致'};
  return {ok:true};
}
if (input.disabled || select.classList.contains('ant-select-disabled')) return {error:'品牌框已禁用'};
if (phase === 'open') {
  if (!expanded) {
    trigger.scrollIntoView({block:'nearest'});
    for (const type of ['mousedown','mouseup','click'])
      trigger.dispatchEvent(new MouseEvent(type,{bubbles:true,cancelable:true,button:0,view:window}));
  }
  return {ok:true};
}
const list = document.getElementById(input.getAttribute('aria-controls') || input.getAttribute('aria-owns'));
const popup = list?.closest('.ant-select-dropdown');
if (!expanded || !visible(popup) || popup.classList.contains('ant-select-dropdown-hidden') ||
    popup.querySelector('.ant-spin-spinning')) return {wait:'等待当前店铺的品牌下拉框'};
const holder = popup.querySelector('.rc-virtual-list-holder');
if (holder && holder.scrollTop > 0) { holder.scrollTop = 0; return {wait:'等待列表返回首项'}; }
const first = popup.querySelector('.ant-select-item-option');
if (!visible(first)) return {wait:'没有品牌选项'};
if (first.matches('.ant-select-item-option-disabled,[aria-disabled=true]')) return {error:'首个品牌不可选'};
const name = (first.getAttribute('brandname') || first.querySelector('[class*="-branListSelectItem"]')?.textContent || first.textContent).trim();
if (!name) return {wait:'首个品牌名称为空'};
first.click();
return {ok:true, name};
"""


def run_web_jst_brands(p):
    shops = p.get('_douyin_shops')
    if not shops or len(set(shops)) != len(shops):
        raise RuntimeError('画布未选择店铺或店名重复')
    page = _web_page(p)
    payload = json.dumps(shops, ensure_ascii=False)
    selected = {}

    def step(shop, phase, expected=''):
        deadline = time.monotonic() + _web_timeout(p, 20)
        while True:
            result = page.run_js(_JST_BRAND_STEP, payload, shop, phase, expected)
            if result.get('ok'):
                return result.get('name')
            if result.get('error') or time.monotonic() >= deadline:
                raise RuntimeError('「%s」%s' % (shop, result.get('error') or result['wait']))
            time.sleep(0.15)

    for shop in shops:
        step(shop, 'open')
        selected[shop] = step(shop, 'choose')
        step(shop, 'check', selected[shop])
    for shop, brand in selected.items():
        step(shop, 'check', brand)
    return '已核对 %d 家店铺品牌：' % len(shops) + '；'.join('%s：%s' % item for item in selected.items())


def run_jst_attribute(p):
    name, values = p['_attribute'], p['_attributes']
    value = values[name]
    if not value:
        return name + '：表格为空，未修改'
    fields = value if name == '其他属性' else {name: value}
    page = _web_page(p)
    timeout = _web_timeout(p, 10)
    with open(os.path.join(os.path.dirname(__file__), 'jst-category.js'), encoding='utf-8') as source:
        script = source.read()
    done, errors, created, skipped = [], [], [], []
    for field, text in fields.items():
        result = page.run_js(script, field, text, timeout, name == '其他属性', timeout=timeout + 5)
        if not isinstance(result, dict):
            raise RuntimeError('无法核对属性：' + field)
        if result.get('created'):
            created.append(field + '：' + result['created'])
        if result.get('skipped'):
            skipped.append(field + '：' + result['skipped'])
        if result.get('error'):
            errors.append(field + '：' + result['error'])
        elif not result.get('skipped'):
            done.append(field)
    notes = []
    if created:
        notes.append('已新建 ' + '；'.join(created))
    if skipped:
        notes.append('已跳过：' + '；'.join(skipped))
    for note in notes:
        emit({'type':'log', 'kind':'info', 'text':note})
    if errors:
        raise RuntimeError('未完成 ' + '；'.join(errors) + '。已核对 %d 项' % len(done))
    return '；'.join(notes + ['已核对 %d 项：%s' % (len(done), '、'.join(done))])


def workbook_snapshot(path):
    # WPS 退出后可能留下 ~$ 文件。只检查工作簿本身，允许短暂的后台扫描结束。
    if os.name != 'nt':
        return path.read_bytes()
    import ctypes
    from ctypes import wintypes
    import msvcrt
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    create.restype = wintypes.HANDLE
    for attempt in range(6):
        # GENERIC_READ | GENERIC_WRITE, 不共享，OPEN_EXISTING；不创建或截断文件。
        handle = create(str(path), 0xC0000000, 0, None, 3, 0, None)
        if handle != wintypes.HANDLE(-1).value:
            break
        error = ctypes.get_last_error()
        if error not in (32, 33):
            raise ctypes.WinError(error)
        if attempt == 5:
            raise RuntimeError('上架表格正在被其他程序占用，请关闭后重试')
        time.sleep(0.3)
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_BINARY | os.O_RDONLY)
    except OSError:
        kernel.CloseHandle(wintypes.HANDLE(handle))
        raise
    with os.fdopen(fd, 'rb') as stream:
        return stream.read()


def status_target(path, listing, shops):
    from openpyxl import load_workbook
    from openpyxl.utils import get_column_letter
    from pathlib import Path
    from io import BytesIO
    path = Path(path)
    if not shops or not all(shops):
        raise RuntimeError('商品状态回写缺少店铺名称')
    raw = workbook_snapshot(path)
    book = load_workbook(BytesIO(raw), read_only=True, data_only=False, keep_links=False)
    try:
        sheet = book['抖音']
        rows = sheet.iter_rows(max_row=listing['row'])
        for cells in rows:
            header = [str(c.value).strip() for c in cells]
            if '商品状态' in header:
                break
        else:
            raise RuntimeError('未找到商品状态列')
        code = '商品编码' if '商品编码' in header else '商品编号'
        if header.count(code) != 1 or header.count('商品状态') != 1:
            raise RuntimeError('商品编号或商品状态列不唯一')
        row = sheet[listing['row']]
        col = header.index('商品状态')
        if str(row[header.index(code)].value).strip() != listing['code']:
            raise RuntimeError('锁定行的商品编号已变化')
        if str(row[col].value or '').strip() or row[col].data_type == 'f':
            raise RuntimeError('商品状态已填写，停止重复发布')
        return dict(path=path, raw=raw, part=sheet._worksheet_path, row=listing['row'],
                    address=get_column_letter(col+1)+str(listing['row']), shops=shops)
    finally:
        book.close()


def write_status(target, value):
    # 仅替换目标工作表的一个单元格，保留其余工作表、公式缓存和宏。
    from io import BytesIO
    from zipfile import ZipFile
    from tempfile import NamedTemporaryFile
    from lxml import etree as xml
    from openpyxl import load_workbook
    from openpyxl.utils import column_index_from_string
    path, address = target['path'], target['address']
    ns = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
    def column(ref):
        return column_index_from_string(re.match('[A-Z]+', ref).group())
    with NamedTemporaryFile(dir=path.parent, suffix=path.suffix, delete=False) as tmp:
        name = tmp.name
    try:
        with ZipFile(BytesIO(target['raw'])) as src, ZipFile(name, 'w') as dst:
            for info in src.infolist():
                data = src.read(info)
                if info.filename == target['part']:
                    tree = xml.fromstring(data, xml.XMLParser(resolve_entities=False, no_network=True))
                    row = tree.find(f"{ns}sheetData/{ns}row[@r='{target['row']}']")
                    cell = row.find(f"{ns}c[@r='{address}']")
                    if cell is None:
                        cell = xml.Element(ns+'c', r=address)
                        pos = sum(column(c.get('r')) < column(address) for c in row.findall(ns+'c'))
                        row.insert(pos, cell)
                    for child in list(cell):
                        cell.remove(child)
                    cell.set('t', 'inlineStr')
                    xml.SubElement(xml.SubElement(cell, ns+'is'), ns+'t').text = value
                    data = xml.tostring(tree, encoding='UTF-8', xml_declaration=True)
                dst.writestr(info, data)
        book = load_workbook(name, read_only=True)
        try:
            if book['抖音'][address].value != value:
                raise RuntimeError('商品状态回读失败')
        finally:
            book.close()
        if workbook_snapshot(path) != target['raw']:
            raise RuntimeError('表格已变化或正在编辑')
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def record_receipt(target, receipt, finish=None, batch=False):
    total, success = receipt.get('total'), receipt.get('success')
    if receipt.get('timedOut'):
        summary, ok = '等待上架完成超时', False
    elif type(total) is int and total > 0 and type(success) is int and success >= 0:
        summary, ok = f'总数 {total}，成功 {success}', total == success
    else:
        raise RuntimeError('无法识别发布回执，未写入商品状态')
    status = '已上架' if ok else '上架超时'
    value = f"{status} {time.strftime('%Y-%m-%d %H:%M:%S')} {'、'.join(target['shops'])}"
    try:
        write_status(target, value)
    except Exception as exc:
        raise RuntimeError(f"{summary}，抖音表 {target['address']} 回写失败：{exc}。请手动补记「{value}」，不要重复发布") from exc
    message = f"{summary}，抖音表 {target['address']} 已写入：{value}"
    if finish and not receipt.get('timedOut'):
        try:
            message += '；' + finish()
        except Exception as exc:
            raise RuntimeError(f'{message}；收尾未完成：{exc}，请手动核对，不要重复发布') from exc
    if not ok and not (batch and finish and not receipt.get('timedOut')):
        raise RuntimeError(message+'，请核对店铺，不要重复发布')
    return message


def run_jst_sku(p):
    action, sku = p['_sku_action'], p['_sku']
    colors, sizes = sku['colors'], sku['sizes']
    if action == 'jst_sku_rows':
        return f"已锁定 {len(sku['records'])} 条商家编码与价格，{len(colors)} 色、{len(sizes)} 码"
    page = _web_page(p)
    if action in JST_SERVICE_ACTIONS:
        timeout = _web_timeout(p, 120)
        publishing = action == 'jst_publish_draft'
        if publishing:
            target = status_target(p['_sheet'], p['_listing'], p['_shops'])
        payload = {k: sku.get(k, []) for k in ('freight', 'cups', 'sizes')}
        with open(os.path.join(os.path.dirname(__file__), 'jst-service.js'), encoding='utf-8') as src:
            script = src.read()
        result = page.run_js(script, p['_number'], action, json.dumps(payload, ensure_ascii=False),
                             timeout, timeout=(3 if publishing else 1)*timeout + 5)
        if publishing and isinstance(result, dict) and isinstance(result.get('receipt'), dict):
            receipt = result['receipt']

            def finish():
                answer = page.run_js(script, p['_number'], 'finish_receipt', json.dumps(receipt), 5, timeout=10)
                if not isinstance(answer, dict) or not answer.get('output'):
                    raise RuntimeError(answer.get('error', '回执未确认') if isinstance(answer, dict) else '没有返回确认结果')
                return answer['output']

            return record_receipt(target, receipt, finish, p.get('_batch', False))
        if not isinstance(result, dict) or not result.get('output'):
            raise RuntimeError(result.get('error', '服务设置未确认') if isinstance(result, dict) else '服务设置未返回结果')
        return result['output']
    if action == 'jst_sku_details':
        timeout = _web_timeout(p, 120)
        with open(os.path.join(os.path.dirname(__file__), 'jst-details.js'), encoding='utf-8') as src:
            result = page.run_js(src.read(), p['_number'], json.dumps(sku['records'], ensure_ascii=False),
                                 timeout, timeout=timeout + 5)
        if not isinstance(result, dict) or result.get('count') != len(sku['records']):
            raise RuntimeError(result.get('error', '规格明细核对失败') if isinstance(result, dict) else '规格明细未返回结果')
        return f"已核对 {result['count']} 行规格明细：单价、商家编码、库存 0"
    with open(os.path.join(os.path.dirname(__file__), 'jst-sku.js'), encoding='utf-8') as src:
        script = src.read()
    color, size = '颜色分类', '尺码大小'

    def probe(group, phase='state', index=0, value=''):
        result = page.run_js(script, p['_number'], phase, group, index, value)
        if isinstance(result, dict) and result.get('error'):
            raise RuntimeError(result['error'])
        return result

    def wait(group, check=lambda state: True, reason='等待规格稳定'):
        deadline = time.monotonic() + _web_timeout(p, 30)
        previous = None
        while time.monotonic() < deadline:
            state = probe(group)
            if not state['busy'] and check(state):
                if previous == state:
                    return state
                previous = state
            else:
                previous = None
            time.sleep(0.3)
        raise RuntimeError(group + '：' + reason + '超时，请核对页面')

    if action == 'jst_sku_clear':
        current = wait(color)
        if len(current['values']) > len(colors) or len(wait(size)['values']) > len(sizes):
            raise RuntimeError('页面规格行多于表格，请先核对多余行，未清图')
        if 'unknown' in current['images']:
            raise RuntimeError('无法确认颜色图片位置，未清图')
        removed = 0
        for i, old in enumerate(current['values']):
            if current['images'][i] != 'empty':
                probe(color, 'delete', i, old)
                wait(color, lambda s: s['values'] == current['values'] and s['images'][i] == 'empty', '删除颜色图')
                removed += 1
        return f'已清除 {removed} 张颜色旧图'

    if action in ('jst_sku_colors', 'jst_sku_sizes'):
        group, wanted = (color, colors) if action == 'jst_sku_colors' else (size, sizes)
        state = wait(group)
        if len(state['values']) > len(wanted) or (group == color and any(x != 'empty' for x in state['images'])):
            raise RuntimeError(group + '有多余行或未清旧图，已停止')
        for i, value in enumerate(wanted):
            if i == len(state['values']):
                probe(group, 'add', i)
                state = wait(group, lambda s: len(s['values']) == i + 1, '添加规格值')
            if state['values'][i] != value:
                probe(group, 'fill', i, value)
                state = wait(group, lambda s: s['values'][:i+1] == wanted[:i+1], '核对'+value)
        if state['values'] != wanted:
            raise RuntimeError(group + '回读不符')
        return group + '：' + '、'.join(wanted)

    if wait(size)['values'] != sizes or wait(color)['values'] != colors:
        raise RuntimeError('规格与锁定行不符，未上传')
    for i, value in enumerate(colors):
        image = sku['pictures'][value]
        if listing_images('SKU图片路径', image['source']) != image:
            raise RuntimeError(value + '图片已改变')
        element = probe(color, 'upload', i, value)
        element.input(image['source'])
        wait(color, lambda s: s['values'] == colors and s['images'][:i+1] == ['ready']*(i+1), '核对图片'+value)
    return '已按颜色核对图片：' + '、'.join(colors)


def run_jst_image(p):
    column, label, replace = JST_IMAGE_ACTIONS[p['_image_action']]
    manifest = p['_images'][column]
    files = manifest['files']
    page = _web_page(p)
    with open(os.path.join(os.path.dirname(__file__), 'jst-images.js'), encoding='utf-8') as src:
        script = src.read()
    deadline = time.monotonic() + _web_timeout(p, 120)

    def probe(phase='state', count=-1):
        result = page.run_js(script, label, p['_number'], phase, count)
        if isinstance(result, dict) and result.get('error'):
            raise RuntimeError(label + '：' + result['error'])
        return result

    def wait_count(expected=None, uploaded=False):
        stable = None
        while time.monotonic() < deadline:
            state = probe()
            count = state['count']
            if not state['busy'] and (expected is None or count == expected) and (not uploaded or state['ready']):
                if stable and stable[0] == count and time.monotonic() - stable[1] >= 0.5:
                    return count
                if not stable or stable[0] != count:
                    stable = (count, time.monotonic())
            else:
                stable = None
            time.sleep(0.2)
        raise RuntimeError(f'{label}：等待图片超时，预期 {expected if expected is not None else "稳定"}，请核对页面，未自动重传')

    count = wait_count()
    if not replace and count:
        raise RuntimeError(label + '已有图片，为避免重复上传或误删，请先核对并清空该区域')
    if listing_images(column, manifest['source']) != manifest:
        raise RuntimeError(label + '图片已改变，未清理旧图')
    if replace:
        for before in range(count, 0, -1):
            probe('delete', before)
            wait_count(before - 1)
    # 直接向当前区域的本地上传控件传入有序文件；浏览器自动触发 change，不重复发送。
    element = probe('input', 0)
    if not element or not hasattr(element, 'input'):
        raise RuntimeError(label + '未找到本地文件框')
    if len(files) > 1 and not element.run_js('return this.multiple'):
        raise RuntimeError(label + '不支持批量上传，已停止')
    element.input(tuple(entry[0] for entry in files))
    wait_count(len(files), uploaded=True)
    return f'{label}：已清理 {count} 张旧图，已核对 {len(files)} 张新图'


def run_web_hover(p):
    page = _web_page(p)
    return _web_ele_retry(page, p, _op_hover, "web_hover", _JS_HOVER)


_TEXT_READY = """
const el = this;
const ready = () => el.isConnected && el.getClientRects().length &&
    el.matches('input[type=text],input:not([type]),input[type=search],textarea') &&
    !el.closest(':disabled,[readonly],[aria-disabled=true],[aria-readonly=true],[aria-busy=true],[inert],.ant-spin-blur') &&
    getComputedStyle(el).visibility === 'visible';
"""

_SET_TEXT_PHASE = _TEXT_READY + """
const value = arguments[0], expected = arguments[1];
if (!ready() || el.value !== expected) return false;
el.focus();
if (!ready() || el.value !== expected) return false;
if (el.value === value) return true;
// 使用原生 setter，让受控表单分别收到删除和填入事件。
const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
el.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:value ? 'insertText' : 'deleteContentBackward', data:value || null}));
el.dispatchEvent(new Event('change', {bubbles:true}));
return true;
"""


def _stable_text_box(page, selector, deadline, settle, error, expected=None):
    # 抽屉初次显示时可能还是占位框；换节点、加载中或值变化都重新计时。
    previous = None
    reason = '未稳定'
    while time.monotonic() < deadline:
        current = None
        try:
            matches = _visible_matches(page, selector)
            if len(matches) != 1:
                reason = '输入框未出现' if not matches else '可见输入框不唯一'
            else:
                el = matches[0]
                value = el.run_js(_TEXT_READY + 'return ready() ? el.value : null;')
                if not isinstance(value, str):
                    reason = '输入框仍在加载或不可编辑'
                elif expected is not None and value != expected:
                    reason = '页面回读内容不一致'
                else:
                    current = (el, value)
                    reason = '输入框或内容尚未稳定'
        except Exception as exc:
            if not _web_retryable(exc):
                raise
            reason = '页面正在重绘'
        now = time.monotonic()
        if current != previous:
            previous, since = current, now
        elif current and now - since >= settle and now < deadline:
            return current
        time.sleep(min(0.1, max(0, deadline - now)))
    raise RuntimeError(error + '（等待超时：' + reason + '）')


def _clear_then_fill(page, selector, p, text):
    label = _ele_label(p)
    if not text.strip():
        raise RuntimeError(label + '新内容为空，未删除原内容')
    timeout = _web_timeout(p)
    deadline = time.monotonic() + timeout
    settle = min(1.2, timeout * 0.15)
    el, original = _stable_text_box(page, selector, deadline, settle, label + '未能开始填写')
    for attempt in range(2):
        if not el.run_js(_SET_TEXT_PHASE, '', original):
            raise RuntimeError(label + '清空前输入框状态已变化，未填写')
        # 不能跳过空值检查，尤其不能把页面回填的旧标题和新标题拼接起来。
        error = label + '未确认输入框已清空，已停止填写'
        el, _ = _stable_text_box(page, selector, deadline, 0.25, error, expected='')
        if not el.run_js(_SET_TEXT_PHASE, text, ''):
            raise RuntimeError(error)
        if not _truthy(p.get('verify_value')):
            break
        el, actual = _stable_text_box(page, selector, deadline, settle, label + '填写后无法核对')
        if actual == text:
            break
        # 页面延迟回填原值或重置为空时只补填一次，绝不覆盖意外出现的第三种内容。
        if attempt or actual not in ('', original):
            raise RuntimeError(label + '填写后内容不一致，已停止')
        original = actual
        emit({'type': 'log', 'kind': 'info', 'text': label + '填写后页面恢复了原值或空值，重新填写一次'})
    return '已清空原内容并填写新内容'


def run_web_input(p):
    page = _web_page(p)
    text = p.get("text") or ""
    selector = _web_selector(p)
    if _truthy(p.get('clear_first')):
        return _clear_then_fill(page, selector, p, text)
    result = _web_ele_retry(page, p, lambda ele: _op_input(ele, text, page, selector), "web_input", _JS_INPUT, text)
    if _truthy(p.get('verify_value')):
        time.sleep(0.2)
        matches = _visible_matches(page, selector)
        if len(matches) != 1 or matches[0].run_js('return this.value') != text:
            raise RuntimeError(_ele_label(p) + '填写后内容不一致或输入框不唯一，已停止')
    return result


def run_web_text(p):
    page = _web_page(p)
    return _web_ele_retry(page, p, _op_text, "web_text", _JS_TEXT)


def _op_click(ele):
    ele.click()
    return "已点击元素"


def _op_hover(ele):
    ele.hover()
    return "已悬停在元素上"


def _fill_file_input(ele, text, page=None, selector=None, max_count=0):
    """文件选择框: 直填路径即完成上传, 不弹系统对话框。
    填文件夹时自动展开为里面的文件(按文件名排序, 上限 20 个, 平台上限), 商品图路径都是文件夹。
    max_count > 0 时按文件名排序取前 N 张, 控制单个上传位的图片数量。
    返回上传的文件数。"""
    path = (text or "").strip().strip('"')
    count = 1
    if path and os.path.isdir(path):
        files = sorted(
            os.path.join(path, name) for name in os.listdir(path)
            if os.path.isfile(os.path.join(path, name))
        )[:20]
        if max_count > 0:
            files = files[:max_count]
        if not files:
            raise RuntimeError("文件夹里没有文件: %s" % path)
        ele.input(tuple(files))
        count = len(files)
    else:
        ele.input(text)
    # CDP 塞文件不会自动触发 change, 手工补发, 页面上的上传监听才能生效
    if page is not None and selector and selector.startswith("css:"):
        try:
            page.run_js("var e=document.querySelector(arguments[0]);if(e){e.dispatchEvent(new Event('change',{bubbles:true}));}", selector[4:])
        except Exception:
            pass
    return count


def _op_input(ele, text, page=None, selector=None):
    if ele.tag == "input" and (ele.attr("type") or "").strip().lower() == "file":
        raise RuntimeError("目标是文件上传框(input[type=file]), 不能用「填写输入框(web)」。请删除本步, 改用「上传图片(web)」动作")
    try:
        ele.clear()
    except Exception:
        pass
    ele.input(text)
    return "已填写输入框"


def _op_text(ele):
    return ele.text or ""


_JS_CLICK = "var e=document.querySelector(arguments[0]);if(!e)return null;e.click();return '已点击元素';"
_JS_HOVER = "var e=document.querySelector(arguments[0]);if(!e)return null;['mouseover','mouseenter','mousemove'].forEach(function(t){e.dispatchEvent(new MouseEvent(t,{bubbles:true}))});return '已悬停在元素上';"
_JS_INPUT = "var e=document.querySelector(arguments[0]);if(!e)return null;if(e.type==='file')return null;e.focus();e.value=arguments[1];e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return '已填写输入框';"
_JS_TEXT = "var e=document.querySelector(arguments[0]);if(!e)return null;return e.textContent||'';"

_RETRYABLE_HINTS = ("已失效", "没有位置及大小", "stale", "not clickable", "被遮挡")


def _ele_label(p):
    """元素动作的友好称呼, 报错/日志用元素名称而不是甩一串选择器代码"""
    name = str((p or {}).get("__elemName__") or "").strip()
    return "元素「%s」" % name if name else "元素"


def _web_retryable(exc):
    text = str(exc).lower()
    return any(hint.lower() in text for hint in _RETRYABLE_HINTS)


def _web_ele_retry(page, p, op, shot_name, js_op=None, js_extra=None):
    """找到元素→操作 分两步执行, React/Vue 页面重绘会在两步之间替换掉元素。
    遇到「元素已失效」等瞬时错误时重新查找再操作, 最多重试 3 次;
    仍失败则用 JS 方式兜底(单次往返, 查询与触发同帧完成, 几乎不受重绘影响)。"""
    selector = _web_selector(p)
    last_exc = None
    for attempt in range(3):
        try:
            ele = page.ele(selector, timeout=_web_timeout(p))
            return op(ele)
        except Exception as exc:
            last_exc = exc
            if not _web_retryable(exc) or attempt >= 2:
                break
            time.sleep(0.4)
    if js_op and selector.startswith("css:"):
        try:
            args = (selector[4:],) if js_extra is None else (selector[4:], js_extra)
            result = page.run_js(js_op, *args)
            if result is not None:
                return result
        except Exception as exc:
            last_exc = exc
    raise RuntimeError(_ele_label(p) + _web_err_text(last_exc) + _web_fail_shot(page, shot_name))


def run_web_wait_ele(p):
    page = _web_page(p)
    try:
        ele = page.ele(_web_selector(p), timeout=_web_timeout(p, 30))
        # DrissionPage 超时返回 NoneElement(不抛异常), 必须显式排除, 否则超时也报「已出现」
        if ele is None or ele.__class__.__name__ == "NoneElement":
            raise RuntimeError(_ele_label(p) + "等待超时, 元素未出现" + _web_fail_shot(page, "web_wait_ele"))
        settle = 0
        try:
            settle = max(0, float(str(p.get("settle") or "").strip()))
        except (TypeError, ValueError):
            settle = 0
        if settle > 0:
            time.sleep(settle)
        return "元素已出现"
    except Exception as exc:
        raise RuntimeError(_ele_label(p) + _web_err_text(exc) + _web_fail_shot(page, "web_wait_ele"))


def run_web_exists(p):
    page = _web_page(p)
    selector = _web_selector(p)

    def _find_displayed():
        try:
            ele = page.ele(selector, timeout=_web_timeout(p, 3))
        except Exception:
            return None
        # DrissionPage 超时不抛异常而是返回 NoneElement, 必须显式排除, 否则超时也报「存在」
        if ele is None or ele.__class__.__name__ == "NoneElement":
            return None
        try:
            if not ele.states.is_displayed:
                return None
        except Exception:
            return None
        return ele

    ele = _find_displayed()
    if ele is None:
        return "不存在"
    # 稳定性复核: 页面重绘期会短暂挂出「幻影元素」, 隔0.4秒再找一次,
    # 两次都真实可见才算存在, 否则报告不存在(配合循环删除末张图后不误判)
    if p.get("stable"):
        time.sleep(0.4)
        if _find_displayed() is None:
            return "不存在"
    return "存在"
_JS_BLANK_OVERLAY = (
    "(function(){"
    "var el=document.activeElement; if(el&&el.blur) el.blur();"
    "var W=window.innerWidth, H=window.innerHeight;"
    "var pt=null;"
    "outer: for(var gy=0.2; gy<0.92; gy+=0.12){"
    "  for(var gx=0.08; gx<0.95; gx+=0.17){"
    "    var x=Math.round(W*gx), y=Math.round(H*gy);"
    "    var t=document.elementFromPoint(x,y);"
    "    if(t&&(t===document.body||t===document.documentElement)){pt=[x,y];break outer;}"
    "  }"
    "}"
    "if(!pt){ pt=[Math.round(W/2),Math.round(H*0.55)]; }"
    "var old=document.getElementById('__ae_blank_overlay'); if(old) old.remove();"
    "var d=document.createElement('div'); d.id='__ae_blank_overlay';"
    "d.style.cssText='position:fixed;left:'+(pt[0]-40)+'px;top:'+(pt[1]-20)+'px;width:80px;height:40px;"
    "z-index:2147483647;background:transparent;pointer-events:auto;';"
    "document.body.appendChild(d);"
    "return pt;"
    "})()"
)


def run_web_blur_click(p):
    """点击页面空白处, 解除输入框焦点(如抖店填完标题后需失焦才激活底部按钮)。
    留空选择器时自动在页面可视区找一块确认为空白的位置, 盖一层透明垫片后用
    CDP 真实鼠标点击(Chrome 自己换算屏幕坐标, 比手算 screenX/工具栏高度可靠)。"""
    page = _web_page(p)
    # 点击前把真正装着该标签页的应用窗口置前(同 maximize, 由主进程按URL定位窗口)
    try:
        current_url = page.url or ""
    except Exception:
        current_url = ""
    if current_url:
        emit({"type": "window_focus_request", "keyword": current_url, "maximize": False})
        time.sleep(0.4)
    selector = (p.get("selector") or "").strip()
    try:
        if selector:
            # 用户捕捉了指定的空白元素, 直接真实点击它的中心
            return _web_ele_retry(page, p, _op_click, "web_blur_click", _JS_CLICK)
        page.run_js(_JS_BLANK_OVERLAY)
        try:
            ele = page.ele("css:#__ae_blank_overlay", timeout=5)
            ele.click()
        finally:
            try:
                page.run_js("var d=document.getElementById('__ae_blank_overlay'); if(d) d.remove();")
            except Exception:
                pass
        active = page.run_js(
            "var a=document.activeElement; return a ? (a.tagName||'') + (a.id ? '#'+a.id : '') : '';"
        ) or ""
        return "已点击页面空白处, 焦点已解除 (当前焦点: %s)" % (active or "无")
    except Exception as exc:
        raise RuntimeError(_web_err_text(exc) + _web_fail_shot(page, "web_blur_click"))


def run_web_upload(p):
    """上传图片/文件: 定位元素不是文件框时, 自动在它内部(向上最多4层)找 input[type=file]。
    找不到就明确报错, 绝不把路径当文本打进去。"""
    page = _web_page(p)
    selector = _web_selector(p)
    text = p.get("source") or p.get("text") or ""
    timeout = _web_timeout(p)
    # 路径不存在时立即报错: CDP 填不存在的路径不会失败, 但页面啥也没传,
    # 只会导致后面「下一步」按钮一直灰着, 无从排查
    _check_path = (text or "").strip().strip('"')
    if _check_path and not os.path.exists(_check_path):
        raise RuntimeError(_ele_label(p)
                           + "要上传的文件/文件夹不存在: %s。请检查商品数据表里的图片路径(盘符变了或目录被移动后, 需要重新同步商品数据)" % _check_path)
    try:
        max_count = max(0, int(str(p.get("count") or "").strip()))
    except (TypeError, ValueError):
        max_count = 0
    deadline = time.time() + timeout
    last_exc = None
    while time.time() < deadline:
        try:
            ele = page.ele(selector, timeout=min(3, max(1, int(deadline - time.time()))))
        except Exception as exc:
            last_exc = exc
            time.sleep(0.5)
            continue
        try:
            is_file = ele.tag == "input" and (ele.attr("type") or "").strip().lower() == "file"
        except Exception:
            is_file = False
        if not is_file:
            try:
                inner = ele.ele("css:input[type=file]", timeout=1.5)
            except Exception:
                inner = None
            if inner is not None:
                # 给内部文件框打临时标记, 填文件和补发 change 都按这个定位
                try:
                    inner.attr("data-ae-upload-tmp", "1")
                    selector = 'css:input[data-ae-upload-tmp="1"]'
                except Exception:
                    pass
                ele = inner
                is_file = True
        if not is_file:
            raise RuntimeError(_ele_label(p)
                               + "指向的元素内没有文件上传框(input[type=file])。请重新捕捉: 点上传区域里的「选择文件」按钮或图片框本身"
                               + _web_fail_shot(page, "web_upload"))
        try:
            try:
                count = _fill_file_input(ele, text, page, selector, max_count)
            finally:
                try:
                    ele.attr("data-ae-upload-tmp", None)
                except Exception:
                    pass
            label = _ele_label(p)
            limit_note = " (按上限 %d 张)" % max_count if max_count > 0 and count >= max_count else ""
            return "%s已上传 %d 个文件%s (%s)" % (label + " " if label != "元素" else "", count, limit_note, (text or "")[:80])
        except Exception as exc:
            last_exc = exc
            if not _web_retryable(exc):
                raise RuntimeError(_ele_label(p) + _web_err_text(exc) + _web_fail_shot(page, "web_upload"))
            time.sleep(0.4)
    raise RuntimeError(_ele_label(p) + ("等待 %d 秒未找到上传位置: " % timeout)
                       + _web_err_text(last_exc) + _web_fail_shot(page, "web_upload"))


def _web_fail_shot(page, action):
    """元素动作失败时截取目标页面快照, 错误信息里带上路径, 方便排查「找不到元素」"""
    try:
        folder = os.path.join(DATA_DIR, "action-editor", "fail-shots")
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, "%s_%s.png" % (action, time.strftime("%m%d_%H%M%S")))
        page.get_screenshot(path=path)
        return " | 失败快照: " + path
    except Exception:
        return ""


def _web_err_text(exc):
    """取异常的第一条非空行作为错误摘要, 避免多行错误信息首行空白"""
    for line in str(exc).split("\n"):
        if line.strip():
            return line.strip()[:200]
    return "元素操作失败"


def run_web_js(p):
    page = _web_page(p)
    result = page.run_js(p.get("script") or "")
    text = json.dumps(result, ensure_ascii=False, default=str)
    return text[:4000] + ("...(截断)" if len(text) > 4000 else "")


def run_web_close(p):
    page = _web_page(p)
    handle = (p.get("handle") or "default").strip()
    if p.get("close_browser"):
        page.quit()
        WEB_HANDLES.pop(handle, None)
        return "已关闭浏览器"
    page.close()
    WEB_HANDLES.pop(handle, None)
    return "已关闭网页标签页"


def eval_condition(p, last):
    left = (p.get("left") or "").strip()
    if not left:
        left = "" if last is None else str(last)
    op = p.get("op") or "=="
    right = (p.get("right") or "").strip()
    if op == "==":
        return left == right
    if op == "!=":
        return left != right
    if op == "contains":
        return right in left
    if op == "not_contains":
        return right not in left
    if op == "empty":
        return left == ""
    if op == "not_empty":
        return left != ""
    return False


def run_sku_color_img(p):
    """传SKU颜色图: 一次只传一个颜色。内部自动多表取值+去重校验+按颜色名找图+上传到颜色行; 循环次数由外层「循环开始」控制"""
    product_no = (p.get("product_no") or "").strip()
    color = _cell_text(p.get("color")).strip()
    if not color:
        raise RuntimeError("请填写颜色名称(手输如 黑色, 或接循环变量 {{var:颜色分类}})")
    # 颜色收到的是整串 JSON 列表(如 '["黑色","白色"]')而不是单个颜色: 说明本步拿到的
    # 是「取字段值」的原始输出, 没有被「列表去重 + 循环开始-按列表遍历」逐项拆开,
    # 常见原因是画布上跑的是旧版本流程(改完列名/循环后没重新「加载」)
    if color.startswith("[") and color.endswith("]"):
        try:
            preview = "、".join(str(item) for item in json.loads(color)[:8])
        except Exception:
            preview = color[:80]
        raise RuntimeError(_ele_label(p)
                           + "颜色参数收到的是一整个列表(%s...), 不是单个颜色。"
                           "本步必须放在「循环开始-按列表遍历」内部执行; 如果刚改过流程, 请先在画布上「加载」最新保存的流程再执行" % preview)
    color_col = (p.get("color_col") or "颜色分类").strip() or "颜色分类"
    # ① SKU 信息表取颜色列 → 去重 → 校验填写的颜色确实存在
    product = _find_product({"product_no": product_no})
    rows = product.get("skuRows") or []
    colors, seen = [], set()
    for row in rows:
        fields = row.get("fields") if isinstance(row, dict) else None
        if not isinstance(fields, dict):
            continue
        if color_col not in fields:
            raise RuntimeError("SKU 表里没有列「%s」, 可用列: %s" % (color_col, "、".join(str(k) for k in list(fields.keys())[:15])))
        val = _cell_text(fields.get(color_col)).strip()
        if val and val not in seen:
            seen.add(val)
            colors.append(val)
    if not colors:
        raise RuntimeError("SKU 表列「%s」取不到颜色值" % color_col)
    if color not in seen:
        raise RuntimeError("SKU 表里没有颜色「%s」, 该货号只有: %s" % (color, "、".join(colors[:15])))
    # ② 商品信息表取图文件夹
    folder = _cell_text(p.get("folder")).strip()
    if not folder:
        path_col = (p.get("path_col") or "SKU图片路径").strip() or "SKU图片路径"
        fields = product.get("fields") or {}
        if path_col not in fields:
            raise RuntimeError("商品信息表里没有列「%s」, 可用列: %s" % (path_col, "、".join(str(k) for k in list(fields.keys())[:15])))
        folder = _cell_text(fields.get(path_col)).strip()
        if not folder:
            raise RuntimeError("商品信息表「%s」列的值为空" % path_col)
    # ③ 按颜色名找图 ④ 上传
    img = run_file_find({"folder": folder, "contains": color})
    return run_web_upload({
        "handle": p.get("handle") or "default",
        "by": p.get("by") or "xpath",
        "selector": p.get("selector") or "",
        "source": img,
        "count": p.get("count") or "1",
        "__elemName__": p.get("__elemName__") or ("颜色「%s」的传图位置" % color),
    })

def run_sku_barcode_fill(p):
    """填SKU商家编码: 按 SKU 表逐行(颜色x尺码)把「商品条码」填入价格库存表格的商家编码列。
    表格虚拟滚动只挂载部分行, 用行绝对序号定位(每行高61px+translateY偏移), 自动上下滚动直到目标行挂载。
    已填过期望值的行为重复执行时自动跳过, 可以安全重跑。页面需已走到价格库存区域。"""
    product_no = (p.get("product_no") or "").strip()
    color_col = (p.get("color_col") or "颜色分类").strip() or "颜色分类"
    size_col = (p.get("size_col") or "尺码").strip() or "尺码"
    bc_col = (p.get("bc_col") or "商品条码").strip() or "商品条码"
    product = _find_product({"product_no": product_no})
    rows = product.get("skuRows") or []
    plan = []
    for row in rows:
        fields = row.get("fields") if isinstance(row, dict) else None
        if not isinstance(fields, dict):
            continue
        for col in (color_col, size_col, bc_col):
            if col not in fields:
                raise RuntimeError("SKU 表里没有列「%s」, 可用列: %s" % (col, "、".join(str(k) for k in list(fields.keys())[:15])))
        color = _cell_text(fields.get(color_col)).strip()
        size = _cell_text(fields.get(size_col)).strip()
        bc = _cell_text(fields.get(bc_col)).strip()
        if color and size:
            if not bc:
                raise RuntimeError("SKU 表「%s/%s」的「%s」列为空" % (color, size, bc_col))
            plan.append([color, size, bc])
    if not plan:
        raise RuntimeError("SKU 表里没有可填写的行")
    page = _web_page(p)
    total = len(plan)
    lines = []
    js_tpl = """
(function(){
  var exp = %s;
  var inputs = Array.prototype.slice.call(document.querySelectorAll('input[placeholder*=\"erp编码\"]'));
  if (!inputs.length) { window.scrollBy(0, 500); return {ok: false, scrolled: true, why: 'no-inputs'}; }
  function absIndex(tr) {
    var inner = tr.closest('[class*=virtual-holder-inner]');
    var ty = 0;
    if (inner && inner.style.transform) {
      var m = inner.style.transform.match(/translateY\\((-?\\d+(?:\\.\\d+)?)px\\)/);
      if (m) ty = parseFloat(m[1]);
    }
    var h = tr.offsetHeight || 61;
    return Math.round((tr.offsetTop + ty) / h);
  }
  var minEmpty = null;
  for (var k = 0; k < inputs.length; k++) {
    var inp = inputs[k];
    var tr = inp.closest('tr');
    if (!tr) continue;
    var idx = absIndex(tr);
    var empty = !((inp.value || '').trim());
    if (empty && minEmpty === null) minEmpty = idx;
    if (idx !== exp[0]) continue;
    if (!empty) {
      if ((inp.value || '').trim() === exp[3]) return {ok: true, action: exp[1] + '/' + exp[2] + ' 已是 ' + exp[3] + ' (跳过)'};
      return {ok: false, error: '第' + exp[0] + '行商家编码已有值「' + inp.value + '」, 不是表格里的「' + exp[3] + '」'};
    }
    var size = (tr.children.length > 1 ? tr.children[1].textContent : '').replace(/\\s+/g, '').trim();
    if (size !== exp[2]) return {ok: false, error: '第' + exp[0] + '行尺码对不上: 页面显示「' + size + '」, SKU表是「' + exp[2] + '」'};
    inp.focus();
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(inp, exp[3]);
    inp.dispatchEvent(new Event('input', {bubbles: true}));
    inp.dispatchEvent(new Event('change', {bubbles: true}));
    return {ok: true, action: exp[1] + '/' + exp[2] + ' \\u2192 ' + exp[3]};
  }
  var holder = null;
  var el = inputs[0];
  while (el) {
    if (el.scrollHeight > el.clientHeight + 20) { holder = el; break; }
    el = el.parentElement;
  }
  if (minEmpty !== null && minEmpty > exp[0]) {
    if (holder) { holder.scrollTop = Math.max(0, holder.scrollTop - 400); }
    else { window.scrollBy(0, -400); }
    return {ok: false, scrolled: true, why: 'up'};
  }
  var holderMaxed = holder && (holder.scrollTop + holder.clientHeight >= holder.scrollHeight - 10);
  if (holder && !holderMaxed) { holder.scrollTop += 400; }
  else { window.scrollBy(0, 400); }
  return {ok: false, scrolled: true, why: 'down'};
})()
"""
    history = []
    for i, exp in enumerate(plan):
        payload = [i] + exp
        done_row = False
        for _try in range(60):
            r = page.run_js(js_tpl % json.dumps(payload, ensure_ascii=False), as_expr=True)
            if not isinstance(r, dict):
                raise RuntimeError("页面脚本执行结果异常: %r" % (r,))
            if r.get("ok"):
                lines.append(str(r.get("action") or ""))
                done_row = True
                break
            if r.get("scrolled"):
                history.append(str(r.get("why") or ""))
                time.sleep(0.5)
                continue
            raise RuntimeError("填商家编码失败(%s/%s): %s | 滚动历史: %s" % (exp[0], exp[1], r.get("error") or "未知错误", " >> ".join(history[-15:])))
        if not done_row:
            raise RuntimeError("填商家编码滚动次数过多, 找不到第%d行 %s/%s | 滚动历史: %s" % (i, exp[0], exp[1], " >> ".join(history[-15:])))
    return "商家编码已填 %d 行: %s" % (total, "; ".join(lines[:20]) + (" ...(截断)" if total > 20 else ""))


class LoopBreak(Exception):
    """「跳出循环」动作触发的控制流异常, 在最近一层「循环开始」处被捕获。"""
    def __init__(self, msg="跳出循环"):
        super().__init__(msg)


def run_loop_break(p):
    raise LoopBreak()


RUNNERS = {
    "folder_create": run_folder_create,
    "file_create": run_file_create,
    "file_write": run_file_write,
    "file_read": run_file_read,
    "file_info": run_file_info,
    "file_exist": run_file_exist,
    "clipboard_set": run_clipboard_set,
    "clipboard_read": run_clipboard_read,
    "zip": run_zip,
    "unzip": run_unzip,
    "keyboard_type": run_keyboard_type,
    "hotkey": run_hotkey,
    "window_activate": run_window_activate,
    "window_close": run_window_close,
    "window_maximize": run_window_maximize,
    "wait": run_wait,
    "loop_break": run_loop_break,
    "set_variable": run_set_variable,
    "mouse_move": run_mouse_move,
    "mouse_click": run_mouse_click,
    "smart_move": run_smart_move,
    "smart_click": run_smart_click,
    "mouse_scroll": run_mouse_scroll,
    "mouse_clicks": run_mouse_clicks,
    "screenshot": run_screenshot,
    "web_open": run_web_open,
    "web_attach": run_web_attach,
    "web_select_page": run_web_select_page,
    "web_click": run_web_click,
    "web_jst_shops": run_web_jst_shops,
    "web_jst_confirm": run_web_jst_confirm,
    "web_jst_brands": run_web_jst_brands,
    **dict.fromkeys(JST_ATTRIBUTE_ACTIONS, run_jst_attribute),
    **dict.fromkeys(JST_IMAGE_ACTIONS, run_jst_image),
    **dict.fromkeys(JST_SKU_ACTIONS, run_jst_sku),
    "web_hover": run_web_hover,
    "web_input": run_web_input,
    "web_upload": run_web_upload,
    "web_text": run_web_text,
    "web_wait_ele": run_web_wait_ele,
    "web_exists": run_web_exists,
    "web_blur_click": run_web_blur_click,
    "web_js": run_web_js,
    "web_close": run_web_close,
    "listing_row": run_listing_row,
    "excel_open": run_excel_open,
    "excel_read": run_excel_read,
    "excel_write": run_excel_write,
    "excel_save": run_excel_save,
    "list_unique": run_list_unique,
    "list_count": run_list_count,
    "list_extract_col": run_list_extract_col,
    "list_filter": run_list_filter,
    "list_index": run_list_index,
    "list_lookup": run_list_lookup,
    "data_read_product": run_data_read_product,
    "data_read_skus": run_data_read_skus,
    "data_get_field": run_data_get_field,
    "data_dedup": run_data_dedup,
    "file_find": run_file_find,
    "sku_color_img": run_sku_color_img,
    "sku_barcode_fill": run_sku_barcode_fill,
    "text_split": run_text_split,
}

MARKERS = ("loop_start", "loop_end", "if_start", "if_else", "if_end")
KNOWN_ACTIONS = set(RUNNERS) | set(MARKERS)


def substitute(value, last, loop_i=None):
    if isinstance(value, str):
        text = value.replace("{{last}}", "" if last is None else str(last))
        text = text.replace("{{i}}", "" if loop_i is None else str(loop_i))

        def var_repl(match):
            return str(VARS.get(match.group(1).strip(), ""))

        return re.sub(r"\{\{\s*var:([A-Za-z0-9_\u4e00-\u9fff]+)\s*\}\}", var_repl, text)
    return value


def build_matches(blocks):
    """配对 loop_start/loop_end 与 if_start/if_else/if_end, 不平衡则抛异常。"""
    stack = []
    match = {}
    else_map = {}
    for index, block in enumerate(blocks):
        action = block["action"]
        if action == "loop_start":
            stack.append(("loop", index))
        elif action == "if_start":
            stack.append(("if", index))
        elif action == "if_else":
            if not stack or stack[-1][0] != "if":
                raise RuntimeError("第 %d 块「否则」缺少匹配的「条件开始」" % (index + 1))
            else_map[stack[-1][1]] = index
        elif action == "loop_end":
            if not stack or stack[-1][0] != "loop":
                raise RuntimeError("第 %d 块「循环结束」缺少匹配的「循环开始」" % (index + 1))
            match[stack.pop()[1]] = index
        elif action == "if_end":
            if not stack or stack[-1][0] != "if":
                raise RuntimeError("第 %d 块「条件结束」缺少匹配的「条件开始」" % (index + 1))
            match[stack.pop()[1]] = index
    if stack:
        kind, index = stack[-1]
        raise RuntimeError("「%s」未闭合: 缺少对应的%s" % (
            blocks[index].get("label") or ("循环开始" if kind == "loop" else "条件开始"),
            "「循环结束」" if kind == "loop" else "「条件结束」",
        ))
    return match, else_map


def append_history(history_path, entry, limit=50):
    try:
        items = []
        if history_path and os.path.exists(history_path):
            with open(history_path, "r", encoding="utf-8") as handle:
                items = json.load(handle)
            if not isinstance(items, list):
                items = []
        items.insert(0, entry)
        items = items[:limit]
        with open(history_path, "w", encoding="utf-8") as handle:
            json.dump(items, handle, ensure_ascii=False, indent=2)
    except Exception:
        pass


def main():
    if len(sys.argv) < 2:
        emit({"type": "error", "message": "缺少流程文件参数"})
        return 2
    with open(sys.argv[1], "r", encoding="utf-8") as handle:
        flow = json.load(handle)
    init_vars = flow.get("variables")
    if isinstance(init_vars, dict):
        for key, value in init_vars.items():
            VARS[str(key)] = "" if value is None else str(value)
    history_path = sys.argv[2] if len(sys.argv) > 2 else ""
    start_index = 0
    if len(sys.argv) > 3:
        try:
            start_index = max(0, int(sys.argv[3]))
        except ValueError:
            start_index = 0
    blocks = [block for block in (flow.get("blocks") or []) if block.get("action") in KNOWN_ACTIONS]
    flow_name = flow.get("name") or ""
    started_at = time.strftime("%Y-%m-%d %H:%M:%S")
    history_blocks = {}

    def note_result(index, block, ok, output, elapsed_ms):
        prev = history_blocks.get(index)
        history_blocks[index] = {
            "label": block.get("label") or block["action"],
            "action": block["action"],
            "ok": (prev["ok"] if prev else True) and ok,
            "elapsed_ms": (prev["elapsed_ms"] if prev else 0) + elapsed_ms,
            "output": output,
            "runs": (prev["runs"] if prev else 0) + 1,
        }

    try:
        match, else_map = build_matches(blocks)
        entries = [i for i,b in enumerate(blocks) if (b.get('params') or {}).get('listing_batch_start') is True]
        batch = bool(entries) and not str((flow.get('variables') or {}).get('货号') or '').strip()
        if batch:
            entry = entries[0]
            actions = [b['action'] for b in blocks]
            if (len(entries)!=1 or actions[entry]!='web_click' or actions[-1]!='jst_publish_draft'
                    or actions.count('jst_publish_draft')!=1 or actions.count('listing_row')!=1
                    or actions.index('listing_row')<=entry or len(blocks)!=len(flow['blocks'])
                    or any(i<entry<=end for i,end in match.items())):
                raise RuntimeError('请核对批量循环入口、锁定上架行和末尾发布动作')
        # 先锁定再打开网页，表格无有效记录时不能触发快速铺货。
        listing = None
        if any(b['action'] == 'listing_row' for b in blocks):
            try:
                listing = prepare_listing(flow, start_index)
            except NoPendingListing:
                if not batch or start_index:
                    raise
        elif any(b['action'] in JST_ATTRIBUTE_ACTIONS or b['action'] in JST_IMAGE_ACTIONS or b['action'] in JST_SKU_ACTIONS for b in blocks):
            raise RuntimeError('类目属性、图片和规格需要「抖音 · 锁定上架行」动作')
    except Exception as error:
        emit({"type": "error", "message": str(error)})
        append_history(history_path, {
            "id": int(time.time() * 1000), "name": flow_name, "startedAt": started_at,
            "ok": False, "total": len(blocks), "finished": 0, "elapsedMs": 0,
            "error": str(error), "blocks": [],
        })
        return 1

    last = None
    started = time.time()
    failure_index = None
    verified_shop_scope = None

    def run_plain(index, block, loop_stack):
        nonlocal last, failure_index, verified_shop_scope
        action = block["action"]
        loop_i = loop_stack[-1] if loop_stack else None
        params = {name: substitute(value, last, loop_i) for name, value in (block.get("params") or {}).items()}
        if action in ('web_jst_shops', 'web_jst_brands'):
            params['_douyin_shops'] = flow.get('douyinShops')
        if action in JST_ATTRIBUTE_ACTIONS:
            params['_attributes'] = listing['attributes']
            params['_attribute'] = JST_ATTRIBUTE_ACTIONS[action]
        if action in JST_SKU_ACTIONS:
            params.update(_sku_action=action, _sku=listing['sku'],
                          _number=listing.get('attributes', {}).get('货号', listing['code']), __retries__=0)
            if action == 'jst_publish_draft':
                params.update(_sheet=flow['listingSheet'], _listing=listing, _shops=flow.get('douyinShops'), _batch=batch)
        if action in JST_IMAGE_ACTIONS:
            params.update(_image_action=action, _images=listing['images'],
                          _number=listing.get('attributes', {}).get('货号', listing['code']), __retries__=0)
        scope = (params.get('handle') or 'default', params.get('frame_css') or '')
        if action == 'web_jst_confirm':
            params['_douyin_shops'] = flow.get('douyinShops') if verified_shop_scope == (index, scope) else None
            params['__retries__'] = 0
        verified_shop_scope = None
        # 「取字段值」「拆分文本」的来源留空时默认接上一次输出, 与界面提示「默认 {{last}}」一致
        if action in ("data_get_field", "text_split") and not str(params.get("source") or "").strip():
            params["source"] = substitute("{{last}}", last, loop_i)
        if action == "set_variable" and not str(params.get("value") or "").strip():
            params["value"] = substitute("{{last}}", last, loop_i)
        emit({"type": "block_start", "index": index, "action": action, "label": block.get("label") or action})
        step_started = time.time()
        retry_limit = 0
        try:
            retry_limit = max(0, int(float(params.get("__retries__") or 0)))
        except (TypeError, ValueError):
            retry_limit = 0
        attempt = 0
        try:
            while True:
                attempt += 1
                try:
                    if action == 'web_click' and index == start_index and start_index > 0 and index not in history_blocks:
                        _resume_click_page(blocks[:start_index], params)
                    output = RUNNERS[action](params)
                    break
                except (LoopBreak, ClickUnconfirmed):
                    raise
                except Exception as error:
                    if attempt <= retry_limit:
                        emit({"type": "block_retry", "index": index, "action": action, "attempt": attempt,
                              "message": str(error)})
                        time.sleep(1)
                        continue
                    raise
            last = output
            if action == 'web_jst_shops':
                verified_shop_scope = (index + 1, scope)
            if action == "set_variable":
                VARS[(params.get("name") or "").strip()] = output
            output_text = "" if output is None else str(output)
            ok, error_text = True, ""
        except LoopBreak:
            elapsed_ms = round((time.time() - step_started) * 1000)
            note_result(index, block, True, "跳出循环", elapsed_ms)
            emit({"type": "block_result", "index": index, "action": action, "ok": True, "output": "跳出循环", "elapsed_ms": elapsed_ms})
            raise
        except Exception as error:
            ok, output_text = False, str(error)
            error_text = output_text
            if failure_index is None:
                failure_index = index
        elapsed_ms = round((time.time() - step_started) * 1000)
        note_result(index, block, ok, output_text, elapsed_ms)
        emit({"type": "block_result", "index": index, "action": action, "ok": ok,
              "output": output_text, "elapsed_ms": elapsed_ms})
        if not ok:
            raise RuntimeError(error_text)

    def execute(start, end, loop_stack):
        """执行 [start, end) 区间; loop_stack 为当前循环层级的 1-based 序号栈。"""
        i = start
        while i < end:
            block = blocks[i]
            action = block["action"]
            if action == "loop_start":
                loop_i = loop_stack[-1] if loop_stack else None
                params = {name: substitute(value, last, loop_i) for name, value in (block.get("params") or {}).items()}
                mode = (params.get("mode") or "times").strip()
                items = None
                if mode == "list":
                    # 按列表遍历: 列表来源留空时默认接上一次输出(如 取字段值/列表去重 的 JSON 列表)
                    raw_list = (params.get("list_source") or "").strip()
                    if not raw_list:
                        raw_list = "" if last is None else str(last)
                    try:
                        items = json.loads(raw_list)
                    except Exception:
                        items = None
                    if not isinstance(items, list):
                        raise RuntimeError("「循环开始-按列表遍历」需要 JSON 列表, 请接在「读取SKU列表 / 取字段值 / 列表去重」之后, 当前内容: %s" % raw_list[:80])
                    times = len(items)
                    item_var = (params.get("item_var") or "当前项").strip() or "当前项"
                else:
                    raw_times = params.get("times", "1") or "1"
                    times = int(float(raw_times))
                    if times <= 0:
                        raise RuntimeError("循环次数必须大于 0, 当前为: %s" % raw_times)
                emit({"type": "block_start", "index": i, "action": action, "label": block.get("label") or action})
                step_started = time.time()
                note_result(i, block, True, "循环 %d 次" % times, 0)
                for k in range(1, times + 1):
                    if items is not None:
                        item = items[k - 1]
                        VARS[item_var] = item if isinstance(item, str) else json.dumps(item, ensure_ascii=False)
                    try:
                        execute(i + 1, match[i], loop_stack + [k])
                    except LoopBreak:
                        break
                elapsed_ms = round((time.time() - step_started) * 1000)
                history_blocks[i]["elapsed_ms"] = elapsed_ms
                emit({"type": "block_result", "index": i, "action": action, "ok": True,
                      "output": "循环 %d 次完成" % times, "elapsed_ms": elapsed_ms})
                i = match[i] + 1
            elif action == "if_start":
                loop_i = loop_stack[-1] if loop_stack else None
                params = {name: substitute(value, last, loop_i) for name, value in (block.get("params") or {}).items()}
                passed = eval_condition(params, last)
                emit({"type": "block_start", "index": i, "action": action, "label": block.get("label") or action})
                step_started = time.time()
                if passed:
                    execute(i + 1, else_map.get(i, match[i]), loop_stack)
                elif i in else_map:
                    execute(else_map[i] + 1, match[i], loop_stack)
                elapsed_ms = round((time.time() - step_started) * 1000)
                note_result(i, block, True, "条件成立" if passed else "条件不成立", elapsed_ms)
                emit({"type": "block_result", "index": i, "action": action, "ok": True,
                      "output": "条件成立" if passed else "条件不成立", "elapsed_ms": elapsed_ms})
                i = match[i] + 1
            elif action in ("if_else", "loop_end", "if_end"):
                emit({"type": "block_start", "index": i, "action": action, "label": block.get("label") or action})
                step_started = time.time()
                note_result(i, block, True, block.get("label") or action, 0)
                emit({"type": "block_result", "index": i, "action": action, "ok": True,
                      "output": block.get("label") or action,
                      "elapsed_ms": round((time.time() - step_started) * 1000)})
                i += 1
            else:
                run_plain(i, block, loop_stack)
                i += 1

    ok_all = True
    finished = 0
    try:
        # 从失败处续跑时, worker 是新进程, 网页句柄/窗口记忆全丢。
        # 先把前面出现过的「附加已打开网页」「打开网页」静默重放一遍,
        # 重建句柄, 否则第 1 个网页动作就会报「网页句柄未打开」。
        if start_index > 0:
            for pre in blocks[:start_index]:
                if pre.get("action") not in ("web_attach", "web_open"):
                    continue
                try:
                    pre_params = {name: substitute(value, None, None) for name, value in (pre.get("params") or {}).items()}
                    if pre['action'] == 'web_open' and any(b['action'] == 'listing_row' for b in blocks[:start_index + 1]):
                        # 已进入发布页，续跑不能导航回首页使表单丢失。
                        run_web_attach({'handle': pre_params.get('handle')})
                        run_web_select_page({'handle': pre_params.get('handle'), 'match_by': 'url',
                                             'keyword': pre_params['url']}, unique=True)
                        continue
                    RUNNERS[pre["action"]](pre_params)
                    emit({"type": "log", "kind": "ok",
                          "text": "续跑准备: 已重放「%s」, 重建网页句柄" % (pre.get("label") or pre["action"])})
                except Exception as error:
                    emit({"type": "log", "kind": "warn",
                          "text": "续跑准备: 重放「%s」失败: %s" % (pre.get("label") or pre["action"], error)})
        if not batch:
            execute(start_index, len(blocks), [])
        else:
            processed = set()
            begin = start_index
            while listing is not None:
                row = listing['row']
                if row in processed:
                    raise RuntimeError(f'第 {row} 行仍为空，停止循环以免重复发布')
                emit({'type':'log','kind':'info','text':f"批量第 {len(processed)+1} 款：{listing['code']}，从第 {begin+1} 步执行"})
                execute(begin, len(blocks), [])
                processed.add(row)
                last = None
                verified_shop_scope = None
                begin = entry
                try:
                    listing = prepare_listing(flow, 0)
                except NoPendingListing:
                    break
            emit({'type':'log','kind':'ok','text':f'批量结束：本次处理 {len(processed)} 款，已无空状态商品'})
    except LoopBreak:
        ok_all = False
        emit({"type": "error", "message": "「跳出循环」必须放在「循环开始」和「循环结束」之间使用"})
    except Exception as error:
        ok_all = False
        if failure_index is not None:
            finished = failure_index
        elif batch:
            emit({'type':'error','message':f'批量处理停止：{error}'})
        else:
            for idx, block in enumerate(blocks):
                if idx >= start_index and idx not in history_blocks:
                    finished = idx
                    break
    elapsed_ms = round((time.time() - started) * 1000)
    finished_count = len(blocks) if ok_all else finished
    emit({"type": "done", "ok": ok_all, "total": len(blocks), "finished": finished_count,
          "elapsed_ms": elapsed_ms, "from_index": start_index})
    append_history(history_path, {
        "id": int(time.time() * 1000),
        "name": flow_name,
        "startedAt": started_at,
        "ok": ok_all,
        "total": len(blocks),
        "finished": finished_count,
        "fromIndex": start_index,
        "elapsedMs": elapsed_ms,
        "blocks": [history_blocks[idx] for idx in sorted(history_blocks)],
    })
    return 0 if ok_all else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        emit({"type": "error", "message": traceback.format_exc(limit=3)})
        sys.exit(2)
