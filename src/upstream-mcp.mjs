import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_PROTOCOL_VERSION = '2025-06-18';

export function buildUpstreamUrl(upstream = {}) {
  if (upstream.url && typeof upstream.url === 'string' && upstream.url.trim()) {
    return upstream.url.trim().replace(/\/+$/, '');
  }
  const protocol = (upstream.protocol || 'http').replace(/:$/, '');
  const host = upstream.host || '127.0.0.1';
  const port = upstream.port ? `:${upstream.port}` : '';
  const p = upstream.path ? `/${String(upstream.path).replace(/^\/+/, '')}` : '';
  return `${protocol}://${host}${port}${p}`.replace(/\/+$/, '');
}

export function parseUrlToUpstream(urlString, existing = {}) {
  const parsed = new URL(urlString.trim());
  return {
    ...existing,
    protocol: parsed.protocol.replace(/:$/, ''),
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80),
    path: parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, ''),
  };
}

function parseSseJsonRpc(text) {
  const messages = [];
  const lines = text.split(/\r?\n/);
  let dataBuf = [];
  for (const line of lines) {
    if (line.startsWith('data:')) {
      dataBuf.push(line.slice(5).trim());
    } else if (line.trim() === '' && dataBuf.length > 0) {
      const raw = dataBuf.join('\n');
      dataBuf = [];
      try {
        messages.push(JSON.parse(raw));
      } catch {}
    }
  }
  if (dataBuf.length > 0) {
    try {
      messages.push(JSON.parse(dataBuf.join('\n')));
    } catch {}
  }
  return messages;
}

function normalizeToolsList(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && Array.isArray(raw.tools)) {
    list = raw.tools;
  } else if (raw && raw.result && Array.isArray(raw.result.tools)) {
    list = raw.result.tools;
  } else if (raw && raw.data && Array.isArray(raw.data.tools)) {
    list = raw.data.tools;
  } else if (raw && raw.data && Array.isArray(raw.data)) {
    list = raw.data;
  }
  return list
    .filter((t) => t && (t.name || t.tool))
    .map((t) => ({
      name: t.name || t.tool,
      description: t.description || t.summary || '',
      inputSchema: t.inputSchema || t.input_schema || t.parameters || { type: 'object', properties: {} },
    }));
}

