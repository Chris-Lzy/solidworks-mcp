#!/usr/bin/env node
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SOLIDWORKS_2026_TOOLS } from './tool-definitions.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_PATH = path.join(__dirname, 'server.mjs');

const proc = spawn(process.execPath, [SERVER_PATH], {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});

const rl = readline.createInterface({ input: proc.stdout });
const pending = new Map();
let nextId = 1;

rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  try {
    const msg = JSON.parse(s);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, timer } = pending.get(msg.id);
      clearTimeout(timer);
      pending.delete(msg.id);
      resolve(msg);
    }
  } catch (err) {
    console.error('[NON-JSON STDOUT]', s);
  }
});

proc.stderr.on('data', (chunk) => {
  process.stderr.write(`[SERVER STDERR] ${chunk.toString('utf8')}`);
});

function rpc(method, params = {}, timeoutMs = 20000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timeout waiting for ${method}`));
    }, timeoutMs);
    pending.set(id, { resolve, timer });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, 'utf8');
  });
}

function parseToolText(resp) {
  const txt = resp?.result?.content?.[0]?.text || '';
  try { return JSON.parse(txt); } catch { return txt; }
}

const results = [];
async function runStep(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, ms: Date.now() - t0, detail });
    console.log(`[PASS] ${name} (${Date.now() - t0} ms)`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t0, error: err.message });
    console.error(`[FAIL] ${name}: ${err.message}`);
  }
}

try {
  await runStep('1. MCP initialize handshake', async () => {
    const res = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'mcp-self-test', version: '1.0.0' },
    });
    if (!res?.result?.serverInfo?.name) throw new Error('Missing serverInfo');
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    return res.result.serverInfo;
  });

  await runStep('2. MCP tools/list count & schema check', async () => {
    const res = await rpc('tools/list', {});
    const tools = res?.result?.tools || [];
    if (tools.length !== SOLIDWORKS_2026_TOOLS.length) {
      throw new Error(`Expected ${SOLIDWORKS_2026_TOOLS.length} tools, got ${tools.length}`);
    }
    const names = new Set(tools.map((t) => t.name));
    for (const req of ['sw_status', 'sw_document_new', 'sw_sketch_create', 'sw_feature_extrude', 'sw_feature_hole_gb', 'sw_body_color', 'sw_api_call']) {
      if (!names.has(req)) throw new Error(`Missing required tool: ${req}`);
    }
    return { toolCount: tools.length };
  });

  await runStep('3. Security check: sw_api_call blocks ExitApp & __LazyMap__', async () => {
    const res = await rpc('tools/call', { name: 'sw_api_call', arguments: { target: 'app', member: 'ExitApp' } });
    const d1 = parseToolText(res);
    if (!res?.result?.isError || !String(d1?.error || '').includes('Blocked')) throw new Error('Expected ExitApp to be blocked');
    const res2 = await rpc('tools/call', { name: 'sw_api_call', arguments: { target: 'app', member: '__LazyMap__', args: ['ExitApp'] } });
    const d2 = parseToolText(res2);
    if (!res2?.result?.isError || !String(d2?.error || '').includes('Invalid COM member')) throw new Error('Expected __LazyMap__ to be blocked');
    return { exitApp: d1, dunder: d2 };
  });

  await runStep('4. Live SOLIDWORKS 2026 COM check (sw_status)', async () => {
    const res = await rpc('tools/call', { name: 'sw_status', arguments: {} });
    const data = parseToolText(res);
    console.log('       sw_status =>', JSON.stringify(data));
    if (res?.result?.isError) throw new Error(data?.error || 'sw_status returned error');
    return data;
  });

  await runStep('5. Live SOLIDWORKS version & document list', async () => {
    const vRes = await rpc('tools/call', { name: 'sw_version_info', arguments: {} });
    const dRes = await rpc('tools/call', { name: 'sw_document_list', arguments: {} });
    const vData = parseToolText(vRes);
    const dData = parseToolText(dRes);
    console.log('       sw_version_info =>', JSON.stringify(vData));
    console.log('       sw_document_list =>', JSON.stringify(dData));
    if (vRes?.result?.isError) throw new Error(vData?.error || 'SolidWorks not running');
    return { revision: vData.revision, openDocs: dData.count };
  });
} finally {
  proc.kill();
}

const passed = results.filter((r) => r.ok).length;
console.log(`\nSummary: ${passed}/${results.length} checks passed.`);
process.exit(passed === results.length ? 0 : 1);
