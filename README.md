# SOLIDWORKS 2026 MCP 桥接与实时控制台

> 官方直链下载与自动更新清单：`https://loncoo.com/solidworks-mcp/`

面向 **Antigravity / Gemini CLI / Gemini 桌面端 + 本机 SOLIDWORKS 2026** 的零依赖本地 MCP 服务（**63 个原生 COM 工具**）、实时可视化控制台与单文件 Windows 一键安装迁移工具。

## 核心功能

1. **原生 SOLIDWORKS 2026 MCP 服务（63 项工具，Stdio 直连）**
   - 默认以 **Stdio 模式**启动内置 `solidworks-mcp/server.mjs`（自动优先使用本机 Python + `pywin32` COM 后端，无 Python 时无缝回退至 Windows PowerShell STA COM 后端）。
   - 覆盖状态诊断、文档/配置、模型树/尺寸/包围盒/质量/测量、材料与多实体上色（`sw_body_color`）、自定义属性/方程式、草图完全定义绘制、特征与国标 GB/ISO/ANSI 异型孔（`HoleWizard5`）、钣金转换与展开 DXF、装配体实体面枚举/精确配合/限位驱动/干涉扫查、工程图 BOM 与 STEP/PDF 导出及受控 COM 逃生口（`sw_api_call`）。
   - 内置纯 OLE `IDispatch` 安全拦截，全面阻断 `ExitApp`、`CloseDoc`、`RunMacro`、`SaveAs`、模态弹窗与双下划线内部属性绕过。
2. **多通道接入 + 免弹窗本地任务队列**
   - **Antigravity / Gemini CLI**：安装器自动注册 `solidworks-2026` Stdio MCP（不覆盖已有的其他 MCP 配置）。
   - **免弹窗文件队列**：`tasks/inbox/*.json` → `server.mjs` → `tasks/outbox/<id>.result.json`（自动清理历史 outbox 并支持崩溃孤儿恢复）。
   - **统一本地 Web 控制台 + CLI**：监听 `127.0.0.1:18766`，默认禁止经由 HTTP 修改 `stdioCommand` 与访问非回环上游，防止本机提权与 SSRF。
3. **单文件 Windows 一键安装与跨机迁移 EXE**
   - 从 [loncoo.com/downloads.html](https://loncoo.com/downloads.html) 或本仓库 [Releases](https://github.com/Chris-Lzy/solidworks-mcp/releases) 下载 `SolidWorks_MCP_Setup_v1.0.0.exe`。
   - 一键释放完整环境、自动探测目标电脑的 Node.js / Python (`pywin32`) / SOLIDWORKS 安装路径、可选自动执行 `pip install pywin32`、自动注册 Antigravity 与 Gemini CLI、创建桌面/开始菜单快捷方式，并内置 `loncoo.com` 在线更新检查。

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
| `GET` | `/api/status` | 获取桥接状态、上游协议、工具数量 |
| `GET` | `/api/config` | 获取当前配置与安全锁定状态 |
| `POST` | `/api/config` | 更新回环上游地址/协议或恢复默认（Stdio 命令默认锁定在 `config.json`） |
| `POST` | `/api/reconnect` | 强制重新连接并刷新工具列表 |
| `GET` | `/api/tools` | 获取全部 63 个工具列表与 JSON Schema（支持 `?refresh=1`） |
| `POST` | `/api/call` / `/api/tools/call` | 调用工具：`{ "name": "sw_status", "arguments": {}, "source": "gemini" }` |
| `GET` | `/api/logs` | 获取历史调用日志（`?limit=1..500`） |
| `DELETE` | `/api/logs` | 清空内存日志 |
| `GET` | `/api/events` | SSE 实时事件流（状态变更 + 调用日志） |