export class UpstreamMcpClient extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.connected = false;
    this.detectedProtocol = 'disconnected';
    this.endpointPath = '';
    this.restSpec = null;
    this.sessionId = null;
    this.serverInfo = null;
    this.tools = [];
    this.lastError = null;
    this.lastConnectedAt = null;
    this.reqId = 1;
    this._connectPromise = null;

    // Stdio state
    this.child = null;
    this.stdioBuffer = '';
    this.pendingStdio = new Map();

    // SSE state
    this.sseAbort = null;
    this.ssePostUrl = null;
    this.pendingSse = new Map();
    this._onSseEndpoint = null;
  }

  get baseUrl() {
    return buildUpstreamUrl(this.config);
  }

  getStatus() {
    return {
      connected: this.connected,
      mode: this.config.mode || 'auto',
      detectedProtocol: this.detectedProtocol,
      upstreamUrl:
        this.config.mode === 'stdio'
          ? `${this.config.stdioCommand} ${(this.config.stdioArgs || []).join(' ')}`.trim()
          : this.baseUrl,
      endpointPath: this.endpointPath,
      sessionId: this.sessionId,
      serverInfo: this.serverInfo,
      toolCount: this.tools.length,
      lastError: this.lastError,
      lastConnectedAt: this.lastConnectedAt,
    };
  }

  rejectPendingStdio(reason) {
    for (const { reject, timer } of this.pendingStdio.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    this.pendingStdio.clear();
  }

  rejectPendingSse(reason) {
    for (const { reject, timer } of this.pendingSse.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    this.pendingSse.clear();
  }

  async disconnect() {
    this.connected = false;
    this.sessionId = null;
    this.endpointPath = '';
    this.restSpec = null;
    this.detectedProtocol = 'disconnected';
    this._onSseEndpoint = null;

    if (this.sseAbort) {
      try { this.sseAbort.abort(); } catch {}
      this.sseAbort = null;
    }
    this.rejectPendingSse('SSE connection closed');
    this.ssePostUrl = null;

    const oldChild = this.child;
    this.child = null;
    if (oldChild) {
      try { oldChild.kill(); } catch {}
    }
    this.rejectPendingStdio('Stdio process closed');
  }

  async connect(newConfig) {
    if (!newConfig && this._connectPromise) {
      return this._connectPromise;
    }
    const doConnect = async () => {
      if (newConfig) {
        this.config = { ...this.config, ...newConfig };
      }
      await this.disconnect();
      this.lastError = null;
      this.tools = [];

      const mode = this.config.mode || 'auto';
      const errors = [];

      try {
        if (mode === 'stdio') {
          await this.connectStdio();
        } else if (mode === 'streamable-http') {
          await this.connectStreamableHttp();
        } else if (mode === 'sse') {
          await this.connectSse();
        } else if (mode === 'rest') {
          await this.connectRest();
        } else {
          const strategies = [
            ['streamable-http', () => this.connectStreamableHttp()],
            ['rest', () => this.connectRest()],
            ['sse', () => this.connectSse()],
          ];
          let ok = false;
          for (const [name, fn] of strategies) {
            try {
              await fn();
              ok = true;
              break;
            } catch (err) {
              errors.push(`${name}: ${err.message}`);
              await this.disconnect();
            }
          }
          if (!ok) {
            throw new Error(`自动探测失败（${errors.join(' | ')}）`);
          }
        }

        this.connected = true;
        this.lastConnectedAt = new Date().toISOString();
        this.lastError = null;
        this.emit('status', this.getStatus());
        return this.getStatus();
      } catch (err) {
        await this.disconnect();
        this.lastError = err.message || String(err);
        this.emit('status', this.getStatus());
        throw err;
      }
    };

    const p = doConnect();
    this._connectPromise = p;
    try {
      return await p;
    } finally {
      if (this._connectPromise === p) {
        this._connectPromise = null;
      }
    }
  }

  async fetchTextWithTimeout(url, options = {}) {
    const controller = new AbortController();
    const timeoutMs = this.config.timeoutMs || 30000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      const text = await res.text();
      return { res, text };
    } finally {
      clearTimeout(timer);
    }
  }

  // --- Strategy 1: MCP Streamable HTTP (JSON-RPC 2.0) ---
  async sendStreamableRpc(endpointUrl, method, params = {}, isNotification = false) {
    const id = isNotification ? undefined : this.reqId++;
    const payload = isNotification
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id, method, params };

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }

    const { res, text } = await this.fetchTextWithTimeout(endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;

    if (isNotification) {
      return null;
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${text.slice(0, 160)}`);
    }

    const contentType = res.headers.get('content-type') || '';
    let msg = null;

    if (contentType.includes('text/event-stream')) {
      const msgs = parseSseJsonRpc(text);
      msg = msgs.find((m) => m.id === id) || null;
    } else if (text.trim()) {
      msg = JSON.parse(text);
    }

    if (!msg) {
      throw new Error('Empty or unmatched JSON-RPC response');
    }
    if (msg.error) {
      throw new Error(msg.error.message || JSON.stringify(msg.error));
    }
    return msg.result;
  }

  async connectStreamableHttp() {
    const base = this.baseUrl;
    const candidates = base.endsWith('/mcp') ? [base] : [`${base}/mcp`, base];
    let lastErr = null;

    for (const candidate of candidates) {
      try {
        this.sessionId = null;
        const initResult = await this.sendStreamableRpc(candidate, 'initialize', {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'gemini-solidworks-bridge', version: '1.0.0' },
        });
        this.serverInfo = initResult?.serverInfo || initResult || null;
        await this.sendStreamableRpc(candidate, 'notifications/initialized', {}, true).catch(() => {});
        const toolsRes = await this.sendStreamableRpc(candidate, 'tools/list', {});
        this.tools = normalizeToolsList(toolsRes);
        this.endpointPath = candidate;
        this.detectedProtocol = 'streamable-http';
        return;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Streamable HTTP handshake failed');
  }

  // --- Strategy 2: REST Bridge ---
  async connectRest() {
    const base = this.baseUrl;
    const toolEndpoints = ['/api/mcp/tools', '/tools', '/api/tools', '/mcp/tools', '/v1/tools'];
    let discoveredTools = null;
    let toolsUrl = null;

    try {
      const { res: healthRes, text: healthTxt } = await this.fetchTextWithTimeout(`${base}/api/mcp/health`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (healthRes.ok && (healthRes.headers.get('content-type') || '').includes('json')) {
        const healthData = JSON.parse(healthTxt || '{}');
        if (healthData && healthData.connected === false) {
          await this.fetchTextWithTimeout(`${base}/api/mcp/connect`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: '{}',
          }).catch(() => {});
        }
      }
    } catch {}

    for (const p of toolEndpoints) {
      try {
        const { res, text } = await this.fetchTextWithTimeout(`${base}${p}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) continue;
        const ct = res.headers.get('content-type') || '';
        if (!ct.includes('json')) continue;
        const data = JSON.parse(text || '{}');
        const normalized = normalizeToolsList(data);
        if (normalized.length > 0 || Array.isArray(data.tools)) {
          discoveredTools = normalized;
          toolsUrl = p;
          break;
        }
      } catch {}
    }

    if (discoveredTools === null) {
      throw new Error('未发现 REST /api/mcp/tools 或 /tools 接口');
    }

    let info = null;
    for (const p of ['/api/mcp/health', '/health', '/status', '/api/status', '/']) {
      try {
        const { res, text } = await this.fetchTextWithTimeout(`${base}${p}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        });
        if (res.ok && (res.headers.get('content-type') || '').includes('json')) {
          info = JSON.parse(text || '{}');
          break;
        }
      } catch {}
    }

    const prefix = toolsUrl.replace(/\/tools$/, '');
    this.restSpec = {
      toolsPath: toolsUrl,
      callCandidates: [
        `${prefix}/call`,
        '/api/mcp/call',
        `${prefix}/tools/call`,
        '/call',
        '/api/call',
        '/mcp/call',
        '/tool',
      ].filter((v, idx, arr) => arr.indexOf(v) === idx),
      activeCallPath: null,
    };
    this.tools = discoveredTools;
    this.serverInfo = info;
    this.endpointPath = `${base}${toolsUrl}`;
    this.detectedProtocol = 'rest';
  }

  async callRestTool(name, args) {
    const base = this.baseUrl;
    const paths = this.restSpec.activeCallPath
      ? [this.restSpec.activeCallPath]
      : [...this.restSpec.callCandidates, `/tools/${encodeURIComponent(name)}`, `/api/tools/${encodeURIComponent(name)}`];

    let lastErr = null;
    for (const p of paths) {
      const isNamedPath = p.endsWith(`/${encodeURIComponent(name)}`);
      const body = isNamedPath
        ? JSON.stringify({ arguments: args, params: args })
        : JSON.stringify({ name, tool: name, arguments: args, params: args });

      const { res, text } = await this.fetchTextWithTimeout(`${base}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body,
      });

      if (res.status === 404 || res.status === 405) {
        lastErr = new Error(`POST ${p} -> ${res.status}`);
        if (this.restSpec.activeCallPath) throw lastErr;
        continue;
      }

      let data;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { text };
      }
      if (!res.ok) {
        throw new Error(data?.error?.message || data?.error || data?.message || `HTTP ${res.status}`);
      }
      if (!isNamedPath) {
        this.restSpec.activeCallPath = p;
      }
      return data;
    }
    throw lastErr || new Error('REST 工具调用端点探测失败');
  }

  // --- Strategy 3: Legacy MCP HTTP+SSE ---
  async connectSse() {
    const base = this.baseUrl;
    const sseUrl = base.endsWith('/sse') ? base : `${base}/sse`;
    const abortCtrl = new AbortController();
    this.sseAbort = abortCtrl;

    const connectTimer = setTimeout(() => abortCtrl.abort(), Math.min(this.config.timeoutMs || 30000, 10000));
    let res;
    try {
      res = await fetch(sseUrl, {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        signal: abortCtrl.signal,
      });
    } finally {
      clearTimeout(connectTimer);
    }

    if (!res.ok || !res.body) {
      throw new Error(`SSE HTTP ${res.status}`);
    }

    const endpointPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._onSseEndpoint = null;
        reject(new Error('等待 SSE endpoint 超时'));
      }, 6000);
      this._onSseEndpoint = (ep) => {
        clearTimeout(timer);
        this._onSseEndpoint = null;
        resolve(ep);
      };
    });

    this.consumeSseStream(res.body, sseUrl, abortCtrl);
    const postEndpoint = await endpointPromise;
    this.ssePostUrl = new URL(postEndpoint, sseUrl).toString();

    const initRes = await this.sendSseRpc('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'gemini-solidworks-bridge', version: '1.0.0' },
    });
    this.serverInfo = initRes?.serverInfo || initRes || null;
    await this.sendSseRpc('notifications/initialized', {}, true).catch(() => {});
    const toolsRes = await this.sendSseRpc('tools/list', {});
    this.tools = normalizeToolsList(toolsRes);
    this.endpointPath = sseUrl;
    this.detectedProtocol = 'sse';
  }

  async consumeSseStream(body, sseUrl, abortCtrl) {
    const decoder = new TextDecoder();
    let buffer = '';
    let eventName = 'message';
    let dataLines = [];

    try {
      for await (const chunk of body) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
          } else if (line.trim() === '') {
            if (dataLines.length > 0) {
              const payload = dataLines.join('\n');
              dataLines = [];
              if (eventName === 'endpoint' && this._onSseEndpoint) {
                this._onSseEndpoint(payload);
              } else {
                try {
                  const msg = JSON.parse(payload);
                  if (msg.id !== undefined && this.pendingSse.has(msg.id)) {
                    const { resolve, reject, timer } = this.pendingSse.get(msg.id);
                    clearTimeout(timer);
                    this.pendingSse.delete(msg.id);
                    if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
                    else resolve(msg.result);
                  }
                } catch {}
              }
            }
            eventName = 'message';
          }
        }
      }
    } catch {
      // handled in finally
    } finally {
      if (this.sseAbort === abortCtrl) {
        this.rejectPendingSse(`SSE 流已断开 (${sseUrl})`);
        if (this.connected && this.detectedProtocol === 'sse') {
          this.connected = false;
          this.lastError = `SSE 流已断开 (${sseUrl})`;
          this.emit('status', this.getStatus());
        }
      }
    }
  }

  async sendSseRpc(method, params = {}, isNotification = false) {
    const id = isNotification ? undefined : this.reqId++;
    const payload = isNotification
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id, method, params };

    let waitPromise = null;
    if (!isNotification) {
      waitPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingSse.delete(id);
          reject(new Error(`SSE RPC ${method} 超时`));
        }, this.config.timeoutMs || 30000);
        this.pendingSse.set(id, { resolve, reject, timer });
      });
      // Prevent unhandled rejection if POST throws or response rejects before await
      waitPromise.catch(() => {});
    }

    try {
      const { res } = await this.fetchTextWithTimeout(this.ssePostUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        throw new Error(`SSE POST HTTP ${res.status}`);
      }
    } catch (err) {
      if (!isNotification && this.pendingSse.has(id)) {
        const entry = this.pendingSse.get(id);
        clearTimeout(entry.timer);
        this.pendingSse.delete(id);
      }
      throw err;
    }

    return waitPromise;
  }

  // --- Strategy 4: Stdio MCP ---
  async connectStdio() {
    let cmd = (this.config.stdioCommand || '').trim();
    if (!cmd) {
      throw new Error('Stdio 模式需要填写可执行文件路径或命令');
    }
    if (cmd.toLowerCase() === 'node' || cmd.toLowerCase() === 'node.exe') {
      cmd = process.execPath;
    }
    const rawArgs = Array.isArray(this.config.stdioArgs) ? this.config.stdioArgs : [];
    const args = rawArgs.map((a) => {
      const s = String(a);
      return (s.startsWith('./') || s.startsWith('.\\') || s.startsWith('../') || s.startsWith('..\\'))
        ? path.resolve(ROOT_DIR, s)
        : s;
    });

    const child = spawn(cmd, args, {
      cwd: ROOT_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.stdioBuffer = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (this.child !== child) return;
      this.stdioBuffer += chunk;
      const lines = this.stdioBuffer.split(/\r?\n/);
      this.stdioBuffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && this.pendingStdio.has(msg.id)) {
            const { resolve, reject, timer } = this.pendingStdio.get(msg.id);
            clearTimeout(timer);
            this.pendingStdio.delete(msg.id);
            if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else resolve(msg.result);
          }
        } catch {}
      }
    });

    // Always drain stderr to prevent Windows anonymous pipe buffer deadlock
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const text = chunk.trim();
      if (text) {
        console.warn(`[MCP stderr] ${text}`);
      }
    });

    child.stdin.on('error', (err) => {
      if (this.child !== child) return;
      this.rejectPendingStdio(`Stdio stdin error: ${err.message}`);
    });

    child.on('error', (err) => {
      if (this.child !== child) return;
      this.child = null;
      this.rejectPendingStdio(`Stdio spawn error: ${err.message}`);
      if (this.connected && this.detectedProtocol === 'stdio') {
        this.connected = false;
        this.lastError = `Stdio 启动失败: ${err.message}`;
        this.emit('status', this.getStatus());
      }
    });

    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.rejectPendingStdio(`Stdio 进程已退出 (code=${code}, signal=${signal || 'none'})`);
      if (this.connected && this.detectedProtocol === 'stdio') {
        this.connected = false;
        this.lastError = `Stdio 进程已退出 (code=${code})`;
        this.emit('status', this.getStatus());
      }
    });

    const initRes = await this.sendStdioRpc('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'gemini-solidworks-bridge', version: '1.0.0' },
    });
    this.serverInfo = initRes?.serverInfo || initRes || null;
    this.sendStdioNotification('notifications/initialized', {});
    const toolsRes = await this.sendStdioRpc('tools/list', {});
    this.tools = normalizeToolsList(toolsRes);
    this.endpointPath = `${cmd} ${args.join(' ')}`.trim();
    this.detectedProtocol = 'stdio';
  }

  sendStdioNotification(method, params = {}) {
    if (!this.child?.stdin?.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {}
  }

  sendStdioRpc(method, params = {}) {
    if (!this.child?.stdin?.writable) {
      return Promise.reject(new Error('Stdio 进程未就绪'));
    }
    const id = this.reqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStdio.delete(id);
        reject(new Error(`Stdio RPC ${method} 超时`));
      }, this.config.timeoutMs || 30000);
      this.pendingStdio.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pendingStdio.delete(id);
        reject(new Error(`Stdio 写入失败: ${err.message}`));
      }
    });
  }

  // --- Unified Tool Execution ---
  async refreshTools() {
    if (!this.connected) {
      await this.connect();
      return this.tools;
    }
    if (this.detectedProtocol === 'streamable-http') {
      const res = await this.sendStreamableRpc(this.endpointPath, 'tools/list', {});
      this.tools = normalizeToolsList(res);
    } else if (this.detectedProtocol === 'sse') {
      const res = await this.sendSseRpc('tools/list', {});
      this.tools = normalizeToolsList(res);
    } else if (this.detectedProtocol === 'stdio') {
      const res = await this.sendStdioRpc('tools/list', {});
      this.tools = normalizeToolsList(res);
    } else if (this.detectedProtocol === 'rest') {
      const { text } = await this.fetchTextWithTimeout(`${this.baseUrl}${this.restSpec.toolsPath}`);
      const data = JSON.parse(text || '{}');
      this.tools = normalizeToolsList(data);
    }
    this.emit('status', this.getStatus());
    return this.tools;
  }

  async callTool(name, args = {}) {
    if (!this.connected) {
      await this.connect();
    }
    if (this.detectedProtocol === 'streamable-http') {
      return this.sendStreamableRpc(this.endpointPath, 'tools/call', { name, arguments: args });
    }
    if (this.detectedProtocol === 'sse') {
      return this.sendSseRpc('tools/call', { name, arguments: args });
    }
    if (this.detectedProtocol === 'stdio') {
      return this.sendStdioRpc('tools/call', { name, arguments: args });
    }
    if (this.detectedProtocol === 'rest') {
      return this.callRestTool(name, args);
    }
    throw new Error('上游 MCP 尚未连接');
  }
}
