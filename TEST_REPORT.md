# SOLIDWORKS 2026 MCP 测试报告

- 执行时间：2026-12-29T10:38:07.800Z
- 测试模式：Stdio Direct
- 统计结果：**PASS 37** / **SKIP 0** / **FAIL 0**（总计 37 项）

| 分组 | 用例 | 结果 | 耗时 (ms) | 详情 |
|---|---|---|---:|---|
| Protocol | initialize (2025-06-18) | **PASS** | 54 | solidworks-2026-mcp@2026.5.5 |
| Protocol | ping | **PASS** | 0 | pong |
| Protocol | unknown method returns -32601 | **PASS** | 1 | code=-32601 |
| Protocol | unknown tool returns -32602 | **PASS** | 0 | code=-32602 (Unknown tool: sw_nonexistent_tool) |
| Protocol | array arguments rejected with -32602 | **PASS** | 0 | code=-32602 (Tool arguments must be a JSON object) |
| Protocol | null stdin JSON does not crash server | **PASS** | 1 | survived & pong |
| Schema | tools/list validates all 63 unique tools | **PASS** | 1 | 63 unique valid tools |
| Security | sw_api_call blocks "ExitApp" | **PASS** | 292 | Blocked dangerous or blocking COM member: ExitApp |
| Security | sw_api_call blocks "IExitApp" | **PASS** | 1 | Blocked dangerous or blocking COM member: IExitApp |
| Security | sw_api_call blocks "Quit" | **PASS** | 1 | Blocked dangerous or blocking COM member: Quit |
| Security | sw_api_call blocks "CloseDoc" | **PASS** | 0 | Blocked dangerous or blocking COM member: CloseDoc |
| Security | sw_api_call blocks "CloseAllDocuments" | **PASS** | 0 | Blocked dangerous or blocking COM member: CloseAllDocuments |
| Security | sw_api_call blocks "RunMacro" | **PASS** | 1 | Blocked dangerous or blocking COM member: RunMacro |
| Security | sw_api_call blocks "RunJournalCmd" | **PASS** | 0 | Blocked dangerous or blocking COM member: RunJournalCmd |
| Security | sw_api_call blocks "OpenDocSilent" | **PASS** | 1 | Blocked dangerous or blocking COM member: OpenDocSilent |
| Security | sw_api_call blocks "SaveAs3" | **PASS** | 1 | Blocked dangerous or blocking COM member: SaveAs3 |
| Security | sw_api_call blocks "SendMsgToUser" | **PASS** | 1 | Blocked dangerous or blocking COM member: SendMsgToUser |
| Security | sw_api_call blocks " ExitApp" | **PASS** | 0 | Blocked dangerous or blocking COM member: ExitApp |
| Security | sw_api_call blocks "Foo;Bar" | **PASS** | 1 | Invalid COM member identifier: Foo;Bar |
| Security | sw_api_call blocks "__LazyMap__" | **PASS** | 1 | Invalid COM member identifier: __LazyMap__ |
| Security | sw_api_call blocks "_proc_" | **PASS** | 0 | Invalid COM member identifier: _proc_ |
| Security | sw_api_call blocks "__setattr__" | **PASS** | 1 | Invalid COM member identifier: __setattr__ |
| Live-COM | sw_status | **PASS** | 16 | rev=34.5.4, openDocs=157, hasActive=true |
| Live-COM | sw_version_info | **PASS** | 4 | rev=34.5.4, partTpl=true |
| Live-COM | sw_document_list | **PASS** | 628 | open_documents=157 |
| E2E-Modeling | sw_document_new (part) | **PASS** | 826 | title=零件24 |
| E2E-Modeling | sw_sketch_create (Top Plane 100x60 rect, fully_defined) | **PASS** | 1073 | plane=上视基准面, solve=fully_defined, entities=1 |
| E2E-Modeling | sw_feature_extrude (depth=20mm) | **PASS** | 238 | feature=凸台-拉伸1, depth_mm=20 |
| E2E-CrossVal | sw_model_rebuild_status (0 errors) | **PASS** | 74 | healthy=true |
| E2E-CrossVal | sw_model_bounding_box (100x60x20mm) | **PASS** | 2 | 100 x 60 x 20 mm |
| E2E-CrossVal | sw_model_mass (volume ~120000 mm3) | **PASS** | 10 | vol=120000 mm3, area=18400 mm2 |
| E2E-Inspect | sw_model_tree + sw_model_dimensions + sw_body_color | **PASS** | 193 | features=20, dims=5, bodies=1 |
| E2E-Props | sw_property_set + sw_property_list | **PASS** | 25 | MCP_TEST=SW2026_OK verified |
| E2E-Equations | sw_equation_set + sw_equation_list | **PASS** | 130 | count=1 |
| E2E-Configs | sw_configuration_list | **PASS** | 7 | active=默认, total=1 |
| E2E-Cleanup | sw_document_close (零件24) | **PASS** | 1011 | closed=零件24 |
| Protocol | stdout has zero non-JSON noise | **PASS** | 0 | clean |
