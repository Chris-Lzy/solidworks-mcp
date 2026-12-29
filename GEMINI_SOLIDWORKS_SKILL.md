# SOLIDWORKS 2026 MCP 实时作业技能（Gemini 桌面端零弹窗 & 云端隧道指南）

当用户要求在 SOLIDWORKS 2026 中建模、查图、测量、改尺寸、打国标孔、钣金展开、装配配合或导出 STEP/PDF 时，按以下优先级执行：

---

## 方式 1（原生连接器）：云端 HTTPS MCP 隧道（推荐）

如果当前会话已接入 `solidworks-2026` 原生 MCP 连接器（通过本目录 `tunnel.bat` / 桌面「SolidWorks 云端MCP隧道(Gemini)」接入 Gemini 桌面端「自定义连接器」，或在 Antigravity / Gemini CLI 中本地 Stdio 直连），**直接调用 `sw_*` 工具即可**（共 63 个工具）。

---

## 方式 2（零弹窗免隧道）：本地文件队列热同步（`tasks/inbox/*.json` → `tasks/outbox/*.result.json`）

> **重要**：在 Gemini 桌面端 Windows 预览版中，**不要执行访问 `127.0.0.1:18766` 的 Shell/curl/Python 命令**（会被沙盒拦截或触发网络弹窗）。
> 改为**直接使用内置文件读写工具读写本目录下的 `tasks/inbox/` 和 `tasks/outbox/`** —— 全程零网络请求、零命令执行、零弹窗！只要宿主机运行着 `start.bat`（「SolidWorks MCP 控制台」），桥接服务每 `300ms` 会自动串行执行全部步骤并将结果写回 `tasks/outbox/`。

### 执行步骤
1. **检查服务就绪状态**：读取 `tasks/status.json`，确认 `"ready": true` 且 `"toolCount": 63`。
2. **下发建模/查询任务**：写入一个新文件 `tasks/inbox/<唯一任务id>.json`（例如 `tasks/inbox/job-001.json`），支持一次合并最多 100 步顺序执行：

```json
{
  "id": "job-001",
  "source": "gemini",
  "stopOnError": true,
  "steps": [
    { "name": "sw_status", "arguments": {} },
    { "name": "sw_document_new", "arguments": { "doc_type": "part" } },
    {
      "name": "sw_sketch_create",
      "arguments": {
        "plane": "Top Plane",
        "entities": [
          { "type": "center_rectangle", "cx": 0, "cy": 0, "width": 100, "height": 100 }
        ],
        "close_sketch": true
      }
    },
    { "name": "sw_feature_extrude", "arguments": { "depth": 10 } },
    { "name": "sw_model_rebuild_status", "arguments": {} },
    { "name": "sw_model_bounding_box", "arguments": {} },
    { "name": "sw_model_mass", "arguments": {} }
  ]
}
```

3. **读取执行结果**：等待 1–3 秒后读取 `tasks/outbox/job-001.result.json`，检查 `"ok": true` 及每一步的 `data` 返回值（所有调用同时实时显示在 `http://127.0.0.1:18766` 控制台右侧日志流中）。

### 常用核心工具速查（全部使用公制 `mm` / `deg`）
- 状态与文档：`sw_status`、`sw_document_new`、`sw_document_open`、`sw_document_save`、`sw_document_save_as`、`sw_document_list`
- 诊断与测量：`sw_model_tree`、`sw_model_dimensions`、`sw_model_rebuild_status`、`sw_model_bounding_box`、`sw_model_mass`、`sw_model_measure`、`sw_model_materials`、`sw_body_color`
- 草图与特征：`sw_sketch_create`（默认 `Top Plane` 自动全约束+尺寸）、`sw_sketch_read`、`sw_dimension_set`、`sw_feature_extrude`、`sw_feature_extrude_cut`、`sw_feature_revolve`、`sw_feature_fillet`、`sw_feature_chamfer`、`sw_feature_shell`、`sw_feature_hole_gb`（国标 `GB` 异型孔）
- 钣金与装配：`sw_sheetmetal_read`、`sw_sheetmetal_convert`、`sw_sheetmetal_flatten`、`sw_export_flat_pattern`、`sw_assembly_components`、`sw_assembly_insert`、`sw_component_faces`、`sw_mate_add`、`sw_mate_drive`、`sw_assembly_interference`
- 导出与属性：`sw_export_part`（STEP/STL）、`sw_export_drawing`（PDF/DWG）、`sw_property_set`、`sw_equation_set`

> 建模规范详见同目录 [RULES.md](RULES.md)（公制单位、上视基准面优先、草图 100% 完全定义禁固定、建后四项交叉校验）。
