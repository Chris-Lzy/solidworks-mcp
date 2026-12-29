const state = {
  mcpStatus: null,
  tools: [],
  logs: [],
  selectedTool: null,
  activeCategory: '全部',
  searchQuery: '',
  logFilter: 'all',
  lastResultText: '',
  stdioConfigLocked: true,
};

const CATEGORIES = [
  { id: '全部', match: () => true },
  { id: '状态', match: (n) => /^sw_(status|dialog|reconnect|version)/.test(n) },
  { id: '文档', match: (n) => /^sw_(document|configuration|export_part)/.test(n) },
  { id: '诊断', match: (n) => /^sw_(model_|body_color|sketch_read)/.test(n) },
  { id: '属性/方程', match: (n) => /^sw_(property|equation)_/.test(n) },
  { id: '草图', match: (n) => /^sw_(sketch|dimension)/.test(n) },
  { id: '特征', match: (n) => /^sw_feature_/.test(n) },
  { id: '钣金', match: (n) => /^sw_sheetmetal_|flat_pattern/.test(n) },
  { id: '装配', match: (n) => /^sw_(assembly|component|mate)/.test(n) },
  { id: '工程图', match: (n) => /^sw_(drawing|sheet_|view|annotation|table|export_drawing)/.test(n) },
  { id: 'API', match: (n) => /^sw_(api|select)_/.test(n) },
];

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function parseArgsInputList(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {}
  }
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(trimmed)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

function formatArgsInputList(arr) {
  return (Array.isArray(arr) ? arr : [])
    .map((a) => {
      const s = String(a);
      return /\s/.test(s) ? `"${s.replaceAll('"', '\\"')}"` : s;
    })
    .join(' ');
}

