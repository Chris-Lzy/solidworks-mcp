#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getBridgeBase() {
  let host = process.env.BRIDGE_HOST || '127.0.0.1';
  let port = process.env.BRIDGE_PORT || 18766;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
    host = process.env.BRIDGE_HOST || cfg.host || host;
    port = process.env.BRIDGE_PORT || cfg.port || port;
  } catch {}
  return `http://${host}:${port}`;
}

async function requestJson(endpoint, options = {}) {
  const url = `${getBridgeBase()}${endpoint}`;
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(65000), ...options });
  } catch (err) {
    console.error(`[CLI 错误] 无法连接本地桥接服务 (${getBridgeBase()}): ${err.message}`);
    console.error('请先运行 start.bat 或 node server.mjs 启动桥接服务。');
    process.exit(1);
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    console.error(JSON.stringify(data, null, 2));
    process.exit(1);
  }
  return data;
}

const [, , cmd, ...rest] = process.argv;

if (!cmd || cmd === 'help' || cmd === '--help') {
  console.log([
    'Gemini x SolidWorks MCP CLI',
    '',
    '用法:',
    '  node sw-cli.mjs status                    查看桥接与上游 SolidWorks MCP 状态',
    '  node sw-cli.mjs reconnect                 强制重新连接上游 MCP',
    '  node sw-cli.mjs tools [keyword]           列出已发现的工具（可按关键字过滤）',
    '  node sw-cli.mjs call <tool> [json_args]   调用指定工具（自动记为 Gemini 来源）',
    '  node sw-cli.mjs logs [limit]              查看最近调用日志',
  ].join('\n'));
  process.exit(0);
}

if (cmd === 'status') {
  const data = await requestJson('/api/status');
  console.log(JSON.stringify(data, null, 2));
} else if (cmd === 'reconnect') {
  const data = await requestJson('/api/reconnect', { method: 'POST' });
  console.log(JSON.stringify(data, null, 2));
  if (data.ok === false) process.exit(1);
} else if (cmd === 'tools') {
  const filter = (rest[0] || '').toLowerCase();
  const data = await requestJson('/api/tools');
  const list = filter
    ? data.tools.filter((t) => t.name.toLowerCase().includes(filter) || (t.description || '').toLowerCase().includes(filter))
    : data.tools;
  console.log(JSON.stringify({ connected: data.connected, count: list.length, tools: list }, null, 2));
} else if (cmd === 'call') {
  const toolName = rest[0];
  if (!toolName) {
    console.error('错误: 请指定工具名，例如: node sw-cli.mjs call sw_status "{}"');
    process.exit(1);
  }
  let args = {};
  if (rest[1]) {
    try {
      args = JSON.parse(rest.slice(1).join(' '));
    } catch (err) {
      console.error(`[参数错误] JSON 参数解析失败: ${err.message}`);
      process.exit(1);
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      console.error('[参数错误] 工具参数必须是 JSON 对象，例如 "{}"');
      process.exit(1);
    }
  }
  const data = await requestJson('/api/call', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: toolName, arguments: args, source: 'gemini' }),
  });
  console.log(JSON.stringify(data, null, 2));
  if (data.ok === false || data.result?.isError) {
    process.exit(1);
  }
} else if (cmd === 'logs') {
  const parsed = rest[0] !== undefined ? Number(rest[0]) : 20;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
    console.error('[参数错误] logs limit 必须为 1..500 的整数');
    process.exit(1);
  }
  const data = await requestJson(`/api/logs?limit=${parsed}`);
  console.log(JSON.stringify(data, null, 2));
} else {
  console.error(`未知命令: ${cmd}`);
  process.exit(1);
}
