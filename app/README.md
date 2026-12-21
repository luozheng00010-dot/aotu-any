# AI 流程画布（重构版）

## 启动

双击根目录 `启动AI流程画布.cmd`，也可从此目录运行 `启动流程画布.cmd`。
已保存的流程、商品数据、窗口注册表、模板图和运行历史均位于 `..\数据`。
画布端口为 `17532`，重构版 RPA 浏览器端口为 `19753`。
迁移说明见 [README-迁移.md](../README-迁移.md)。

## 引擎 Python

主进程固定使用 `..\engine\.venv\Scripts\python.exe`。
启动时会探测版本，结果写入 `..\数据\main-process-diagnostics.log`。

## 目录结构

```
main.js                 Electron 主进程（窗口、IPC、引擎探测、窗口置前/对齐）
preload.js              渲染层 API 桥（window.hubApi.actionEditor）
renderer/
  index.html            页面外壳
  app.js                流程画布全部前端逻辑（动作库/画布/属性/日志/捕捉弹窗）
  styles.css            样式（与运营中心同源）
src/
  action-editor-service.cjs   流程存取、引擎进程调度、鼠标追踪、网页捕捉
  action-editor-worker.py     流程执行引擎（182 种动作的运行时）
  action-editor-*.py          捕捉/探针/框选/列页面等辅助脚本
  window-registry.cjs         窗口注册表（供 worker 精确找窗）
```

## 保存规则

普通画布按流程名保存。平台模板按平台、类目独立保存，附带选中的店铺和上架表格路径。