function buildTemplateFromSchema(schema) {
  if (!schema || typeof schema !== 'object') return {};
  const props = schema.properties || {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const out = {};
  for (const [key, def] of Object.entries(props)) {
    if (!required.has(key) && Object.keys(props).length > 6) continue;
    if (def.default !== undefined) {
      out[key] = def.default;
    } else if (Array.isArray(def.enum) && def.enum.length > 0) {
      out[key] = def.enum[0];
    } else if (def.type === 'number' || def.type === 'integer') {
      out[key] = 0;
    } else if (def.type === 'boolean') {
      out[key] = false;
    } else if (def.type === 'array') {
      out[key] = [];
    } else if (def.type === 'object') {
      out[key] = {};
    } else {
      out[key] = '';
    }
  }
  return out;
}

function renderStatus() {
  const s = state.mcpStatus;
  const pill = $('statusPill');
  const pillText = $('statusPillText');
  if (!s) return;

  pill.classList.toggle('connected', Boolean(s.connected));
  pill.classList.toggle('disconnected', !s.connected);
  pillText.textContent = s.connected
    ? `MCP 已连接 · ${s.toolCount} 工具`
    : 'MCP 未连接';

  $('kvProtocol').textContent = s.detectedProtocol || '-';
  $('kvUpstream').textContent = s.upstreamUrl || '-';

  $('modalStatusAddr').textContent = s.upstreamUrl || '-';
  $('modalStatusDetail').textContent = s.connected
    ? `MCP 已连接 · ${s.toolCount} 工具 (${s.detectedProtocol})`
    : '未连接';
  const errEl = $('modalStatusError');
  if (s.lastError) {
    errEl.textContent = `错误详情：${s.lastError}`;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }
}

function renderCategoryChips() {
  const container = $('categoryChips');
  container.innerHTML = CATEGORIES.map((c) => {
    const active = state.activeCategory === c.id ? 'active' : '';
    return `<button class="chip ${active}" data-cat="${escapeHtml(c.id)}">${escapeHtml(c.id)}</button>`;
  }).join('');
}

function renderTools() {
  $('toolCountBadge').textContent = String(state.tools.length);
  const cat = CATEGORIES.find((c) => c.id === state.activeCategory) || CATEGORIES[0];
  const q = state.searchQuery.trim().toLowerCase();

  const filtered = state.tools.filter((t) => {
    if (!cat.match(t.name)) return false;
    if (!q) return true;
    return t.name.toLowerCase().includes(q) || (t.description || '').toLowerCase().includes(q);
  });

  const list = $('toolList');
  if (filtered.length === 0) {
    list.innerHTML = `<div class="empty-state">${state.tools.length === 0 ? '暂未加载到工具，请点击右上角「MCP 桥接服务」检查连接。' : '没有匹配的工具'}</div>`;
    return;
  }

  list.innerHTML = filtered.map((t) => {
    const active = state.selectedTool?.name === t.name ? 'active' : '';
    return `
      <button class="tool-item ${active}" data-tool="${escapeHtml(t.name)}">
        <div class="tool-item-name">${escapeHtml(t.name)}</div>
        <div class="tool-item-desc">${escapeHtml(t.description || '无描述')}</div>
      </button>
    `;
  }).join('');
}

function selectTool(toolName, presetArgs = null) {
  const tool = state.tools.find((t) => t.name === toolName) || {
    name: toolName,
    description: '手动指定的工具名',
    inputSchema: { type: 'object', properties: {} },
  };
  state.selectedTool = tool;
  $('runnerToolName').textContent = tool.name;
  $('runnerToolDesc').textContent = tool.description || '无工具描述';

  const props = tool.inputSchema?.properties || {};
  const required = new Set(tool.inputSchema?.required || []);
  const hints = Object.entries(props).map(([k, v]) => {
    const req = required.has(k);
    const type = v?.type || (Array.isArray(v?.anyOf) ? v.anyOf.map((b) => b.type).filter(Boolean).join('|') : 'any');
    return `<span class="param-tag ${req ? 'required' : ''}" title="${escapeHtml(v?.description || '')}">${escapeHtml(k)}: ${escapeHtml(type)}${req ? ' *' : ''}</span>`;
  });
  $('schemaHints').innerHTML = hints.join('');

  const initialArgs = presetArgs !== null ? presetArgs : buildTemplateFromSchema(tool.inputSchema);
  $('argsInput').value = JSON.stringify(initialArgs, null, 2);

  $('btnFillTemplate').disabled = false;
  $('btnFormatJson').disabled = false;
  $('btnRunTool').disabled = false;
  renderTools();
}

function extractSwStatusSummary(result) {
  let obj = result;
  if (result?.content && Array.isArray(result.content)) {
    const textPart = result.content.find((c) => c.type === 'text' && c.text);
    if (textPart) {
      try {
        obj = JSON.parse(textPart.text);
      } catch {
        obj = { summary: textPart.text };
      }
    }
  }
  const activeDoc =
    obj?.active_document?.name ||
    obj?.active_document?.title ||
    obj?.activeDocument?.name ||
    obj?.document ||
    obj?.active_doc ||
    (obj?.has_active_document === false ? '无活动文档' : null);
  const stateParts = [];
  if (obj?.solidworks_running === false) stateParts.push('SW 未运行');
  if (obj?.user_editing) stateParts.push('用户编辑中');
  if (obj?.modal_dialog || obj?.has_dialog) stateParts.push('存在模态弹窗');
  if (obj?.active_document?.dirty || obj?.dirty) stateParts.push('有未保存更改');
  if (stateParts.length === 0 && obj) stateParts.push('就绪');

  $('kvActiveDoc').textContent = activeDoc || '已返回状态（见右侧日志）';
  $('kvDocState').textContent = stateParts.join(' · ');
  $('swStatusMeta').textContent = `最近更新：${new Date().toLocaleTimeString()}`;
}

async function runTool(toolName, args, source = 'console') {
  const btn = $('btnRunTool');
  const badge = $('runStatusBadge');
  btn.disabled = true;
  btn.textContent = '执行中…';
  try {
    const res = await fetch('/api/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: toolName, arguments: args, source }),
    });
    const data = await res.json();
    const isOk = Boolean(data.ok) && !data.result?.isError;
    badge.classList.remove('hidden', 'badge-ok', 'badge-err');
    badge.classList.add(isOk ? 'badge-ok' : 'badge-err');
    badge.textContent = isOk ? '成功' : '失败';
    $('runDuration').textContent = `${data.durationMs ?? 0} ms`;

    const display = isOk ? data.result : { error: data.error || 'Tool call failed', result: data.result };
    state.lastResultText = JSON.stringify(display, null, 2);
    $('resultOutput').textContent = state.lastResultText;
    $('btnCopyResult').disabled = false;

    if (toolName === 'sw_status' && isOk) {
      extractSwStatusSummary(data.result);
    }
  } catch (err) {
    badge.classList.remove('hidden', 'badge-ok', 'badge-err');
    badge.classList.add('badge-err');
    badge.textContent = '错误';
    $('runDuration').textContent = '';
    $('resultOutput').textContent = `请求失败: ${err.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '执行调用';
  }
}

function renderLogs() {
  const container = $('logList');
  const openIds = new Set(
    [...container.querySelectorAll('details.log-card[open][data-log-id]')].map((el) => el.dataset.logId)
  );

  const filtered = state.logs.filter((l) => {
    const isOk = Boolean(l.ok) && !l.result?.isError;
    if (state.logFilter === 'gemini') return l.source === 'gemini';
    if (state.logFilter === 'console') return l.source === 'console';
    if (state.logFilter === 'error') return !isOk;
    return true;
  });

  $('logCountBadge').textContent = String(filtered.length);
  if (filtered.length === 0) {
    container.innerHTML = '<div class="empty-state">暂无符合筛选条件的调用记录</div>';
    return;
  }

  container.innerHTML = [...filtered].reverse().map((l) => {
    const isOk = Boolean(l.ok) && !l.result?.isError;
    const time = escapeHtml(new Date(l.timestamp).toLocaleTimeString());
    const duration = escapeHtml(Number.isFinite(Number(l.durationMs)) ? String(l.durationMs) : '0');
    const srcBadge = l.source === 'gemini'
      ? '<span class="badge badge-gemini">Gemini</span>'
      : `<span class="badge badge-console">${escapeHtml(l.source === 'console' ? '手动测试' : l.source)}</span>`;
    const okBadge = isOk
      ? '<span class="badge badge-ok">OK</span>'
      : '<span class="badge badge-err">ERR</span>';
    const payload = isOk ? l.result : { error: l.error, result: l.result };
    const isOpen = openIds.has(String(l.id)) ? ' open' : '';
    return `
      <details class="log-card ${isOk ? '' : 'failed'}" data-log-id="${escapeHtml(l.id)}"${isOpen}>
        <summary class="log-summary">
          <div class="log-top">
            <span class="log-tool">${escapeHtml(l.tool)}</span>
            <div class="log-badges">${srcBadge}${okBadge}</div>
          </div>
          <div class="log-meta">
            <span>${time}</span>
            <span class="mono">${duration} ms</span>
          </div>
        </summary>
        <div class="log-details">
          <div class="small muted">请求参数</div>
          <pre>${escapeHtml(JSON.stringify(l.arguments || {}, null, 2))}</pre>
          <div class="small muted">${isOk ? '返回结果' : '错误信息'}</div>
          <pre>${escapeHtml(JSON.stringify(payload, null, 2))}</pre>
          <div>
            <button class="btn btn-ghost small-btn" data-replay-id="${escapeHtml(l.id)}">载入到测试器重放</button>
          </div>
        </div>
      </details>
    `;
  }).join('');
}

function syncSettingsFieldsFromConfig(cfg) {
  const upstream = cfg?.upstream || {};
  $('cfgMode').value = upstream.mode || 'stdio';
  $('cfgUrl').value = cfg?.resolvedUpstreamUrl || '';
  $('cfgStdioCmd').value = upstream.stdioCommand || '';
  $('cfgStdioArgs').value = formatArgsInputList(upstream.stdioArgs);
  state.stdioConfigLocked = cfg?.stdioConfigLocked !== false;
  $('cfgStdioCmd').readOnly = state.stdioConfigLocked;
  $('cfgStdioArgs').readOnly = state.stdioConfigLocked;
  const lockHint = $('stdioLockHint');
  if (lockHint) {
    lockHint.classList.toggle('hidden', !state.stdioConfigLocked);
  }
  toggleModeFields();
}

// Settings modal
async function openSettings() {
  try {
    const res = await fetch('/api/config');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const cfg = await res.json();
    syncSettingsFieldsFromConfig(cfg);
    renderStatus();
    $('settingsModal').classList.remove('hidden');
  } catch (err) {
    alert(`读取配置失败：${err.message}`);
  }
}

function toggleModeFields() {
  const isStdio = $('cfgMode').value === 'stdio';
  $('httpFields').classList.toggle('hidden', isStdio);
  $('stdioFields').classList.toggle('hidden', !isStdio);
}

async function applyConfig(payload) {
  try {
    const res = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      alert(`配置更新被拒绝：${data.error || `HTTP ${res.status}`}`);
      return;
    }
    if (data.mcp) state.mcpStatus = data.mcp;
    if (Array.isArray(data.tools)) state.tools = data.tools;
    if (data.config) syncSettingsFieldsFromConfig(data.config);
    renderStatus();
    renderTools();
  } catch (err) {
    alert(`配置更新失败：${err.message}`);
  }
}

function safeJsonParse(raw, fallback = null) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function connectSse() {
  const es = new EventSource('/api/events');
  const indicator = $('sseIndicator');

  es.onopen = () => {
    indicator.classList.remove('offline');
    indicator.textContent = 'SSE 在线';
  };

  es.onerror = () => {
    indicator.classList.add('offline');
    indicator.textContent = 'SSE 重连中';
  };

  es.addEventListener('init', (ev) => {
    const data = safeJsonParse(ev.data);
    if (!data) return;
    state.mcpStatus = data.status;
    state.tools = data.tools || [];
    state.logs = data.logs || [];
    renderStatus();
    renderTools();
    renderLogs();
  });

  es.addEventListener('status', (ev) => {
    const data = safeJsonParse(ev.data);
    if (!data) return;
    state.mcpStatus = data;
    renderStatus();
  });

  es.addEventListener('tools', (ev) => {
    const data = safeJsonParse(ev.data);
    if (!Array.isArray(data)) return;
    state.tools = data;
    renderTools();
  });

  es.addEventListener('call', (ev) => {
    const entry = safeJsonParse(ev.data);
    if (!entry) return;
    state.logs.push(entry);
    if (state.logs.length > 500) state.logs.shift();
    if (entry.tool === 'sw_status' && entry.ok && !entry.result?.isError) {
      extractSwStatusSummary(entry.result);
    }
    renderLogs();
  });

  es.addEventListener('logs_cleared', () => {
    state.logs = [];
    renderLogs();
  });
}

// Event bindings
renderCategoryChips();
connectSse();

$('toolSearch').addEventListener('input', (e) => {
  state.searchQuery = e.target.value;
  renderTools();
});

$('categoryChips').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-cat]');
  if (!btn) return;
  state.activeCategory = btn.dataset.cat;
  renderCategoryChips();
  renderTools();
});

$('toolList').addEventListener('click', (e) => {
  const item = e.target.closest('[data-tool]');
  if (!item) return;
  selectTool(item.dataset.tool);
});

$('btnRefreshTools').addEventListener('click', async () => {
  try {
    const res = await fetch('/api/tools?refresh=1');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.tools = data.tools || [];
    renderTools();
  } catch (err) {
    alert(`刷新工具列表失败：${err.message}`);
  }
});

$('btnFillTemplate').addEventListener('click', () => {
  if (!state.selectedTool) return;
  $('argsInput').value = JSON.stringify(buildTemplateFromSchema(state.selectedTool.inputSchema), null, 2);
});

$('btnFormatJson').addEventListener('click', () => {
  try {
    const parsed = JSON.parse($('argsInput').value || '{}');
    $('argsInput').value = JSON.stringify(parsed, null, 2);
  } catch (err) {
    alert(`JSON 格式有误：${err.message}`);
  }
});

$('btnRunTool').addEventListener('click', async () => {
  if (!state.selectedTool) return;
  let parsedArgs = {};
  try {
    parsedArgs = JSON.parse($('argsInput').value.trim() || '{}');
    if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
      throw new Error('参数必须为 JSON 对象');
    }
  } catch (err) {
    alert(`参数 JSON 解析失败：${err.message}`);
    return;
  }
  await runTool(state.selectedTool.name, parsedArgs, 'console');
});

$('btnCopyResult').addEventListener('click', async () => {
  if (!state.lastResultText) return;
  try {
    await navigator.clipboard.writeText(state.lastResultText);
    $('btnCopyResult').textContent = '已复制';
    setTimeout(() => { $('btnCopyResult').textContent = '复制'; }, 1200);
  } catch (err) {
    alert(`复制失败：${err.message}`);
  }
});

$('btnSwStatus').addEventListener('click', async () => {
  selectTool('sw_status', {});
  await runTool('sw_status', {}, 'console');
});

$('logList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-replay-id]');
  if (!btn) return;
  const entry = state.logs.find((l) => l.id === btn.dataset.replayId);
  if (!entry) return;
  selectTool(entry.tool, entry.arguments || {});
});

document.querySelectorAll('[data-log-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-log-filter]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.logFilter = btn.dataset.logFilter;
    renderLogs();
  });
});

$('btnClearLogs').addEventListener('click', async () => {
  try {
    const res = await fetch('/api/logs', { method: 'DELETE' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    alert(`清空日志失败：${err.message}`);
  }
});

$('statusPill').addEventListener('click', openSettings);
$('btnOpenSettings').addEventListener('click', openSettings);
$('btnCloseSettings').addEventListener('click', () => $('settingsModal').classList.add('hidden'));
$('settingsModal').addEventListener('click', (e) => {
  if (e.target === $('settingsModal')) $('settingsModal').classList.add('hidden');
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('settingsModal').classList.contains('hidden')) {
    $('settingsModal').classList.add('hidden');
  }
});

$('cfgMode').addEventListener('change', toggleModeFields);

$('btnApplyConfig').addEventListener('click', async () => {
  let rawUrl = $('cfgUrl').value.trim();
  if (rawUrl && !/^https?:\/\//i.test(rawUrl)) {
    rawUrl = `${window.location.protocol}//${rawUrl}`;
  }
  await applyConfig({ mode: $('cfgMode').value, url: rawUrl });
});

$('btnApplyStdio').addEventListener('click', async () => {
  if (state.stdioConfigLocked) {
    await applyConfig({ mode: 'stdio' });
    return;
  }
  await applyConfig({
    mode: 'stdio',
    stdioCommand: $('cfgStdioCmd').value.trim(),
    stdioArgs: parseArgsInputList($('cfgStdioArgs').value),
  });
});

$('btnReconnect').addEventListener('click', async () => {
  try {
    const res = await fetch('/api/reconnect', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.mcpStatus = data.mcp;
    if (Array.isArray(data.tools)) state.tools = data.tools;
    renderStatus();
    renderTools();
  } catch (err) {
    alert(`重连失败：${err.message}`);
  }
});

$('btnResetDefault').addEventListener('click', async () => {
  await applyConfig({ resetDefault: true });
});
