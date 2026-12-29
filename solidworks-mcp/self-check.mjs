#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SOLIDWORKS_2026_TOOLS } from './tool-definitions.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const issues = [];
const info = [];

// 1. Tool parity across tool-definitions.mjs, sw-com-worker.py, and sw-com-worker.ps1
const pyPath = path.join(__dirname, 'sw-com-worker.py');
const psPath = path.join(__dirname, 'sw-com-worker.ps1');
const pySrc = fs.readFileSync(pyPath, 'utf8');
const psSrc = fs.readFileSync(psPath, 'utf8');
const defNames = SOLIDWORKS_2026_TOOLS.map((t) => t.name);
const pyNames = [...pySrc.matchAll(/^\s*if tool == "(sw_[a-z0-9_]+)":/gm)].map((m) => m[1]);
const psNames = [...psSrc.matchAll(/^\s*'(sw_[a-z0-9_]+)'\s*\{/gm)].map((m) => m[1]);

const missingInPy = defNames.filter((n) => !pyNames.includes(n));
const extraInPy = pyNames.filter((n) => !defNames.includes(n));
const missingInPs = defNames.filter((n) => !psNames.includes(n));
const extraInPs = psNames.filter((n) => !defNames.includes(n));
const dupDefs = defNames.filter((n, i) => defNames.indexOf(n) !== i);
const dupPy = pyNames.filter((n, i) => pyNames.indexOf(n) !== i);
const dupPs = psNames.filter((n, i) => psNames.indexOf(n) !== i);

info.push(`Tool count: definitions=${defNames.length}, py_handlers=${pyNames.length}, ps_handlers=${psNames.length}`);
if (missingInPy.length) issues.push(`Missing in sw-com-worker.py: ${missingInPy.join(', ')}`);
if (extraInPy.length) issues.push(`Extra in sw-com-worker.py: ${extraInPy.join(', ')}`);
if (missingInPs.length) issues.push(`Missing in sw-com-worker.ps1: ${missingInPs.join(', ')}`);
if (extraInPs.length) issues.push(`Extra in sw-com-worker.ps1: ${extraInPs.join(', ')}`);
if (dupDefs.length) issues.push(`Duplicate tool definitions: ${dupDefs.join(', ')}`);
if (dupPy.length) issues.push(`Duplicate py handlers: ${dupPy.join(', ')}`);
if (dupPs.length) issues.push(`Duplicate ps handlers: ${dupPs.join(', ')}`);

// 2. JSON Schema validity & parameter parity per tool
function validateSchemaNode(node, loc) {
  if (!node || typeof node !== 'object') {
    issues.push(`[Schema] ${loc} is not an object`);
    return;
  }
  if (!node.type && !node.anyOf && !node.oneOf) {
    issues.push(`[Schema] ${loc} missing type/anyOf/oneOf`);
  }
  if (node.type === 'array' && !node.items) {
    issues.push(`[Schema] ${loc} is array without items`);
  }
  if (node.items && typeof node.items === 'object') {
    validateSchemaNode(node.items, `${loc}.items`);
  }
  if (node.properties && typeof node.properties === 'object') {
    for (const [k, v] of Object.entries(node.properties)) {
      validateSchemaNode(v, `${loc}.${k}`);
    }
  }
  if (Array.isArray(node.anyOf)) {
    node.anyOf.forEach((branch, idx) => validateSchemaNode(branch, `${loc}.anyOf[${idx}]`));
  }
  if (Array.isArray(node.oneOf)) {
    node.oneOf.forEach((branch, idx) => validateSchemaNode(branch, `${loc}.oneOf[${idx}]`));
  }
}

const pyBlocks = {};
const matches = [...pySrc.matchAll(/^\s*if tool == "(sw_[a-z0-9_]+)":/gm)];
for (let i = 0; i < matches.length; i++) {
  const start = matches[i].index;
  const end = i + 1 < matches.length ? matches[i + 1].index : pySrc.length;
  pyBlocks[matches[i][1]] = pySrc.slice(start, end);
}

for (const tool of SOLIDWORKS_2026_TOOLS) {
  validateSchemaNode(tool.inputSchema, `${tool.name}.inputSchema`);
  const block = pyBlocks[tool.name] || '';
  const schemaProps = Object.keys(tool.inputSchema?.properties || {});
  const usedKeys = new Set([
    ...[...block.matchAll(/\b(?:args|spec)\.get\(\s*["']([a-z0-9_]+)["']/g)].map((m) => m[1]),
    ...[...block.matchAll(/\b(?:args|spec)\[\s*["']([a-z0-9_]+)["']\s*\]/g)].map((m) => m[1]),
  ]);
  for (const k of usedKeys) {
    if (!schemaProps.includes(k)) {
      issues.push(`[Schema mismatch] ${tool.name} reads key "${k}" not declared in inputSchema`);
    }
  }
  for (const p of schemaProps) {
    if (!usedKeys.has(p)) {
      issues.push(`[Unused schema prop] ${tool.name}.${p} not read in py handler`);
    }
  }
}

// 3. Scan for raw None passed into COM calls in sw-com-worker.py
const pyLines = pySrc.split(/\r?\n/);
for (let idx = 0; idx < pyLines.length; idx++) {
  const line = pyLines[idx];
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) continue;
  if (
    /\bNone\b/.test(trimmed) &&
    !trimmed.startsWith('if ') &&
    !trimmed.startsWith('elif ') &&
    !trimmed.includes('is None') &&
    !trimmed.includes('is not None') &&
    !trimmed.includes('= None') &&
    !trimmed.includes('return None') &&
    !trimmed.includes('NULL_DISPATCH') &&
    !trimmed.includes('VT_EMPTY_ARG') &&
    !trimmed.includes('GetDisplayName(ctx, None)') &&
    !trimmed.includes('getattr(') &&
    !trimmed.includes('else None') &&
    /\([^)]*\bNone\b/.test(trimmed)
  ) {
    issues.push(`[COM None check] sw-com-worker.py:${idx + 1}: ${trimmed}`);
  }
}

// 4. Encoding & line ending checks per RULES.md
const batFiles = ['start.bat', 'test.bat', 'tunnel.bat', 'installer/build.bat'];
for (const rel of batFiles) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) continue;
  const buf = fs.readFileSync(full);
  const nonAscii = [...buf].filter((b) => b > 127).length;
  const str = buf.toString('latin1');
  const hasBareLF = str.replace(/\r\n/g, '').includes('\n');
  if (nonAscii > 0) issues.push(`[Encoding] ${rel} contains ${nonAscii} non-ASCII bytes`);
  if (hasBareLF) issues.push(`[LineEnding] ${rel} contains bare LF (must be CRLF)`);
  if (!str.includes('pushd "%~dp0"')) issues.push(`[BatRule] ${rel} missing pushd "%~dp0"`);
}

const utf8NoBomFiles = [
  'server.mjs',
  'sw-cli.mjs',
  'config.json',
  'package.json',
  'RULES.md',
  'README.md',
  'GEMINI_SOLIDWORKS_SKILL.md',
  'TEST_REPORT.md',
  'src/upstream-mcp.mjs',
  'src/mcp-oauth-proxy.mjs',
  'public/index.html',
  'public/styles.css',
  'public/app.js',
  'solidworks-mcp/server.mjs',
  'solidworks-mcp/tool-definitions.mjs',
  'solidworks-mcp/sw-com-worker.py',
  'solidworks-mcp/self-check.mjs',
  'solidworks-mcp/test-full-suite.mjs',
  'solidworks-mcp/test-mcp.mjs',
  'solidworks-mcp/diag-run.mjs',
];

for (const rel of utf8NoBomFiles) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) continue;
  const buf = fs.readFileSync(full);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    issues.push(`[Encoding] ${rel} has UTF-8 BOM (must be UTF-8 without BOM)`);
  }
}

// 5. Pure ASCII check for PowerShell scripts
for (const rel of ['solidworks-mcp/sw-com-worker.ps1', 'solidworks-mcp/diag-com.ps1', 'scripts/gemini-tunnel.ps1']) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) continue;
  const buf = fs.readFileSync(full);
  const nonAscii = [...buf].filter((b) => b > 127).length;
  if (nonAscii > 0) issues.push(`[Encoding] ${rel} contains ${nonAscii} non-ASCII bytes`);
}

// 6. Syntax checks (Node ESM & Python py_compile)
const jsFiles = [
  'server.mjs',
  'sw-cli.mjs',
  'src/upstream-mcp.mjs',
  'src/mcp-oauth-proxy.mjs',
  'public/app.js',
  'solidworks-mcp/server.mjs',
  'solidworks-mcp/tool-definitions.mjs',
  'solidworks-mcp/self-check.mjs',
  'solidworks-mcp/test-full-suite.mjs',
  'solidworks-mcp/test-mcp.mjs',
  'solidworks-mcp/diag-run.mjs',
];
for (const rel of jsFiles) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) continue;
  const r = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) {
    issues.push(`[Syntax] ${rel}: ${(r.stderr || r.stdout || 'check failed').trim()}`);
  }
}

const pyExe = process.env.SW_MCP_PYTHON || 'python';
const bundledWorker = path.join(ROOT, 'runtime', 'sw-worker', 'sw-com-worker.exe');
const pyCheck = spawnSync(pyExe, ['-m', 'py_compile', pyPath], {
  encoding: 'utf8',
  windowsHide: true,
});
if (pyCheck.error && pyCheck.error.code === 'ENOENT' && fs.existsSync(bundledWorker)) {
  info.push('Python not on PATH; skipped py_compile (bundled sw-com-worker.exe present)');
} else if (pyCheck.status !== 0) {
  issues.push(`[Syntax] solidworks-mcp/sw-com-worker.py: ${(pyCheck.stderr || pyCheck.stdout || pyCheck.error?.message || 'py_compile failed').trim()}`);
}

console.log('=== Self-Check Summary ===');
for (const line of info) console.log('INFO:', line);
console.log(`Issues found: ${issues.length}`);
for (const err of issues) console.log('ISSUE:', err);
process.exit(issues.length > 0 ? 1 : 0);
