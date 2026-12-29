import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { UpstreamMcpClient, buildUpstreamUrl, parseUrlToUpstream } from './src/upstream-mcp.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG_PATH = path.join(__dirname, 'config.json');
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const LOG_DIR = path.join(__dirname, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'calls.jsonl');
const TASKS_INBOX_DIR = path.join(__dirname, 'tasks', 'inbox');
const TASKS_PROCESSING_DIR = path.join(__dirname, 'tasks', 'processing');
const TASKS_OUTBOX_DIR = path.join(__dirname, 'tasks', 'outbox');
const TASKS_STATUS_FILE = path.join(__dirname, 'tasks', 'status.json');
const MCP_SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const mcpHttpSessions = new Map();

const ALLOWED_MODES = new Set(['auto', 'stdio', 'streamable-http', 'sse', 'rest']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const ALLOW_STDIO_HTTP_MUTATION = process.env.BRIDGE_ALLOW_STDIO_CONFIG === '1';
const ALLOW_REMOTE_UPSTREAM = process.env.BRIDGE_ALLOW_REMOTE_UPSTREAM === '1';
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_OUTBOX_FILES = 200;

const DEFAULT_CONFIG = {
  host: '127.0.0.1',
  port: 18766,
  upstream: {
    mode: 'stdio',
    protocol: 'http',
    host: '127.0.0.1',
    port: 18765,
    path: '',
    stdioCommand: 'node',
    stdioArgs: ['./solidworks-mcp/server.mjs'],
    timeoutMs: 60000,
  },
};

function loadConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      upstream: { ...DEFAULT_CONFIG.upstream, ...(parsed.upstream || {}) },
    };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(TASKS_INBOX_DIR, { recursive: true });
fs.mkdirSync(TASKS_PROCESSING_DIR, { recursive: true });
fs.mkdirSync(TASKS_OUTBOX_DIR, { recursive: true });

let appConfig = loadConfig();

const rawHost = String(process.env.BRIDGE_HOST || appConfig.host || '127.0.0.1').trim();
const listenHost = LOOPBACK_HOSTS.has(rawHost.toLowerCase()) ? rawHost : '127.0.0.1';
const parsedPort = Number(process.env.BRIDGE_PORT || appConfig.port || 18766);
const listenPort = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 18766;

const mcp = new UpstreamMcpClient(appConfig.upstream);

const MAX_LOGS = 500;
const callLogs = [];

function loadInitialLogs() {
  if (!fs.existsSync(LOG_FILE)) return;
  try {
    const lines = fs.readFileSync(LOG_FILE, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    for (const line of lines.slice(-MAX_LOGS)) {
      try {
        callLogs.push(JSON.parse(line));
      } catch {}
    }
  } catch {}
}
loadInitialLogs();

const MAX_LOG_BYTES = 10 * 1024 * 1024;

function rotateLogIfNeeded() {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size >= MAX_LOG_BYTES) {
      const bak = `${LOG_FILE}.1`;
      try { fs.rmSync(bak, { force: true }); } catch {}
      fs.renameSync(LOG_FILE, bak);
    }
  } catch {}
}

function recordLog(entry) {
  callLogs.push(entry);
  if (callLogs.length > MAX_LOGS) {
    callLogs.splice(0, callLogs.length - MAX_LOGS);
  }
  try {
    rotateLogIfNeeded();
    fs.appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n', 'utf8');
  } catch {}
  broadcastSse('call', entry);
}

// SSE clients
const sseClients = new Set();

