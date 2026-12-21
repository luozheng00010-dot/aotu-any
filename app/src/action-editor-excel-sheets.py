# -*- coding: utf-8 -*-
# Excel 工作表列表探针(一次性): 列出当前已打开 Excel 的所有工作簿/工作表
# 用法: python action-editor-excel-sheets.py
# 输出: {"ok": true, "books": [{"name": "商品表.xlsx", "sheets": ["Sheet1", "颜色"]}]}
import json
import sys

try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def main():
    try:
        import win32com.client
        try:
            xl = win32com.client.GetActiveObject("Excel.Application")
        except Exception:
            print(json.dumps({"ok": False, "error": "没有已打开的 Excel, 请先用「打开Excel」动作或手动打开一个表格"}, ensure_ascii=False), flush=True)
            return
        books = []
        for wb in xl.Workbooks:
            try:
                books.append({"name": str(wb.Name), "sheets": [str(ws.Name) for ws in wb.Worksheets]})
            except Exception:
                continue
        if not books:
            print(json.dumps({"ok": False, "error": "Excel 已打开但没有工作簿"}, ensure_ascii=False), flush=True)
            return
        print(json.dumps({"ok": True, "books": books}, ensure_ascii=False), flush=True)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)[:200]}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
