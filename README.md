# AI 流程画布 · 重构版

用于 Windows 的可视化流程编辑器。Electron 负责画布与助手面板，Python 执行网页、桌面和 Excel 动作。你可以在自由画布中拖入动作，也可以按平台和类目分别保存上架模板。

## 从源码启动

请准备 Windows、Python 3.13 和 Node.js 22 或 24。在仓库根目录的 PowerShell 里运行以下命令。

```powershell
py -3.13 -m venv engine\.venv
.\engine\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm --prefix app install
.\启动AI流程画布.cmd
```

首次使用从空白画布开始。普通编辑无需 AI 服务。右侧流程助手需要本机运行 DSH Desktop 并启用 Agent Bridge，使用当前模型配置。AI 提案经确认后才应用到草稿。

## 目录和数据

- `app/renderer` 包含平台模板、店铺与表格选择、流程画布及 AI 对话界面。
- `app/src` 包含流程存储、执行器、网页捕捉、ACP 客户端与会话专用 MCP 工具。
- `app/tests` 包含 Node、Electron 和 Python 测试。
- `engine` 包含当前应用使用的 [Astron RPA](https://github.com/iflytek/astron-rpa) 组件源码，许可和归属见 [LICENSE](engine/LICENSE) 与 [NOTICE](engine/NOTICE)。第三方原生驱动及可选的硬件输入工具不随仓库分发。

本地流程、店铺、商品资料、上架表格、运行截图、浏览器登录状态和助手工作区均不随源码发布。请在本机单独配置并备份。选择店铺和表格只保存关联，执行前请核对真实账号及动作。更多操作见[使用说明](README-迁移.md)。

## 测试

```powershell
node --test app/tests/ai-*.test.cjs
.\engine\.venv\Scripts\python.exe -B app\tests\test_web_click.py
```

涉及浏览器的测试需要安装 Edge。运行 Electron 集成测试前请在根目录创建 `验收` 文件夹。带 `--live` 的测试会实际调用本机 DSH 模型。