function broadcastSse(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    if (res.writableEnded || res.destroyed) {
      sseClients.delete(res);
      continue;
    }
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

function writeQueueStatusFile(status) {
  try {
    const payload = {
      ready: Boolean(status?.connected),
      connected: Boolean(status?.connected),
      toolCount: Number(status?.toolCount || 0),
      detectedProtocol: status?.detectedProtocol || 'disconnected',
      consoleUrl: `http://${listenHost}:${listenPort}`,
      mcpHttpUrl: `http://${listenHost}:${listenPort}/mcp`,
      inboxDir: 'tasks/inbox',
      outboxDir: 'tasks/outbox',
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${TASKS_STATUS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, TASKS_STATUS_FILE);
  } catch {}
}

mcp.on('status', (status) => {
  writeQueueStatusFile(status);
  broadcastSse('status', status);
});

const ssePingTimer = setInterval(() => {
  for (const res of sseClients) {
    if (res.writableEnded || res.destroyed) {
      sseClients.delete(res);
      continue;
    }
    try {
      res.write(': ping\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}, 20000);
ssePingTimer.unref();

const MAX_SSE_CLIENTS = 20;

function isLocalOrigin(origin) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && String(u.port || '') === String(listenPort);
  } catch {
    return false;
  }
}

function isLocalHostHeader(hostHeader) {
  if (!hostHeader) return true;
  const allowed = new Set([`127.0.0.1:${listenPort}`, `localhost:${listenPort}`, '127.0.0.1', 'localhost']);
  return allowed.has(String(hostHeader).toLowerCase());
}

function sendJson(res, statusCode, payload) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

async function readBodyJson(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, `Request body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new HttpError(400, `Invalid JSON body: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  return parsed;
}

function validateUpstreamConfig(u) {
  if (!ALLOWED_MODES.has(u.mode)) {
    throw new HttpError(400, `Unsupported upstream mode: ${u.mode}`);
  }
  if (u.mode !== 'stdio') {
    const proto = String(u.protocol || 'http').toLowerCase();
    if (proto !== 'http' && proto !== 'https') {
      throw new HttpError(400, `Unsupported upstream protocol: ${proto}`);
    }
    const h = String(u.host || '').trim().toLowerCase();
    if (!h) {
      throw new HttpError(400, 'Upstream host cannot be empty');
    }
    if (!ALLOW_REMOTE_UPSTREAM && !LOOPBACK_HOSTS.has(h)) {
      throw new HttpError(403, `Remote upstream host "${h}" is blocked by default (set BRIDGE_ALLOW_REMOTE_UPSTREAM=1 to allow)`);
    }
    const p = Number(u.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new HttpError(400, `Invalid upstream port: ${u.port}`);
    }
    u.protocol = proto;
    u.host = h;
    u.port = p;
  }
  const t = Number(u.timeoutMs);
  if (!Number.isFinite(t) || t < 1000 || t > 600000) {
    throw new HttpError(400, `Invalid timeoutMs (must be 1000..600000): ${u.timeoutMs}`);
  }
  u.timeoutMs = Math.trunc(t);
  return u;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  if (decoded.includes('\0')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const fullPath = path.resolve(PUBLIC_DIR, rel);
  const relCheck = path.relative(PUBLIC_DIR, fullPath);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  const stream = fs.createReadStream(fullPath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  stream.pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    if (!isLocalHostHeader(req.headers.host) || !isLocalOrigin(req.headers.origin)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden: local bridge accepts localhost requests only');
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/', `http://${req.headers.host || `${listenHost}:${listenPort}`}`);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Malformed request URL' });
      return;
    }
    const { pathname, searchParams } = reqUrl;

    if (pathname === '/mcp' || pathname === '/mcp/') {
      if (req.method === 'DELETE') {
        const sid = String(req.headers['mcp-session-id'] || '').trim();
        if (sid) mcpHttpSessions.delete(sid);
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (req.method === 'GET') {
        sendJson(res, 405, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'Method Not Allowed: use POST /mcp for JSON-RPC Streamable HTTP' },
        });
        return;
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }

      const rpc = await readBodyJson(req);
      const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id') && rpc.id !== undefined;
      const rpcId = rpc.id;
      const rpcMethod = rpc.method;
      const rpcParams = rpc.params && typeof rpc.params === 'object' ? rpc.params : {};
      let sid = String(req.headers['mcp-session-id'] || '').trim();

      if (rpc.jsonrpc !== '2.0' || typeof rpcMethod !== 'string' || !rpcMethod) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: hasId ? (rpcId ?? null) : null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }

      if (!hasId || rpcMethod === 'notifications/initialized' || rpcMethod === 'notifications/cancelled') {
        res.writeHead(202, { 'Cache-Control': 'no-store', ...(sid ? { 'Mcp-Session-Id': sid } : {}) });
        res.end();
        return;
      }

      if (!sid || !mcpHttpSessions.has(sid)) {
        sid = crypto.randomUUID();
        mcpHttpSessions.set(sid, { createdAt: Date.now() });
        if (mcpHttpSessions.size > 64) {
          const oldestKey = mcpHttpSessions.keys().next().value;
          if (oldestKey) mcpHttpSessions.delete(oldestKey);
        }
      }
      const mcpHeaders = {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Mcp-Session-Id': sid,
      };
      const sendMcp = (payload) => {
        res.writeHead(200, mcpHeaders);
        res.end(JSON.stringify(payload));
      };

      if (rpcMethod === 'initialize') {
        if (!mcp.connected) {
          try { await mcp.connect(appConfig.upstream); } catch {}
        }
        const reqVer = typeof rpcParams.protocolVersion === 'string' ? rpcParams.protocolVersion : '';
        const negotiated = MCP_SUPPORTED_PROTOCOLS.includes(reqVer) ? reqVer : MCP_SUPPORTED_PROTOCOLS[0];
        sendMcp({
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            protocolVersion: negotiated,
            capabilities: { tools: {} },
            serverInfo: {
              name: 'solidworks-2026-mcp',
              version: '1.1.0',
            },
          },
        });
        return;
      }

      if (rpcMethod === 'ping') {
        sendMcp({ jsonrpc: '2.0', id: rpcId, result: {} });
        return;
      }

      if (rpcMethod === 'tools/list') {
        if (!mcp.connected) {
          await mcp.connect(appConfig.upstream);
        }
        sendMcp({
          jsonrpc: '2.0',
          id: rpcId,
          result: { tools: mcp.tools },
        });
        return;
      }

      if (rpcMethod === 'tools/call') {
        const toolName = typeof rpcParams.name === 'string' ? rpcParams.name.trim() : '';
        const rawToolArgs = rpcParams.arguments;
        if (!toolName) {
          sendMcp({
            jsonrpc: '2.0',
            id: rpcId,
            error: { code: -32602, message: 'Missing or invalid tool name' },
          });
          return;
        }
        if (rawToolArgs !== undefined && (!rawToolArgs || typeof rawToolArgs !== 'object' || Array.isArray(rawToolArgs))) {
          sendMcp({
            jsonrpc: '2.0',
            id: rpcId,
            error: { code: -32602, message: 'Tool arguments must be a JSON object' },
          });
          return;
        }
        const entry = await executeAndLogTool(toolName, rawToolArgs || {}, 'gemini');
        if (entry.result && typeof entry.result === 'object' && Array.isArray(entry.result.content)) {
          sendMcp({ jsonrpc: '2.0', id: rpcId, result: entry.result });
        } else if (entry.ok) {
          sendMcp({
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              content: [{ type: 'text', text: JSON.stringify(entry.result ?? {}, null, 2) }],
              isError: false,
            },
          });
        } else {
          sendMcp({
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: entry.error || 'Tool call failed' }, null, 2) }],
              isError: true,
            },
          });
        }
        return;
      }

      sendMcp({
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: -32601, message: `Method not found: ${rpcMethod}` },
      });
      return;
    }

    if (pathname === '/api/events' && req.method === 'GET') {
      if (sseClients.size >= MAX_SSE_CLIENTS) {
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Too many SSE clients');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
      });
      res.write(`event: init\ndata: ${JSON.stringify({
        status: mcp.getStatus(),
        tools: mcp.tools,
        logs: callLogs.slice(-100),
      })}\n\n`);
      sseClients.add(res);
      const cleanup = () => sseClients.delete(res);
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      return;
    }

    if (pathname === '/api/status' && req.method === 'GET') {
      sendJson(res, 200, {
        bridge: {
          host: listenHost,
          port: listenPort,
          uptimeSec: Math.floor(process.uptime()),
          logCount: callLogs.length,
          stdioConfigLocked: !ALLOW_STDIO_HTTP_MUTATION,
        },
        mcp: mcp.getStatus(),
      });
      return;
    }

    if (pathname === '/api/config' && req.method === 'GET') {
      sendJson(res, 200, {
        ...appConfig,
        host: listenHost,
        port: listenPort,
        stdioConfigLocked: !ALLOW_STDIO_HTTP_MUTATION,
        resolvedUpstreamUrl: buildUpstreamUrl(appConfig.upstream),
      });
      return;
    }

    if (pathname === '/api/config' && req.method === 'POST') {
      const body = await readBodyJson(req);
      let nextUpstream = { ...appConfig.upstream };

      if (body.resetDefault) {
        nextUpstream = structuredClone(DEFAULT_CONFIG.upstream);
      } else {
        const wantsStdioChange =
          body.stdioCommand !== undefined ||
          body.stdioArgs !== undefined;
        if (wantsStdioChange && !ALLOW_STDIO_HTTP_MUTATION) {
          const sameCmd =
            body.stdioCommand === undefined || String(body.stdioCommand) === String(appConfig.upstream.stdioCommand);
          const sameArgs =
            body.stdioArgs === undefined ||
            (Array.isArray(body.stdioArgs) &&
              JSON.stringify(body.stdioArgs.map(String)) === JSON.stringify(appConfig.upstream.stdioArgs || []));
          if (!sameCmd || !sameArgs) {
            throw new HttpError(
              403,
              'Modifying stdioCommand/stdioArgs over HTTP is disabled for security. Edit config.json directly (or set BRIDGE_ALLOW_STDIO_CONFIG=1).'
            );
          }
        }
        if (body.mode !== undefined) nextUpstream.mode = String(body.mode);
        if (body.url && typeof body.url === 'string' && body.url.trim()) {
          try {
            nextUpstream = parseUrlToUpstream(body.url, nextUpstream);
          } catch (err) {
            throw new HttpError(400, `Invalid upstream URL: ${err.message}`);
          }
        } else {
          if (body.protocol !== undefined) nextUpstream.protocol = String(body.protocol);
          if (body.host !== undefined) nextUpstream.host = String(body.host);
          if (body.port !== undefined) nextUpstream.port = Number(body.port);
          if (body.path !== undefined) nextUpstream.path = String(body.path);
        }
        if (ALLOW_STDIO_HTTP_MUTATION) {
          if (body.stdioCommand !== undefined) nextUpstream.stdioCommand = String(body.stdioCommand);
          if (Array.isArray(body.stdioArgs)) nextUpstream.stdioArgs = body.stdioArgs.map(String);
        }
        if (body.timeoutMs !== undefined) nextUpstream.timeoutMs = Number(body.timeoutMs);
      }

      validateUpstreamConfig(nextUpstream);

      appConfig = { ...appConfig, upstream: nextUpstream };
      saveConfig(appConfig);

      let connectError = null;
      try {
        await mcp.connect(appConfig.upstream);
      } catch (err) {
        connectError = err.message;
      }

      broadcastSse('tools', mcp.tools);
      sendJson(res, 200, {
        ok: !connectError,
        error: connectError,
        config: {
          ...appConfig,
          host: listenHost,
          port: listenPort,
          stdioConfigLocked: !ALLOW_STDIO_HTTP_MUTATION,
          resolvedUpstreamUrl: buildUpstreamUrl(appConfig.upstream),
        },
        mcp: mcp.getStatus(),
        tools: mcp.tools,
      });
      return;
    }

    if (pathname === '/api/reconnect' && req.method === 'POST') {
      try {
        const status = await mcp.connect(appConfig.upstream);
        broadcastSse('tools', mcp.tools);
        sendJson(res, 200, { ok: true, mcp: status, tools: mcp.tools });
      } catch (err) {
        sendJson(res, 200, { ok: false, error: err.message, mcp: mcp.getStatus(), tools: mcp.tools });
      }
      return;
    }

    if (pathname === '/api/tools' && req.method === 'GET') {
      if (searchParams.get('refresh') === '1') {
        try {
          await mcp.refreshTools();
          broadcastSse('tools', mcp.tools);
        } catch {}
      }
      sendJson(res, 200, {
        connected: mcp.connected,
        count: mcp.tools.length,
        tools: mcp.tools,
      });
      return;
    }

    if ((pathname === '/api/call' || pathname === '/api/tools/call') && req.method === 'POST') {
      const body = await readBodyJson(req);
      const toolName = String(body.name || body.tool || '').trim();
      const rawArgs = body.arguments;
      if (rawArgs !== undefined && (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        sendJson(res, 400, { ok: false, error: 'arguments 必须是 JSON 对象' });
        return;
      }
      const args = rawArgs || {};
      const source = String(body.source || 'api');

      if (!toolName) {
        sendJson(res, 400, { ok: false, error: '缺少工具名称 name' });
        return;
      }

      const entry = await executeAndLogTool(toolName, args, source);
      sendJson(res, entry.ok ? 200 : 502, entry);
      return;
    }

    if (pathname === '/api/logs' && req.method === 'GET') {
      const parsedLimit = Number(searchParams.get('limit') ?? 100);
      const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(500, Math.trunc(parsedLimit))) : 100;
      sendJson(res, 200, { count: callLogs.length, logs: callLogs.slice(-limit) });
      return;
    }

    if (pathname === '/api/logs' && req.method === 'DELETE') {
      callLogs.length = 0;
      broadcastSse('logs_cleared', { timestamp: new Date().toISOString() });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET') {
      serveStatic(req, res, pathname);
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  } catch (err) {
    const status = err instanceof HttpError ? err.statusCode : 500;
    sendJson(res, status, { ok: false, error: err.message || String(err) });
  }
});

