#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SOLIDWORKS_2026_TOOLS } from './tool-definitions.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PS_WORKER_SCRIPT = path.join(__dirname, 'sw-com-worker.ps1');
const PY_WORKER_SCRIPT = path.join(__dirname, 'sw-com-worker.py');
const BUNDLED_WORKER_EXE = path.join(ROOT_DIR, 'runtime', 'sw-worker', 'sw-com-worker.exe');
const RUNTIME_PY_FILE = path.join(ROOT_DIR, 'runtime', 'python.path');
const API_LOG_DIR = path.join(ROOT_DIR, 'logs');
const API_LOG_FILE = path.join(API_LOG_DIR, 'api-calls.log');
const MAX_API_LOG_BYTES = 5 * 1024 * 1024;
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const TOOL_MAP = new Map(SOLIDWORKS_2026_TOOLS.map((t) => [t.name, t]));

fs.mkdirSync(API_LOG_DIR, { recursive: true });

function readSavedPythonPath() {
  try {
    if (fs.existsSync(RUNTIME_PY_FILE)) {
      const p = fs.readFileSync(RUNTIME_PY_FILE, 'utf8').trim().replace(/^"|"$/g, '');
      if (p && fs.existsSync(p)) return p;
    }
  } catch {}
  return null;
}

function detectPythonWithWin32Com() {
  const localVenv = path.join(ROOT_DIR, '.venv', 'Scripts', 'python.exe');
  const savedPy = readSavedPythonPath();
  const candidates = [
    process.env.SW_MCP_PYTHON,
    savedPy,
    localVenv,
    'python',
    'py',
  ].filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx);

  for (const exe of candidates) {
    if ((exe.includes('\\') || exe.includes('/')) && !fs.existsSync(exe)) continue;
    try {
      const check = spawnSync(
        exe,
        ['-c', 'import sys, pythoncom, win32com.client; print(sys.executable)'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
          timeout: 4500,
        }
      );
      if (check.status === 0) {
        // Resolve the real python.exe (avoids py.exe launcher wrapper leaving orphan python.exe on kill)
        const resolved = (check.stdout || '').trim().split(/\r?\n/).pop()?.trim();
        if (resolved && fs.existsSync(resolved)) return resolved;
        return exe;
      }
    } catch {}
  }
  return null;
}

let backendResolved = false;
let resolvedBackend = null;

function getComBackend() {
  if (!backendResolved) {
    backendResolved = true;
    const explicitExe = process.env.SW_MCP_WORKER_EXE;
    if (explicitExe && fs.existsSync(explicitExe)) {
      resolvedBackend = { kind: 'exe', exe: explicitExe };
    } else if (!process.env.SW_MCP_PYTHON && fs.existsSync(BUNDLED_WORKER_EXE)) {
      resolvedBackend = { kind: 'exe', exe: BUNDLED_WORKER_EXE };
    } else {
      const pyExe = detectPythonWithWin32Com();
      if (pyExe && fs.existsSync(PY_WORKER_SCRIPT)) {
        resolvedBackend = { kind: 'python', exe: pyExe };
      } else {
        resolvedBackend = { kind: 'powershell' };
      }
    }
    const desc =
      resolvedBackend.kind === 'exe'
        ? `bundled-win32com-exe (${resolvedBackend.exe})`
        : resolvedBackend.kind === 'python'
          ? `python-win32com (${resolvedBackend.exe})`
          : 'powershell-fallback';
    process.stderr.write(`[solidworks-2026-mcp] COM backend: ${desc}\n`);
  }
  return resolvedBackend;
}

function appendApiLog(line) {
  try {
    if (fs.existsSync(API_LOG_FILE) && fs.statSync(API_LOG_FILE).size >= MAX_API_LOG_BYTES) {
      const bak = `${API_LOG_FILE}.1`;
      try { fs.rmSync(bak, { force: true }); } catch {}
      try { fs.renameSync(API_LOG_FILE, bak); } catch {}
    }
    fs.appendFileSync(API_LOG_FILE, line, 'utf8');
  } catch {}
}

class SolidWorksComBridge {
  constructor() {
    this.proc = null;
    this.pending = new Map();
    this.nextId = 1;
    this.queue = Promise.resolve();
  }

