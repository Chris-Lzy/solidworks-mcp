#!/usr/bin/env node
/**
 * SOLIDWORKS 2026 MCP OAuth 2.1 + PKCE Reverse Proxy (Zero external dependencies).
 *
 * Bridges a public HTTPS tunnel (localhost.run SSH TLS or Cloudflare Tunnel -> Gemini Desktop Custom Connectors)
 * to the local SolidWorks MCP Bridge Streamable HTTP endpoint (http://127.0.0.1:18766/mcp).
 *
 * Security model:
 * - Implements RFC 9728 (Protected Resource Metadata), RFC 8414 (Authorization Server Metadata),
 *   RFC 7591 (Dynamic Client Registration), and OAuth 2.1 Authorization Code + PKCE (S256).
 * - Requires a locally-printed 6-digit Pairing PIN on the browser consent screen before issuing
 *   any authorization code, preventing unauthorized internet access to local SOLIDWORKS.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BASE_DIR = path.resolve(__dirname, '..');
const RUNTIME_DIR = path.join(BASE_DIR, 'runtime');

function parseArgs(argv) {
  const opts = {
    listenHost: '127.0.0.1',
    listenPort: 18767,
    upstream: 'http://127.0.0.1:18766/mcp',
    stateFile: path.join(RUNTIME_DIR, 'oauth-state.json'),
    pinFile: path.join(RUNTIME_DIR, 'oauth-pin.txt'),
    publicUrlFile: path.join(RUNTIME_DIR, 'gemini-tunnel-info.json'),
    publicUrl: '',
    pin: '',
    noAuth: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--listen' && argv[i + 1]) {
      const [h, p] = argv[++i].split(':');
      opts.listenHost = h || '127.0.0.1';
      opts.listenPort = Number(p) || 18767;
    } else if (a === '--upstream' && argv[i + 1]) {
      opts.upstream = argv[++i];
    } else if (a === '--state-file' && argv[i + 1]) {
      opts.stateFile = argv[++i];
    } else if (a === '--pin-file' && argv[i + 1]) {
      opts.pinFile = argv[++i];
    } else if (a === '--public-url-file' && argv[i + 1]) {
      opts.publicUrlFile = argv[++i];
    } else if (a === '--public-url' && argv[i + 1]) {
      opts.publicUrl = argv[++i].replace(/\/+$/, '');
    } else if (a === '--pin' && argv[i + 1]) {
      opts.pin = argv[++i].trim();
    } else if (a === '--no-auth') {
      opts.noAuth = true;
    }
  }
  return opts;
}

const OPTS = parseArgs(process.argv.slice(2));
const UPSTREAM_URL = new URL(OPTS.upstream);

fs.mkdirSync(path.dirname(OPTS.stateFile), { recursive: true });
fs.mkdirSync(path.dirname(OPTS.pinFile), { recursive: true });

const PAIRING_PIN = OPTS.pin || String(crypto.randomInt(100000, 1000000));
fs.writeFileSync(OPTS.pinFile, PAIRING_PIN, 'utf8');

const state = {
  clients: {},
  accessTokens: {},
  refreshTokens: {},
};
const authCodes = new Map();
const pinFailures = new Map();

function loadState() {
  try {
    if (fs.existsSync(OPTS.stateFile)) {
      const parsed = JSON.parse(fs.readFileSync(OPTS.stateFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        Object.assign(state.clients, parsed.clients || {});
        Object.assign(state.accessTokens, parsed.accessTokens || {});
        Object.assign(state.refreshTokens, parsed.refreshTokens || {});
      }
      pruneExpiredTokens();
    }
  } catch (err) {
    console.error('[oauth-proxy] Warning: failed to load state:', err.message);
  }
}

function saveState() {
  try {
    pruneExpiredTokens();
    const tmp = `${OPTS.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, OPTS.stateFile);
  } catch (err) {
    console.error('[oauth-proxy] Warning: failed to save state:', err.message);
  }
}

function pruneExpiredTokens() {
  const now = Date.now();
  for (const [k, v] of Object.entries(state.accessTokens)) {
    if (!v || v.expiresAt <= now) delete state.accessTokens[k];
  }
  for (const [k, v] of Object.entries(state.refreshTokens)) {
    if (!v || v.expiresAt <= now) delete state.refreshTokens[k];
  }
  for (const [k, v] of authCodes.entries()) {
    if (!v || v.expiresAt <= now) authCodes.delete(k);
  }
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function sha256Base64Url(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('base64url');
}

function getPublicOrigin(req) {
  if (OPTS.publicUrl) return OPTS.publicUrl;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `${OPTS.listenHost}:${OPTS.listenPort}`)
    .split(',')[0]
    .trim();
  const isLoopbackHost = /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host);
  if (isLoopbackHost && OPTS.publicUrlFile && fs.existsSync(OPTS.publicUrlFile)) {
    try {
      const info = JSON.parse(fs.readFileSync(OPTS.publicUrlFile, 'utf8'));
      if (info && info.public_origin) return String(info.public_origin).replace(/\/+$/, '');
    } catch {}
  }
  let proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (!proto) {
    proto = isLoopbackHost ? 'http' : 'https';
  }
  return `${proto}://${host}`;
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID'
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  setCorsHeaders(res);
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
  });
  res.end(html);
}

function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function isAllowedRedirectUri(uri) {
  try {
    const u = new URL(uri);
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return true;
    return false;
  } catch {
    return false;
  }
}

function isTrustedGoogleRedirect(uri) {
  try {
    const u = new URL(uri);
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return true;
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return (
      h === 'vertexaisearch.cloud.google.com' ||
      h === 'oauth-redirect.googleusercontent.com' ||
      h.endsWith('.googleusercontent.com') ||
      h === 'gemini.google.com' ||
      h.endsWith('.google.com')
    );
  } catch {
    return false;
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderConsentPage({ clientId, clientName, redirectUri, stateParam, scope, codeChallenge, codeChallengeMethod, resource, errorMsg }) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>SOLIDWORKS 2026 MCP 授权确认 / Authorization</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0d1117; color: #e6edf3; font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; padding: 20px; }
    .card { width: 100%; max-width: 460px; background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 24px; box-shadow: 0 12px 36px rgba(0,0,0,0.45); }
    h1 { margin: 0 0 8px; font-size: 20px; }
    .sub { margin: 0 0 18px; color: #8b949e; font-size: 13px; line-height: 1.5; }
    .meta { background: #0d1117; border: 1px solid #21262d; border-radius: 8px; padding: 12px; margin-bottom: 18px; font-size: 12px; word-break: break-all; }
    .meta div { margin-bottom: 6px; }
    .meta div:last-child { margin-bottom: 0; }
    .meta strong { color: #79c0ff; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 8px; }
    input[type="text"] { width: 100%; box-sizing: border-box; padding: 12px; border-radius: 8px; border: 1px solid #30363d; background: #0d1117; color: #fff; font-size: 20px; letter-spacing: 6px; text-align: center; font-family: Consolas, monospace; }
    input[type="text"]:focus { outline: none; border-color: #3b82f6; }
    .err { background: rgba(248,81,73,0.14); border: 1px solid rgba(248,81,73,0.45); color: #ffa198; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
    .actions { display: flex; gap: 10px; margin-top: 18px; }
    button { flex: 1; padding: 11px 14px; border-radius: 8px; border: 1px solid #30363d; font-size: 14px; font-weight: 600; cursor: pointer; }
    .approve { background: #2563eb; border-color: #2563eb; color: #fff; }
    .approve:hover { background: #1d4ed8; }
    .deny { background: #21262d; color: #c9d1d9; }
    .deny:hover { background: #30363d; }
  </style>
</head>
<body>
  <div class="card">
    <h1>SOLIDWORKS 2026 MCP 授权确认</h1>
    <p class="sub">外部客户端请求连接你本机的 SOLIDWORKS 2026 MCP（63 项 CAD 工具）。请输入本机隧道启动器窗口显示的 <strong>6 位配对 PIN 码</strong> 以批准连接。</p>
    ${errorMsg ? `<div class="err">${escapeHtml(errorMsg)}</div>` : ''}
    <div class="meta">
      <div><strong>客户端：</strong>${escapeHtml(clientName || clientId)}</div>
      <div><strong>权限范围：</strong>${escapeHtml(scope || 'solidworks:mcp')}</div>
      <div><strong>回调地址：</strong>${escapeHtml(redirectUri)}</div>
    </div>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(stateParam)}" />
      <input type="hidden" name="scope" value="${escapeHtml(scope)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}" />
      <input type="hidden" name="resource" value="${escapeHtml(resource)}" />
      <label for="pin">6 位配对 PIN 码（查看本机隧道终端窗口）</label>
      <input id="pin" name="pin" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="12" placeholder="000000" autofocus />
      <div class="actions">
        <button type="submit" name="decision" value="deny" class="deny">拒绝 / Deny</button>
        <button type="submit" name="decision" value="approve" class="approve">批准连接 / Approve</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}

function validateClientAndRedirect(clientId, redirectUri) {
  if (!clientId || !redirectUri || !isAllowedRedirectUri(redirectUri)) {
    return { ok: false, error: 'invalid_request', desc: 'Missing or invalid client_id / redirect_uri.' };
  }
  const registered = state.clients[clientId];
  if (registered) {
    if (!Array.isArray(registered.redirect_uris) || !registered.redirect_uris.includes(redirectUri)) {
      return { ok: false, error: 'invalid_request', desc: 'redirect_uri does not match registered client.' };
    }
    return { ok: true, client: registered };
  }
  if (isTrustedGoogleRedirect(redirectUri)) {
    return {
      ok: true,
      client: {
        client_id: clientId,
        client_name: clientId.includes('google') ? 'Google Gemini' : clientId,
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
      },
    };
  }
  return { ok: false, error: 'unauthorized_client', desc: 'Unknown client_id and untrusted redirect_uri.' };
}

function parseFormOrJson(raw, contentType) {
  if ((contentType || '').toLowerCase().includes('application/json')) {
    return JSON.parse(raw || '{}');
  }
  const params = new URLSearchParams(raw || '');
  const obj = {};
  for (const [k, v] of params.entries()) obj[k] = v;
  return obj;
}

function proxyMcpRequest(req, res, origin) {
  pruneExpiredTokens();
  if (!OPTS.noAuth) {
    const authHeader = String(req.headers.authorization || '');
    const m = authHeader.match(/^Bearer\s+(.+)$/i);
    const token = m ? m[1].trim() : '';
    const tokenRecord = token ? state.accessTokens[token] : null;
    if (!tokenRecord || tokenRecord.expiresAt <= Date.now()) {
      const resourceMeta = `${origin}/.well-known/oauth-protected-resource/mcp`;
      return sendJson(
        res,
        401,
        { error: 'unauthorized', error_description: 'Valid OAuth Bearer access token required.' },
        {
          'WWW-Authenticate': `Bearer realm="solidworks-mcp", resource_metadata="${resourceMeta}", scope="solidworks:mcp"`,
        }
      );
    }
  }

  const reqUrl = new URL(req.url, origin);
  const forwardHeaders = {
    Host: UPSTREAM_URL.host,
  };
  const passThrough = [
    'content-type',
    'accept',
    'mcp-session-id',
    'mcp-protocol-version',
    'last-event-id',
    'content-length',
  ];
  for (const h of passThrough) {
    if (req.headers[h] !== undefined) {
      forwardHeaders[h] = req.headers[h];
    }
  }
  if (!forwardHeaders.accept) {
    forwardHeaders.accept = 'application/json, text/event-stream';
  }

  const upstreamReq = http.request(
    {
      hostname: UPSTREAM_URL.hostname,
      port: Number(UPSTREAM_URL.port) || 80,
      path: `${UPSTREAM_URL.pathname}${reqUrl.search}`,
      method: req.method,
      headers: forwardHeaders,
    },
    (upstreamRes) => {
      setCorsHeaders(res);
      const respHeaders = {};
      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        const lower = k.toLowerCase();
        if (lower === 'connection' || lower === 'keep-alive' || lower === 'transfer-encoding') continue;
        respHeaders[k] = v;
      }
      res.writeHead(upstreamRes.statusCode || 502, respHeaders);
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, {
        error: 'upstream_unreachable',
        error_description: `Cannot reach local SolidWorks MCP bridge at ${OPTS.upstream}: ${err.message}`,
      });
    } else {
      res.end();
    }
  });

  req.pipe(upstreamReq);
}

loadState();

const server = http.createServer(async (req, res) => {
  const origin = getPublicOrigin(req);
  let url;
  try {
    url = new URL(req.url || '/', origin);
  } catch {
    return sendJson(res, 400, { error: 'invalid_request' });
  }
  const pathname = url.pathname;
  const method = (req.method || 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    if (method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        mode: OPTS.noAuth ? 'no-auth' : 'oauth2.1-pkce-pin',
        public_origin: origin,
        mcp_url: `${origin}/mcp`,
        upstream: OPTS.upstream,
        active_tokens: Object.keys(state.accessTokens).length,
      });
    }

    if (
      method === 'GET' &&
      (pathname === '/.well-known/oauth-protected-resource' ||
        pathname.startsWith('/.well-known/oauth-protected-resource/'))
    ) {
      return sendJson(res, 200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
        scopes_supported: ['solidworks:mcp'],
        resource_name: 'SOLIDWORKS 2026 MCP',
      });
    }

    if (
      method === 'GET' &&
      (pathname === '/.well-known/oauth-authorization-server' ||
        pathname.startsWith('/.well-known/oauth-authorization-server/') ||
        pathname === '/.well-known/openid-configuration' ||
        pathname.startsWith('/.well-known/openid-configuration/'))
    ) {
      return sendJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        scopes_supported: ['solidworks:mcp'],
        client_id_metadata_document_supported: true,
      });
    }

    if (method === 'POST' && pathname === '/oauth/register') {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      if (redirectUris.length === 0 || !redirectUris.every(isAllowedRedirectUri)) {
        return sendJson(res, 400, {
          error: 'invalid_redirect_uri',
          error_description: 'redirect_uris must be a non-empty array of HTTPS or loopback URLs.',
        });
      }
      const authMethod = body.token_endpoint_auth_method || 'none';
      const clientId = `sw_${randomToken(18)}`;
      const issuedAt = Math.floor(Date.now() / 1000);
      const clientRecord = {
        client_id: clientId,
        client_name: String(body.client_name || 'MCP Client').slice(0, 120),
        redirect_uris: redirectUris,
        grant_types: Array.isArray(body.grant_types) ? body.grant_types : ['authorization_code', 'refresh_token'],
        response_types: Array.isArray(body.response_types) ? body.response_types : ['code'],
        token_endpoint_auth_method: authMethod,
        client_id_issued_at: issuedAt,
      };
      if (authMethod !== 'none') {
        clientRecord.client_secret = `sws_${randomToken(24)}`;
        clientRecord.client_secret_expires_at = 0;
      }
      state.clients[clientId] = clientRecord;
      saveState();
      console.log(`[oauth-proxy] Registered client: ${clientRecord.client_name} (${clientId})`);
      return sendJson(res, 201, clientRecord);
    }

    if (method === 'GET' && pathname === '/oauth/authorize') {
      const responseType = url.searchParams.get('response_type') || '';
      const clientId = url.searchParams.get('client_id') || '';
      const redirectUri = url.searchParams.get('redirect_uri') || '';
      const stateParam = url.searchParams.get('state') || '';
      const scope = url.searchParams.get('scope') || 'solidworks:mcp';
      const codeChallenge = url.searchParams.get('code_challenge') || '';
      const codeChallengeMethod = url.searchParams.get('code_challenge_method') || '';
      const resource = url.searchParams.get('resource') || '';

      if (responseType !== 'code') {
        return sendJson(res, 400, { error: 'unsupported_response_type' });
      }
      if (codeChallenge && codeChallengeMethod && codeChallengeMethod !== 'S256') {
        return sendJson(res, 400, { error: 'invalid_request', error_description: 'Only S256 PKCE is supported.' });
      }
      const check = validateClientAndRedirect(clientId, redirectUri);
      if (!check.ok) {
        return sendJson(res, 400, { error: check.error, error_description: check.desc });
      }
      return sendHtml(
        res,
        200,
        renderConsentPage({
          clientId,
          clientName: check.client.client_name,
          redirectUri,
          stateParam,
          scope,
          codeChallenge,
          codeChallengeMethod,
          resource,
          errorMsg: '',
        })
      );
    }

    if (method === 'POST' && pathname === '/oauth/authorize') {
      const raw = await readBody(req);
      const body = parseFormOrJson(raw, req.headers['content-type']);
      const clientId = String(body.client_id || '');
      const redirectUri = String(body.redirect_uri || '');
      const stateParam = String(body.state || '');
      const scope = String(body.scope || 'solidworks:mcp');
      const codeChallenge = String(body.code_challenge || '');
      const codeChallengeMethod = String(body.code_challenge_method || '');
      const resource = String(body.resource || '');
      const decision = String(body.decision || 'deny');
      const enteredPin = String(body.pin || '').trim();

      const check = validateClientAndRedirect(clientId, redirectUri);
      if (!check.ok) {
        return sendJson(res, 400, { error: check.error, error_description: check.desc });
      }

      const target = new URL(redirectUri);
      if (decision !== 'approve') {
        target.searchParams.set('error', 'access_denied');
        if (stateParam) target.searchParams.set('state', stateParam);
        res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      const clientIp = String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown');
      const failInfo = pinFailures.get(clientIp) || { count: 0, lockedUntil: 0 };
      if (failInfo.lockedUntil > Date.now()) {
        return sendHtml(
          res,
          429,
          renderConsentPage({
            clientId,
            clientName: check.client.client_name,
            redirectUri,
            stateParam,
            scope,
            codeChallenge,
            codeChallengeMethod,
            resource,
            errorMsg: 'PIN 尝试次数过多，请等待 60 秒后重试。',
          })
        );
      }

      if (!timingSafeEqualStr(enteredPin, PAIRING_PIN)) {
        failInfo.count += 1;
        if (failInfo.count >= 5) {
          failInfo.lockedUntil = Date.now() + 60_000;
          failInfo.count = 0;
        }
        pinFailures.set(clientIp, failInfo);
        return sendHtml(
          res,
          403,
          renderConsentPage({
            clientId,
            clientName: check.client.client_name,
            redirectUri,
            stateParam,
            scope,
            codeChallenge,
            codeChallengeMethod,
            resource,
            errorMsg: '配对 PIN 码不正确，请核对本机终端窗口显示的 6 位数字。',
          })
        );
      }

      pinFailures.delete(clientIp);
      const code = `swc_${randomToken(24)}`;
      authCodes.set(code, {
        clientId,
        redirectUri,
        scope,
        codeChallenge,
        codeChallengeMethod,
        resource,
        expiresAt: Date.now() + 5 * 60_000,
      });

      target.searchParams.set('code', code);
      if (stateParam) target.searchParams.set('state', stateParam);
      console.log(`[oauth-proxy] Approved authorization for client=${clientId}`);
      res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (method === 'POST' && pathname === '/oauth/token') {
      const raw = await readBody(req);
      const body = parseFormOrJson(raw, req.headers['content-type']);
      const grantType = String(body.grant_type || '');
      let clientId = String(body.client_id || '');
      let clientSecret = String(body.client_secret || '');

      const authHeader = String(req.headers.authorization || '');
      if (authHeader.startsWith('Basic ')) {
        const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
        const idx = decoded.indexOf(':');
        if (idx >= 0) {
          clientId = clientId || decodeURIComponent(decoded.slice(0, idx));
          clientSecret = clientSecret || decodeURIComponent(decoded.slice(idx + 1));
        }
      }

      const regClient = state.clients[clientId];
      if (regClient && regClient.client_secret && !timingSafeEqualStr(clientSecret, regClient.client_secret)) {
        return sendJson(res, 401, { error: 'invalid_client' });
      }

      if (grantType === 'authorization_code') {
        const code = String(body.code || '');
        const redirectUri = String(body.redirect_uri || '');
        const codeVerifier = String(body.code_verifier || '');
        const rec = authCodes.get(code);
        authCodes.delete(code);

        if (!rec || rec.expiresAt <= Date.now()) {
          return sendJson(res, 400, { error: 'invalid_grant', error_description: 'Authorization code expired or invalid.' });
        }
        if (clientId && rec.clientId !== clientId) {
          return sendJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch.' });
        }
        if (redirectUri && rec.redirectUri !== redirectUri) {
          return sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch.' });
        }
        if (rec.codeChallenge) {
          if (!codeVerifier) {
            return sendJson(res, 400, { error: 'invalid_grant', error_description: 'Missing code_verifier.' });
          }
          const expected = sha256Base64Url(codeVerifier);
          if (!timingSafeEqualStr(expected, rec.codeChallenge)) {
            return sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE code_verifier mismatch.' });
          }
        }

        const accessToken = `swat_${randomToken(32)}`;
        const refreshToken = `swrt_${randomToken(32)}`;
        const now = Date.now();
        state.accessTokens[accessToken] = {
          clientId: rec.clientId,
          scope: rec.scope,
          expiresAt: now + 24 * 3600_000,
        };
        state.refreshTokens[refreshToken] = {
          clientId: rec.clientId,
          scope: rec.scope,
          expiresAt: now + 30 * 24 * 3600_000,
        };
        saveState();
        console.log(`[oauth-proxy] Issued access token for client=${rec.clientId}`);
        return sendJson(res, 200, {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 86400,
          refresh_token: refreshToken,
          scope: rec.scope,
        });
      }

      if (grantType === 'refresh_token') {
        const refreshToken = String(body.refresh_token || '');
        const rec = state.refreshTokens[refreshToken];
        if (!rec || rec.expiresAt <= Date.now()) {
          return sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or expired refresh_token.' });
        }
        if (clientId && rec.clientId !== clientId) {
          return sendJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch.' });
        }
        const accessToken = `swat_${randomToken(32)}`;
        const now = Date.now();
        state.accessTokens[accessToken] = {
          clientId: rec.clientId,
          scope: rec.scope,
          expiresAt: now + 24 * 3600_000,
        };
        saveState();
        return sendJson(res, 200, {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 86400,
          refresh_token: refreshToken,
          scope: rec.scope,
        });
      }

      return sendJson(res, 400, { error: 'unsupported_grant_type' });
    }

    if (pathname === '/mcp' || pathname === '/mcp/') {
      return proxyMcpRequest(req, res, origin);
    }

    return sendJson(res, 404, { error: 'not_found' });
  } catch (err) {
    console.error('[oauth-proxy] Internal error:', err);
    if (!res.headersSent) {
      return sendJson(res, 500, { error: 'server_error', error_description: err.message });
    }
  }
});

server.listen(OPTS.listenPort, OPTS.listenHost, () => {
  console.log(`[oauth-proxy] Listening on http://${OPTS.listenHost}:${OPTS.listenPort}`);
  console.log(`[oauth-proxy] Upstream SolidWorks MCP: ${OPTS.upstream}`);
  console.log(`[oauth-proxy] Auth mode: ${OPTS.noAuth ? 'NO-AUTH (unsafe)' : 'OAuth 2.1 + PKCE + 6-digit PIN'}`);
  if (!OPTS.noAuth) {
    console.log(`[oauth-proxy] Pairing PIN: ${PAIRING_PIN}`);
  }
});