function extractMcpErrorText(result) {
  const txt = result?.content?.[0]?.text;
  if (typeof txt === 'string' && txt.trim()) {
    try {
      const parsed = JSON.parse(txt);
      if (parsed && typeof parsed.error === 'string') return parsed.error;
    } catch {}
    return txt;
  }
  return 'MCP tool returned isError=true';
}

async function executeAndLogTool(toolName, args, source = 'api') {
  const id = crypto.randomUUID();
  const startedAt = Date.now();
  const timestamp = new Date(startedAt).toISOString();
  try {
    const result = await mcp.callTool(toolName, args);
    const durationMs = Date.now() - startedAt;
    const isToolErr = Boolean(result?.isError);
    const entry = {
      id,
      timestamp,
      source,
      tool: toolName,
      arguments: args,
      ok: !isToolErr,
      durationMs,
      result,
      error: isToolErr ? extractMcpErrorText(result) : null,
    };
    recordLog(entry);
    return entry;
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const entry = {
      id,
      timestamp,
      source,
      tool: toolName,
      arguments: args,
      ok: false,
      durationMs,
      result: null,
      error: err.message || String(err),
    };
    recordLog(entry);
    return entry;
  }
}

const MAX_QUEUE_FILE_BYTES = 512 * 1024;
const MAX_QUEUE_STEPS = 100;
const parseRetries = new Map();
let queueBusy = false;