  rejectPendingFor(child, reason) {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.child === child) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error(reason));
      }
    }
  }

  ensureStarted() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }

    const backend = getComBackend();
    let child;
    if (backend.kind === 'exe') {
      child = spawn(backend.exe, [], {
        cwd: path.dirname(backend.exe),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } else if (backend.kind === 'python') {
      child = spawn(backend.exe, ['-X', 'utf8', '-u', PY_WORKER_SCRIPT], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } else {
      const psExe = process.env.SystemRoot
        ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        : 'powershell.exe';

      child = spawn(
        psExe,
        ['-STA', '-NoProfile', '-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PS_WORKER_SCRIPT],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        }
      );
    }

    this.proc = child;

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        process.stderr.write(`[sw-worker stdout] ${trimmed}\n`);
        return;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        if (msg.ok) {
          entry.resolve(msg.data);
        } else {
          entry.reject(new Error(msg.error || 'SolidWorks COM call failed'));
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      process.stderr.write(`[sw-worker stderr] ${chunk.toString('utf8')}`);
    });

    child.stdin.on('error', (err) => {
      this.rejectPendingFor(child, `SolidWorks COM worker stdin error: ${err.message}`);
      if (this.proc === child) this.proc = null;
    });

    child.on('error', (err) => {
      rl.close();
      this.rejectPendingFor(child, `SolidWorks COM worker spawn error: ${err.message}`);
      if (this.proc === child) this.proc = null;
    });

    child.on('exit', (code, signal) => {
      rl.close();
      this.rejectPendingFor(
        child,
        `SolidWorks COM worker exited (code=${code}, signal=${signal || 'none'})`
      );
      if (this.proc === child) {
        this.proc = null;
      }
    });

    return child;
  }

  invoke(tool, args = {}, timeoutMs = 60000) {
    const run = () =>
      new Promise((resolve, reject) => {
        let child;
        try {
          child = this.ensureStarted();
        } catch (err) {
          reject(err);
          return;
        }
        const id = this.nextId++;
        const timer = setTimeout(() => {
          this.pending.delete(id);
          this.killChild(child);
          reject(new Error(`SolidWorks tool ${tool} timed out after ${timeoutMs}ms (worker restarted; check for SOLIDWORKS modal dialogs)`));
        }, timeoutMs);

        this.pending.set(id, { resolve, reject, timer, child });
        const payload = JSON.stringify({ id, tool, args });
        try {
          child.stdin.write(`${payload}\n`, 'utf8');
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          this.killChild(child);
          reject(new Error(`Failed to write to COM worker: ${err.message}`));
        }
      });

    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  killChild(child) {
    if (!child) return;
    if (this.proc === child) {
      this.proc = null;
    }
    try { child.kill(); } catch {}
  }

  close() {
    const child = this.proc;
    this.proc = null;
    if (child) {
      this.rejectPendingFor(child, 'SolidWorks COM worker closed');
      try { child.kill(); } catch {}
    }
  }
}

const com = new SolidWorksComBridge();

function writeResponse(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`, 'utf8');
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function validateToolArgs(toolDef, rawArgs) {
  if (rawArgs === undefined) return { ok: true, args: {} };
  if (!isPlainObject(rawArgs)) {
    return { ok: false, message: 'Tool arguments must be a JSON object' };
  }
  const required = Array.isArray(toolDef.inputSchema?.required) ? toolDef.inputSchema.required : [];
  for (const key of required) {
    if (!(key in rawArgs) || rawArgs[key] === undefined || rawArgs[key] === null) {
      return { ok: false, message: `Missing required parameter: ${key}` };
    }
  }
  return { ok: true, args: rawArgs };
}

async function handleRequest(msg) {
  if (!isPlainObject(msg)) {
    writeResponse({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request: expected JSON object' },
    });
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const id = msg.id;
  const method = msg.method;
  const params = msg.params;

  if (msg.jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
    if (hasId) {
      writeResponse({
        jsonrpc: '2.0',
        id: id ?? null,
        error: { code: -32600, message: 'Invalid Request: missing valid jsonrpc/method' },
      });
    }
    return;
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled' || !hasId) {
    return;
  }

  if (method === 'initialize') {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
    const negotiated = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
    writeResponse({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiated,
        capabilities: { tools: {} },
        serverInfo: {
          name: 'solidworks-2026-mcp',
          version: '2026.5.5',
        },
      },
    });
    return;
  }

  if (method === 'ping') {
    writeResponse({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    writeResponse({
      jsonrpc: '2.0',
      id,
      result: { tools: SOLIDWORKS_2026_TOOLS },
    });
    return;
  }

  if (method === 'tools/call') {
    const name = params?.name;
    if (typeof name !== 'string' || !name.trim()) {
      writeResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Missing or invalid tool name' },
      });
      return;
    }

    const toolDef = TOOL_MAP.get(name);
    if (!toolDef) {
      writeResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown tool: ${name}` },
      });
      return;
    }

    const validation = validateToolArgs(toolDef, params?.arguments);
    if (!validation.ok) {
      writeResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: validation.message },
      });
      return;
    }
    const args = validation.args;

    if (name === 'sw_api_call') {
      appendApiLog(`${new Date().toISOString()} sw_api_call ${JSON.stringify(args)}\n`);
    }

    try {
      const data = await com.invoke(name, args);
      const resultPayload = {
        content: [
          {
            type: 'text',
            text: JSON.stringify(data, null, 2),
          },
        ],
        isError: false,
      };
      if (isPlainObject(data)) {
        resultPayload.structuredContent = data;
      }
      writeResponse({
        jsonrpc: '2.0',
        id,
        result: resultPayload,
      });
    } catch (err) {
      writeResponse({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: false, error: err.message || String(err) }, null, 2),
            },
          ],
          isError: true,
        },
      });
    }
    return;
  }

  writeResponse({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    writeResponse({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: `Parse error: ${err.message}` },
    });
    return;
  }
  handleRequest(msg).catch((err) => {
    if (isPlainObject(msg) && msg.id !== undefined) {
      writeResponse({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: err.message || String(err) },
      });
    }
  });
});

function shutdown() {
  com.close();
  process.exit(0);
}

rl.on('close', shutdown);
process.stdin.on('end', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => { com.close(); });
