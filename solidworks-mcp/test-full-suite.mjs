#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SOLIDWORKS_2026_TOOLS } from './tool-definitions.mjs';

const EXPECTED_TOOL_COUNT = SOLIDWORKS_2026_TOOLS.length;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(__dirname, 'server.mjs');
const REPORT_PATH = path.join(ROOT_DIR, 'TEST_REPORT.md');

const args = new Set(process.argv.slice(2));
const useBridge = args.has('--bridge');
const skipModeling = args.has('--no-modeling');

const results = [];

function record(group, name, status, ms, detail) {
  results.push({ group, name, status, ms, detail });
  const icon = status === 'PASS' ? '[PASS]' : status === 'SKIP' ? '[SKIP]' : '[FAIL]';
  console.log(`${icon} [${group}] ${name} (${ms} ms)${detail ? ' -> ' + detail : ''}`);
}

async function runCheck(group, name, fn) {
  const t0 = Date.now();
  try {
    const out = await fn();
    record(group, name, 'PASS', Date.now() - t0, typeof out === 'string' ? out : JSON.stringify(out));
    return { ok: true, out };
  } catch (err) {
    if (err && err.skipReason) {
      record(group, name, 'SKIP', Date.now() - t0, err.skipReason);
      return { ok: false, skipped: true, error: err.skipReason };
    }
    record(group, name, 'FAIL', Date.now() - t0, err.message || String(err));
    return { ok: false, error: err.message || String(err) };
  }
}

function skip(reason) {
  const e = new Error(reason);
  e.skipReason = reason;
  throw e;
}