function sanitizeJobId(rawId, fallbackName) {
  const base = String(rawId || fallbackName || 'job').replace(/\.json$/i, '');
  const clean = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  return clean || `job_${Date.now()}`;
}

function writeResultAtomic(jobId, payload) {
  const outPath = path.join(TASKS_OUTBOX_DIR, `${jobId}.result.json`);
  const tmpPath = path.join(TASKS_OUTBOX_DIR, `.${jobId}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, outPath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
  return outPath;
}

function pruneOutbox() {
  try {
    const entries = fs.readdirSync(TASKS_OUTBOX_DIR)
      .filter((f) => f.endsWith('.result.json'))
      .map((f) => {
        const full = path.join(TASKS_OUTBOX_DIR, f);
        try {
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(MAX_OUTBOX_FILES)) {
      try { fs.rmSync(stale.full, { force: true }); } catch {}
    }
  } catch {}
}

function recoverOrphanedProcessingFiles() {
  try {
    const orphans = fs.readdirSync(TASKS_PROCESSING_DIR).filter((f) => f.endsWith('.json'));
    for (const file of orphans) {
      const full = path.join(TASKS_PROCESSING_DIR, file);
      const jobId = sanitizeJobId(null, file.replace(/^\d+_/, ''));
      try {
        writeResultAtomic(jobId, {
          id: jobId,
          ok: false,
          error: `Recovered orphaned task from tasks/processing/${file} after bridge restart`,
          finishedAt: new Date().toISOString(),
          steps: [],
        });
      } catch {}
      try { fs.rmSync(full, { force: true }); } catch {}
    }
  } catch {}
}

recoverOrphanedProcessingFiles();
pruneOutbox();

async function processQueueFile(fileName) {
  const inboxPath = path.join(TASKS_INBOX_DIR, fileName);
  let stat;
  try {
    stat = fs.statSync(inboxPath);
  } catch {
    parseRetries.delete(fileName);
    return;
  }
  if (!stat.isFile()) return;
  if (stat.size === 0) {
    const tries = (parseRetries.get(fileName) || 0) + 1;
    parseRetries.set(fileName, tries);
    if (tries < 5) return;
    parseRetries.delete(fileName);
    const emptyId = sanitizeJobId(null, fileName);
    try { fs.rmSync(inboxPath, { force: true }); } catch {}
    writeResultAtomic(emptyId, {
      id: emptyId,
      ok: false,
      error: `Empty inbox file: ${fileName}`,
      finishedAt: new Date().toISOString(),
      steps: [],
    });
    return;
  }
  if (stat.size > MAX_QUEUE_FILE_BYTES) {
    parseRetries.delete(fileName);
    const bigId = sanitizeJobId(null, fileName);
    try { fs.rmSync(inboxPath, { force: true }); } catch {}
    writeResultAtomic(bigId, {
      id: bigId,
      ok: false,
      error: `Inbox file ${fileName} exceeds ${MAX_QUEUE_FILE_BYTES} bytes (${stat.size})`,
      finishedAt: new Date().toISOString(),
      steps: [],
    });
    return;
  }

  let job;
  try {
    const raw = fs.readFileSync(inboxPath, 'utf8');
    job = JSON.parse(raw);
    parseRetries.delete(fileName);
  } catch (err) {
    const tries = (parseRetries.get(fileName) || 0) + 1;
    parseRetries.set(fileName, tries);
    if (tries < 5) return;
    parseRetries.delete(fileName);
    const badId = sanitizeJobId(null, fileName);
    try { fs.rmSync(inboxPath, { force: true }); } catch {}
    writeResultAtomic(badId, {
      id: badId,
      ok: false,
      error: `Invalid JSON in inbox file ${fileName}: ${err.message}`,
      finishedAt: new Date().toISOString(),
      steps: [],
    });
    return;
  }

  if (!job || typeof job !== 'object' || Array.isArray(job)) {
    const badId = sanitizeJobId(null, fileName);
    try { fs.rmSync(inboxPath, { force: true }); } catch {}
    writeResultAtomic(badId, {
      id: badId,
      ok: false,
      error: `Inbox file ${fileName} must contain a JSON object`,
      finishedAt: new Date().toISOString(),
      steps: [],
    });
    return;
  }

  const jobId = sanitizeJobId(job.id, fileName);
  const rawSteps = Array.isArray(job.steps)
    ? job.steps
    : (job.name || job.tool ? [{ name: job.name || job.tool, arguments: job.arguments || {} }] : []);

  if (rawSteps.length > MAX_QUEUE_STEPS) {
    try { fs.rmSync(inboxPath, { force: true }); } catch {}
    writeResultAtomic(jobId, {
      id: jobId,
      ok: false,
      error: `Task has ${rawSteps.length} steps, exceeding MAX_QUEUE_STEPS (${MAX_QUEUE_STEPS}). Split into smaller batches.`,
      finishedAt: new Date().toISOString(),
      steps: [],
    });
    return;
  }

  const procPath = path.join(TASKS_PROCESSING_DIR, `${Date.now()}_${fileName}`);
  try {
    fs.renameSync(inboxPath, procPath);
  } catch {
    return;
  }

  const source = String(job.source || 'gemini');
  const stopOnError = job.stopOnError !== false;
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const stepResults = [];
  let allOk = true;

  try {
    for (let i = 0; i < rawSteps.length; i++) {
      const st = rawSteps[i] || {};
      const toolName = String(st.name || st.tool || '').trim();
      const args = st.arguments && typeof st.arguments === 'object' && !Array.isArray(st.arguments) ? st.arguments : {};
      const optional = Boolean(st.optional);
      if (!toolName) continue;

      const entry = await executeAndLogTool(toolName, args, source);
      const isToolError = !entry.ok || Boolean(entry.result?.isError);
      const structured = entry.result?.structuredContent ?? null;
      const text = entry.result?.content?.[0]?.text ?? null;
      stepResults.push({
        index: i,
        name: toolName,
        ok: !isToolError,
        durationMs: entry.durationMs,
        data: structured,
        text: structured ? undefined : text,
        error: entry.error || (isToolError ? text : null),
      });
      if (isToolError && !optional) {
        allOk = false;
        if (stopOnError) break;
      }
    }
  } finally {
    try { fs.rmSync(procPath, { force: true }); } catch {}
  }

  const outPath = writeResultAtomic(jobId, {
    id: jobId,
    ok: allOk,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
    stepCount: stepResults.length,
    steps: stepResults,
  });
  pruneOutbox();
  console.log(`[Queue] 任务 ${jobId} 执行完成 (ok=${allOk}, steps=${stepResults.length}) -> ${path.basename(outPath)}`);
}

async function drainFileQueue() {
  if (queueBusy) return;
  let files;
  try {
    files = fs.readdirSync(TASKS_INBOX_DIR)
      .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
      .sort();
  } catch {
    return;
  }
  if (files.length === 0) return;

  queueBusy = true;
  try {
    if (!mcp.connected) {
      try {
        await mcp.connect(appConfig.upstream);
      } catch {
        return;
      }
    }
    for (const file of files) {
      await processQueueFile(file);
    }
  } catch (err) {
    console.warn(`[Queue] 轮询异常: ${err.message}`);
  } finally {
    queueBusy = false;
  }
}

const queueTimer = setInterval(drainFileQueue, 300);
queueTimer.unref();

server.on('error', (err) => {
  console.error(`[Bridge] 服务监听失败 (${listenHost}:${listenPort}): ${err.message}`);
  process.exit(1);
});

server.listen(listenPort, listenHost, async () => {
  const consoleUrl = `http://${listenHost}:${listenPort}`;
  console.log(`[Bridge] Gemini x SolidWorks MCP 控制台已启动: ${consoleUrl}`);
  console.log(`[Bridge] 原生 MCP Streamable HTTP 端点: ${consoleUrl}/mcp`);
  console.log(`[Bridge] 上游目标: ${buildUpstreamUrl(appConfig.upstream)} (mode=${appConfig.upstream.mode})`);
  console.log(`[Queue] 免弹窗本地任务队列已启用: tasks/inbox -> tasks/outbox`);
  writeQueueStatusFile(mcp.getStatus());

  if (process.argv.includes('--open') && process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', '', consoleUrl], {
      shell: false,
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  }

  try {
    const status = await mcp.connect(appConfig.upstream);
    console.log(`[MCP] 已连接 (${status.detectedProtocol})，发现 ${status.toolCount} 个工具`);
    drainFileQueue();
  } catch (err) {
    console.warn(`[MCP] 启动时暂未连上上游服务: ${err.message}`);
    console.warn('[MCP] 可在网页右上角「MCP 桥接服务」中修改地址或点击重新连接。');
  }
});

let shuttingDown = false;
async function gracefulShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(ssePingTimer);
  clearInterval(queueTimer);
  for (const res of sseClients) {
    try { res.end(); } catch {}
  }
  sseClients.clear();
  try { await mcp.disconnect(); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
