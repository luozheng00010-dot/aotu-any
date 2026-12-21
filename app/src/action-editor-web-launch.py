# -*- coding: utf-8 -*-
# 拉起 RPA 浏览器(空页), 供元素捕获使用; 浏览器为独立进程, 脚本退出后保留。
# 用法: python action-editor-web-launch.py [profile目录]
import importlib.util
import os
import sys

try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def main():
    profile = sys.argv[1] if len(sys.argv) > 1 else ""
    worker_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "action-editor-worker.py")
    spec = importlib.util.spec_from_file_location("action_editor_worker", worker_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    result = module.run_web_open({"browser": "auto", "user_profile": profile, "url": "", "handle": "capture-launch"})
    print(result, flush=True)


if __name__ == "__main__":
    main()