function createStdioClient() {
  const proc = spawn(process.execPath, [SERVER_PATH], {
    cwd: ROOT_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const rl = readline.createInterface({ input: proc.stdout });
  const pending = new Map();
  let nextId = 1;
  let stdoutNoise = [];

  rl.on('line', (line) => {
    const s = line.trim();
    if (!s) return;
    try {
      const msg = JSON.parse(s);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    } catch {
      stdoutNoise.push(s);
    }
  });

  let stderrLines = [];
  proc.stderr.on('data', (chunk) => {
    stderrLines.push(chunk.toString('utf8'));
  });

  function sendRaw(rawLine) {
    proc.stdin.write(`${rawLine}\n`, 'utf8');
  }

  function rpc(method, params = {}, timeoutMs = 25000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout (${timeoutMs}ms): ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, 'utf8');
    });
  }

  function notify(method, params = {}) {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`, 'utf8');
  }

  async function callTool(name, toolArgs = {}) {
    const resp = await rpc('tools/call', { name, arguments: toolArgs });
    if (resp?.error) {
      return { resp, isError: true, data: { ok: false, error: resp.error.message, code: resp.error.code } };
    }
    const txt = resp?.result?.content?.[0]?.text || '';
    let parsed = txt;
    try { parsed = JSON.parse(txt); } catch {}
    return { resp, isError: Boolean(resp?.result?.isError), data: parsed };
  }

  return {
    rpc,
    notify,
    sendRaw,
    callTool,
    getNoise: () => stdoutNoise,
    getStderr: () => stderrLines.join(''),
    close: () => {
      try { proc.stdin.end(); } catch {}
      setTimeout(() => { try { proc.kill(); } catch {} }, 300).unref();
    },
  };
}

async function runBridgeMode() {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'config.json'), 'utf8'));
  const scheme = 'http';
  const base = `${scheme}://${cfg.host || '127.0.0.1'}:${cfg.port || 18766}`;

  await runCheck('Bridge', 'POST /api/reconnect (hot-reload worker)', async () => {
    const res = await fetch(`${base}/api/reconnect`, { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data?.ok) throw new Error(data?.error || 'reconnect failed');
    return `protocol=${data.mcp?.detectedProtocol}, tools=${data.mcp?.toolCount}`;
  });

  await runCheck('Bridge', 'GET /api/status', async () => {
    const res = await fetch(`${base}/api/status`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data?.mcp?.connected) throw new Error(`MCP not connected: ${data?.mcp?.lastError || 'unknown'}`);
    return `protocol=${data.mcp.detectedProtocol}, tools=${data.mcp.toolCount}`;
  });

  await runCheck('Bridge', `GET /api/tools (${EXPECTED_TOOL_COUNT} tools)`, async () => {
    const res = await fetch(`${base}/api/tools`);
    const data = await res.json();
    if (data.count !== EXPECTED_TOOL_COUNT) throw new Error(`Expected ${EXPECTED_TOOL_COUNT} tools, got ${data.count}`);
    return `count=${data.count}`;
  });

  async function bridgeCall(name, toolArgs = {}) {
    const res = await fetch(`${base}/api/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, arguments: toolArgs, source: 'gemini' }),
    });
    const entry = await res.json();
    const txt = entry?.result?.content?.[0]?.text || '';
    let parsed = entry?.result?.structuredContent ?? txt;
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch {}
    }
    return {
      ok: Boolean(entry.ok) && !entry?.result?.isError,
      isError: !entry.ok || Boolean(entry?.result?.isError),
      data: parsed,
      rawError: entry.error,
    };
  }

  await runSecurityChecks(bridgeCall);
  await runLiveSolidWorksChecks(bridgeCall);

  await runCheck('Bridge', 'GET /api/logs records Gemini calls', async () => {
    const res = await fetch(`${base}/api/logs?limit=20`);
    const data = await res.json();
    const geminiCalls = (data.logs || []).filter((l) => l.source === 'gemini');
    if (geminiCalls.length === 0) throw new Error('No gemini-sourced logs recorded');
    return `total_logs=${data.count}, gemini_recent=${geminiCalls.length}`;
  });
}

async function runSecurityChecks(callTool) {
  const blockedMembers = [
    'ExitApp', 'IExitApp', 'Quit', 'CloseDoc', 'CloseAllDocuments',
    'RunMacro', 'RunJournalCmd', 'OpenDocSilent', 'SaveAs3',
    'SendMsgToUser', ' ExitApp', 'Foo;Bar', '__LazyMap__', '_proc_', '__setattr__',
  ];
  for (const badMember of blockedMembers) {
    await runCheck('Security', `sw_api_call blocks "${badMember}"`, async () => {
      const r = await callTool('sw_api_call', { target: 'app', member: badMember });
      const errMsg = String(r.data?.error || '');
      if (!r.isError || (!errMsg.includes('Blocked') && !errMsg.includes('Invalid COM member'))) {
        throw new Error(`Expected explicit security block for ${badMember}, got ${JSON.stringify(r.data)}`);
      }
      return errMsg;
    });
  }
}

async function runLiveSolidWorksChecks(callTool) {
  const st = await runCheck('Live-COM', 'sw_status', async () => {
    const r = await callTool('sw_status', {});
    if (r.isError || !r.data?.solidworks_running) {
      skip(r.data?.error || 'SOLIDWORKS 2026 COM not reachable in current session');
    }
    return `rev=${r.data.revision}, openDocs=${r.data.open_document_count}, hasActive=${Boolean(r.data.active_document)}`;
  });

  if (!st.ok) return;

  await runCheck('Live-COM', 'sw_version_info', async () => {
    const r = await callTool('sw_version_info', {});
    if (r.isError) throw new Error(r.data?.error || 'failed');
    return `rev=${r.data.revision}, partTpl=${Boolean(r.data.default_part_template)}`;
  });

  await runCheck('Live-COM', 'sw_document_list', async () => {
    const r = await callTool('sw_document_list', {});
    if (r.isError) throw new Error(r.data?.error || 'failed');
    return `open_documents=${r.data.count}`;
  });

  if (skipModeling) return;

  let createdTitle = null;
  try {
    const newDoc = await runCheck('E2E-Modeling', 'sw_document_new (part)', async () => {
      const r = await callTool('sw_document_new', { doc_type: 'part' });
      if (r.isError || !r.data?.created) throw new Error(r.data?.error || 'create part failed');
      createdTitle = r.data.title;
      return `title=${createdTitle}`;
    });
    if (!newDoc.ok) return;

    await runCheck('E2E-Modeling', 'sw_sketch_create (Top Plane 100x60 rect, fully_defined)', async () => {
      const r = await callTool('sw_sketch_create', {
        plane: 'Top Plane',
        entities: [{ type: 'center_rectangle', cx: 0, cy: 0, width: 100, height: 60 }],
        close_sketch: true,
      });
      if (r.isError) throw new Error(r.data?.error || 'sketch failed');
      if (r.data?.solve !== 'fully_defined') throw new Error(`Expected fully_defined sketch, got ${r.data?.solve}`);
      return `plane=${r.data.plane}, solve=${r.data.solve}, entities=${r.data.created_entities?.length}`;
    });

    await runCheck('E2E-Modeling', 'sw_feature_extrude (depth=20mm)', async () => {
      const r = await callTool('sw_feature_extrude', { depth: 20 });
      if (r.isError || !r.data?.created) throw new Error(r.data?.error || 'extrude failed');
      return `feature=${r.data.feature}, depth_mm=${r.data.depth_mm}`;
    });

    await runCheck('E2E-CrossVal', 'sw_model_rebuild_status (0 errors)', async () => {
      const r = await callTool('sw_model_rebuild_status', {});
      if (r.isError || !r.data?.healthy) throw new Error(`Rebuild issues: ${JSON.stringify(r.data)}`);
      return `healthy=${r.data.healthy}`;
    });

    await runCheck('E2E-CrossVal', 'sw_model_bounding_box (100x60x20mm)', async () => {
      const r = await callTool('sw_model_bounding_box', {});
      if (r.isError) throw new Error(r.data?.error || 'bbox failed');
      const dims = [r.data.size_mm.x, r.data.size_mm.y, r.data.size_mm.z].sort((a, b) => b - a);
      if (Math.abs(dims[0] - 100) > 0.2 || Math.abs(dims[1] - 60) > 0.2 || Math.abs(dims[2] - 20) > 0.2) {
        throw new Error(`Unexpected bbox: ${JSON.stringify(r.data.size_mm)}`);
      }
      return `${dims[0]} x ${dims[1]} x ${dims[2]} mm`;
    });

    await runCheck('E2E-CrossVal', 'sw_model_mass (volume ~120000 mm3)', async () => {
      const r = await callTool('sw_model_mass', {});
      if (r.isError) throw new Error(r.data?.error || 'mass failed');
      if (Math.abs(r.data.volume_mm3 - 120000) > 500) {
        throw new Error(`Unexpected volume_mm3: ${r.data.volume_mm3}`);
      }
      return `vol=${r.data.volume_mm3} mm3, area=${r.data.surface_area_mm2} mm2`;
    });

    await runCheck('E2E-Inspect', 'sw_model_tree + sw_model_dimensions + sw_body_color', async () => {
      const t = await callTool('sw_model_tree', {});
      const d = await callTool('sw_model_dimensions', {});
      const b = await callTool('sw_body_color', {});
      if (t.isError || d.isError || b.isError) throw new Error('tree/dimensions/body_color failed');
      if (!(t.data.count > 0) || !(b.data.count > 0)) throw new Error('Unexpected zero features or bodies');
      return `features=${t.data.count}, dims=${d.data.count}, bodies=${b.data.count}`;
    });

    await runCheck('E2E-Props', 'sw_property_set + sw_property_list', async () => {
      const s = await callTool('sw_property_set', { name: 'MCP_TEST', value: 'SW2026_OK' });
      const l = await callTool('sw_property_list', {});
      if (s.isError || l.isError || !s.data?.ok) throw new Error('property set/list failed');
      const found = (l.data.properties || []).find((p) => p.name === 'MCP_TEST' && p.resolved === 'SW2026_OK');
      if (!found) throw new Error('Set property not found in list');
      return 'MCP_TEST=SW2026_OK verified';
    });

    await runCheck('E2E-Equations', 'sw_equation_set + sw_equation_list', async () => {
      const s = await callTool('sw_equation_set', { equation: '"L_TEST" = 100' });
      const l = await callTool('sw_equation_list', {});
      if (s.isError || l.isError || !s.data?.ok) throw new Error('equation set/list failed');
      const found = (l.data.equations || []).find((eq) => String(eq.equation || '').includes('L_TEST'));
      if (!found) throw new Error('Set equation L_TEST not found in list');
      return `count=${l.data.count}`;
    });

    await runCheck('E2E-Configs', 'sw_configuration_list', async () => {
      const r = await callTool('sw_configuration_list', {});
      if (r.isError) throw new Error(r.data?.error || 'config list failed');
      return `active=${r.data.active}, total=${r.data.configurations?.length}`;
    });
  } finally {
    if (createdTitle) {
      await runCheck('E2E-Cleanup', `sw_document_close (${createdTitle})`, async () => {
        const r = await callTool('sw_document_close', { title: createdTitle });
        if (r.isError || !r.data?.closed) throw new Error(r.data?.error || `close failed: ${JSON.stringify(r.data)}`);
        return `closed=${createdTitle}`;
      });
    }
  }
}

async function runStdioMode() {
  const client = createStdioClient();
  try {
    await runCheck('Protocol', 'initialize (2025-06-18)', async () => {
      const res = await client.rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'full-suite-tester', version: '1.0.0' },
      });
      if (res?.result?.serverInfo?.name !== 'solidworks-2026-mcp') {
        throw new Error(`Unexpected serverInfo: ${JSON.stringify(res?.result?.serverInfo)}`);
      }
      client.notify('notifications/initialized', {});
      return `${res.result.serverInfo.name}@${res.result.serverInfo.version}`;
    });

    await runCheck('Protocol', 'ping', async () => {
      const res = await client.rpc('ping', {});
      if (!res?.result) throw new Error('Empty ping result');
      return 'pong';
    });

    await runCheck('Protocol', 'unknown method returns -32601', async () => {
      const res = await client.rpc('unknown/method', {});
      if (res?.error?.code !== -32601) throw new Error(`Expected -32601, got ${JSON.stringify(res?.error)}`);
      return 'code=-32601';
    });

    await runCheck('Protocol', 'unknown tool returns -32602', async () => {
      const res = await client.rpc('tools/call', { name: 'sw_nonexistent_tool', arguments: {} });
      if (res?.error?.code !== -32602) throw new Error(`Expected -32602, got ${JSON.stringify(res)}`);
      return `code=-32602 (${res.error.message})`;
    });

    await runCheck('Protocol', 'array arguments rejected with -32602', async () => {
      const res = await client.rpc('tools/call', { name: 'sw_status', arguments: [1, 2, 3] });
      if (res?.error?.code !== -32602) throw new Error(`Expected -32602, got ${JSON.stringify(res)}`);
      return `code=-32602 (${res.error.message})`;
    });

    await runCheck('Protocol', 'null stdin JSON does not crash server', async () => {
      client.sendRaw('null');
      const res = await client.rpc('ping', {});
      if (!res?.result) throw new Error('Server did not survive null JSON line');
      return 'survived & pong';
    });

    await runCheck('Schema', `tools/list validates all ${EXPECTED_TOOL_COUNT} unique tools`, async () => {
      const res = await client.rpc('tools/list', {});
      const tools = res?.result?.tools || [];
      const names = new Set();
      for (const t of tools) {
        if (!t.name || !t.description || !t.inputSchema) {
          throw new Error(`Malformed tool schema: ${JSON.stringify(t)}`);
        }
        if (names.has(t.name)) throw new Error(`Duplicate tool name: ${t.name}`);
        names.add(t.name);
      }
      if (tools.length !== EXPECTED_TOOL_COUNT) throw new Error(`Expected ${EXPECTED_TOOL_COUNT} tools, got ${tools.length}`);
      return `${EXPECTED_TOOL_COUNT} unique valid tools`;
    });

    await runSecurityChecks(client.callTool);
    await runLiveSolidWorksChecks(client.callTool);

    await runCheck('Protocol', 'stdout has zero non-JSON noise', async () => {
      const noise = client.getNoise();
      if (noise.length > 0) throw new Error(`Non-JSON stdout lines: ${noise.join(' | ')}`);
      return 'clean';
    });
  } finally {
    client.close();
  }
}

console.log(`=== SolidWorks 2026 MCP Full Test Suite (${useBridge ? 'Bridge HTTP' : 'Stdio'}) ===`);
if (useBridge) {
  await runBridgeMode();
} else {
  await runStdioMode();
}

const passed = results.filter((r) => r.status === 'PASS').length;
const skipped = results.filter((r) => r.status === 'SKIP').length;
const failed = results.filter((r) => r.status === 'FAIL').length;

const md = [
  '# SOLIDWORKS 2026 MCP 测试报告',
  '',
  `- 执行时间：${new Date().toISOString()}`,
  `- 测试模式：${useBridge ? 'Bridge HTTP (127.0.0.1:18766)' : 'Stdio Direct'}`,
  `- 统计结果：**PASS ${passed}** / **SKIP ${skipped}** / **FAIL ${failed}**（总计 ${results.length} 项）`,
  '',
  '| 分组 | 用例 | 结果 | 耗时 (ms) | 详情 |',
  '|---|---|---|---:|---|',
  ...results.map((r) => `| ${r.group} | ${r.name} | **${r.status}** | ${r.ms} | ${String(r.detail || '').replace(/\|/g, '\\|')} |`),
  '',
].join('\n');

fs.writeFileSync(REPORT_PATH, md, 'utf8');
console.log(`\nReport written to: ${REPORT_PATH}`);
console.log(`Summary: PASS=${passed}, SKIP=${skipped}, FAIL=${failed}`);
process.exit(failed > 0 ? 1 : 0);
