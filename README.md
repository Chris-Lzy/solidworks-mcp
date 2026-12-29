# SOLIDWORKS 2026 MCP 桥接与实时控制台

> 官方直链下载与自动更新清单：`https://loncoo.com/solidworks-mcp/`

面向 **Antigravity / Gemini CLI / Gemini 桌面端 + 本机 SOLIDWORKS 2026** 的零依赖本地 MCP 服务（**63 个原生 COM 工具**）、实时可视化控制台与单文件 Windows 一键安装迁移工具。

## 核心功能

1. **原生 SOLIDWORKS 2026 MCP 服务（63 项工具，Stdio 直连）**
   - 默认以 **Stdio 模式**启动内置 `solidworks-mcp/server.mjs`（自动优先使用本机 Python + `pywin32` COM 后端，无 Python 时无缝回退至 Windows PowerShell STA COM 后端）。
   - 覆盖状态诊断、文档/配置、模型树/尺寸/包围盒/质量/测量、材料与多实体上色（`sw_body_color`）、自定义属性/方程式、草图完全定义绘制、特征与国标 GB/ISO/ANSI 异型孔（`HoleWizard5`）、钣金转换与展开 DXF、装配体实体面枚举/精确配合/限位驱动/干涉扫查、工程图 BOM 与 STEP/PDF 导出及受控 COM 逃生口（`sw_api_call`）。
   - 内置纯 OLE `IDispatch` 安全拦截，全面阻断 `ExitApp`、`CloseDoc`、`RunMacro`、`SaveAs`、模态弹窗与双下划线内部属性绕过。
2. **四通道无缝接入（Antigravity / Gemini CLI / Gemini 桌面端原生连接器 / 零弹窗队列）**
   - **Gemini 桌面端原生连接器（推荐）**：内置标准 **MCP Streamable HTTP**（`http://127.0.0.1:18766/mcp`）+ 零依赖 **OAuth 2.1 + PKCE + 6 位 PIN 码** 反向代理与一键 HTTPS 隧道（双击 `tunnel.bat` 或桌面「SolidWorks 云端MCP隧道(Gemini)」），复制生成的 `https://.../mcp` 填入 Gemini 桌面端自定义连接器即可直接调用 63 个工具。
   - **Gemini 桌面端零弹窗文件热同步**：无需隧道或终端命令，在 Gemini 桌面端挂载安装目录并按内置 `GEMINI_SOLIDWORKS_SKILL.md` 读写 `tasks/inbox/*.json` → `tasks/outbox/<id>.result.json`（`tasks/status.json` 实时心跳）。
   - **Antigravity / Gemini CLI**：安装器自动注册 `solidworks-2026` Stdio MCP（绑定内置便携 Node.js 与独立 `sw-com-worker.exe`）。
   - **统一本地 Web 控制台 + CLI**：监听 `127.0.0.1:18766`，默认锁定 HTTP 修改 `stdioCommand` 与非回环 SSRF。
3. **单文件 Windows 零依赖一键安装与跨机迁移 EXE**
   - 从 [loncoo.com/downloads.html](https://loncoo.com/downloads.html) 或本仓库 [Releases](https://github.com/Chris-Lzy/solidworks-mcp/releases) 下载 `SolidWorks_MCP_Setup_v1.1.0.exe`。
   - **内置便携版 Node.js 运行时 + 独立编译的 `sw-com-worker.exe`（内嵌 Python 3.12 + `pywin32`）**：目标新电脑**无需预装 Node.js 或 Python**，装好 SOLIDWORKS 后双击即可直接运行。
   - 一键释放完整环境、自动注册 Antigravity 与 Gemini CLI（绑定内置 `runtime\node\node.exe` 与 `sw-com-worker.exe`）、创建桌面/开始菜单快捷方式，并内置 `loncoo.com` 在线更新检查。

## 快速启动

双击桌面快捷方式或目录内 `start.bat`（会启动控制台并打开 `http://127.0.0.1:18766`），或在终端执行：

```bash
node server.mjs
```

## CLI 调用示例

```bash
# 查看桥接与上游 SolidWorks MCP 状态
node sw-cli.mjs status

# 强制重新连接上游 MCP
node sw-cli.mjs reconnect

# 列出所有已发现的工具（支持关键字过滤）
node sw-cli.mjs tools
node sw-cli.mjs tools hole

# 调用指定工具（自动记为 Gemini 来源）
node sw-cli.mjs call sw_status "{}"
node sw-cli.mjs call sw_model_tree "{}"

# 查看最近调用日志（1..500）
node sw-cli.mjs logs 20
```

## 自检、测试与打包

```bash
# 静态自查（63 工具三端一致性、JSON Schema、语法与 Windows 编码规范）
node solidworks-mcp/self-check.mjs

# 全量协议 + 安全 + 实机 SOLIDWORKS 2026 端到端测试
node solidworks-mcp/test-full-suite.mjs

# 编译单文件 Windows 安装器 EXE（需 Windows .NET 4.x csc.exe）
installer\build.bat
```

## HTTP API 一览

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/mcp` | 原生 MCP Streamable HTTP (JSON-RPC 2.0) 端点（支持 `initialize`/`tools/list`/`tools/call`） |
| `GET` | `/api/status` | 获取桥接状态、上游协议、工具数量 |
| `GET` | `/api/config` | 获取当前配置与安全锁定状态 |
| `POST` | `/api/config` | 更新回环上游地址/协议或恢复默认（Stdio 命令默认锁定在 `config.json`） |
| `POST` | `/api/reconnect` | 强制重新连接并刷新工具列表 |
| `GET` | `/api/tools` | 获取全部 63 个工具列表与 JSON Schema（支持 `?refresh=1`） |
| `POST` | `/api/call` / `/api/tools/call` | 调用工具：`{ "name": "sw_status", "arguments": {}, "source": "gemini" }` |
| `GET` | `/api/logs` | 获取历史调用日志（`?limit=1..500`） |
| `DELETE` | `/api/logs` | 清空内存日志 |
| `GET` | `/api/events` | SSE 实时事件流（状态变更 + 调用日志） |
