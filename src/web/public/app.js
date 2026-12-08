// Astra Local Studio Web Client — zero build-step, synced 1:1 with Astra CLI core.

const $ = (id) => document.getElementById(id);

const state = {
  snapshot: null,
  configData: null,
  liveText: '',
  liveSegments: [],
  runStartedAt: 0,
  timerInterval: null,
  historyIdx: -1,
  draftBackup: '',
  popupItems: [],
  popupSel: 0,
  popupMode: null, // 'slash' | 'file' | null
};

const CUSTOM_MODEL = '__custom__';
const CUSTOM_LOC = '__custom_loc__';

const SLASH_COMMANDS = [
  { cmd: '/config', desc: 'Open Provider & Model configuration modal' },
  { cmd: '/mcp', desc: 'Open MCP Servers & Connectors modal' },
  { cmd: '/skills', desc: 'Open Agent Skills (SKILL.md) modal' },
  { cmd: '/diff', desc: 'Show workspace git diff' },
  { cmd: '/undo', desc: 'Revert file changes from last turn' },
  { cmd: '/compact', desc: 'Compact older turns into structured working memory' },
  { cmd: '/new', desc: 'Start a fresh session (keeps prior session saved)' },
];

// ---------- Helpers ----------

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// Lightweight safe Markdown renderer (HTML-escaped before formatting)
function renderMarkdown(raw) {
  if (!raw) return '';
  const blocks = [];
  const withPlaceholders = String(raw).replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = blocks.length;
    blocks.push({ lang: lang || 'text', code: code.replace(/\n$/, '') });
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  const lines = withPlaceholders.split(/\r?\n/);
  const out = [];
  let inList = null;

  const closeList = () => {
    if (inList) {
      out.push(`</${inList}>`);
      inList = null;
    }
  };

  const inline = (line) => {
    let s = esc(line);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    return s;
  };

  for (const line of lines) {
    const blockMatch = /^\u0000CODEBLOCK_(\d+)\u0000$/.exec(line.trim());
    if (blockMatch) {
      closeList();
      const b = blocks[Number(blockMatch[1])];
      out.push(
        `<div class="code-block"><div class="code-head"><span>${esc(b.lang)}</span><button type="button" class="copy-code-btn" data-copy-idx="${blockMatch[1]}">Copy</button></div><pre><code>${esc(b.code)}</code></pre></div>`
      );
      continue;
    }

    const h3 = /^###\s+(.*)$/.exec(line);
    const h2 = /^##\s+(.*)$/.exec(line);
    const h1 = /^#\s+(.*)$/.exec(line);
    if (h3) { closeList(); out.push(`<h3>${inline(h3[1])}</h3>`); continue; }
    if (h2) { closeList(); out.push(`<h2>${inline(h2[1])}</h2>`); continue; }
    if (h1) { closeList(); out.push(`<h1>${inline(h1[1])}</h1>`); continue; }

    const ul = /^\s*[-*]\s+(.*)$/.exec(line);
    if (ul) {
      if (inList !== 'ul') { closeList(); out.push('<ul>'); inList = 'ul'; }
      out.push(`<li>${inline(ul[1])}</li>`);
      continue;
    }
    const ol = /^\s*\d+\.\s+(.*)$/.exec(line);
    if (ol) {
      if (inList !== 'ol') { closeList(); out.push('<ol>'); inList = 'ol'; }
      out.push(`<li>${inline(ol[1])}</li>`);
      continue;
    }

    if (line.trim() === '') {
      closeList();
      continue;
    }
    closeList();
    out.push(`<p>${inline(line)}</p>`);
  }
  closeList();

  let html = out.join('\n');
  // Re-inline any codeblock placeholders that appeared mid-paragraph
  html = html.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, n) => {
    const b = blocks[Number(n)];
    return `<div class="code-block"><div class="code-head"><span>${esc(b.lang)}</span><button type="button" class="copy-code-btn">Copy</button></div><pre><code>${esc(b.code)}</code></pre></div>`;
  });
  return html;
}

function formatRelTime(iso) {
  const diff = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function renderSegmentsHTML(segments) {
  if (!segments || segments.length === 0) return '';
  const cards = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.type === 'notice') {
      cards.push(`<div class="notice-chip">${esc(seg.message)}</div>`);
    } else if (seg.type === 'tool-call') {
      const next = segments[i + 1];
      let resultOutput = '';
      let isError = false;
      if (next && next.type === 'tool-result' && next.toolName === seg.toolName) {
        resultOutput = next.output || '';
        isError = Boolean(next.isError);
        i++;
      }
      const summary = seg.summary || (seg.input ? JSON.stringify(seg.input) : '');
      cards.push(
        `<details class="tool-card${isError ? ' error' : ''}">` +
          `<summary><span class="tname">${esc(seg.toolName)}</span><span class="tsum">${esc(summary)}</span><span>${isError ? 'error' : resultOutput ? 'done' : 'running…'}</span></summary>` +
          (resultOutput ? `<pre>${esc(resultOutput)}</pre>` : '') +
        `</details>`
      );
    } else if (seg.type === 'tool-result') {
      cards.push(
        `<details class="tool-card${seg.isError ? ' error' : ''}">` +
          `<summary><span class="tname">${esc(seg.toolName)}</span><span class="tsum">tool output</span></summary>` +
          `<pre>${esc(seg.output)}</pre>` +
        `</details>`
      );
    }
  }
  return cards.join('');
}

function scrollToBottom() {
  const sc = $('chatScroll');
  sc.scrollTop = sc.scrollHeight;
}

// ---------- Rendering ----------

function renderSnapshot(snap) {
  state.snapshot = snap;
  $('versionLabel').textContent = `v${snap.version} · Local Studio`;
  $('cwdLabel').textContent = snap.cwd;
  $('cwdLabel').title = snap.cwd;

  // Model pill
  const pill = $('modelPillBtn');
  if (snap.model.providerId && snap.model.modelId) {
    pill.classList.remove('unconfigured');
    $('activeModelLabel').textContent = `${snap.model.providerId}/${snap.model.modelId}`;
    $('navProviderPill').textContent = snap.model.providerId;
  } else {
    pill.classList.add('unconfigured');
    $('activeModelLabel').textContent = 'Configure Provider';
    $('navProviderPill').textContent = 'setup';
  }

  // Vertex GCP pill
  const vPill = $('vertexPill');
  if (snap.model.vertexProject) {
    vPill.textContent = `GCP: ${snap.model.vertexProject} (${snap.model.vertexLocation || 'global'})`;
    vPill.classList.remove('hidden');
  } else {
    vPill.classList.add('hidden');
  }

  // Effort
  $('effortSelect').value = snap.effort || 'medium';
  $('effortWrap').classList.toggle('hidden', !snap.model.supportsEffort);

  // Tokens & Undo
  const tok = snap.session?.usage?.totalTokens || 0;
  $('tokensLabel').textContent = `${tok.toLocaleString()} tok`;
  $('undoBtn').disabled = snap.undoCount === 0 || snap.isRunning;
  $('undoBadge').textContent = String(snap.undoCount);
  $('undoBadge').classList.toggle('hidden', snap.undoCount === 0);

  // Nav pills
  const mcpConnected = (snap.mcpStatuses || []).filter((s) => s.state === 'connected').length;
  $('navMcpPill').textContent = `${mcpConnected}/${(snap.mcpStatuses || []).length}`;
  $('navSkillsPill').textContent = String((snap.skills || []).length);

  // Update banner
  const upd = snap.updateStatus;
  if (upd && upd.status === 'update-available') {
    $('updateBannerText').textContent = `Update available: v${upd.currentVersion} → v${upd.latestVersion}`;
    $('updateBanner').classList.remove('hidden');
  } else {
    $('updateBanner').classList.add('hidden');
  }

  // Sessions list
  const sessions = snap.sessions || [];
  $('sessionsCount').textContent = String(sessions.length);
  const sList = $('sessionsList');
  if (sessions.length === 0) {
    sList.innerHTML = '<div style="padding:8px 6px;font-size:12.5px;color:var(--dim)">No saved sessions in this folder yet.</div>';
  } else {
    sList.innerHTML = sessions.map((s) => {
      const active = s.id === snap.session.id ? ' active' : '';
      return (
        `<div class="session-item${active}" data-sid="${esc(s.id)}">` +
          `<div class="session-info">` +
            `<div class="session-title">${esc(s.title)}</div>` +
            `<div class="session-meta">${s.turnCount} turns · ${formatRelTime(s.updatedAt)}</div>` +
          `</div>` +
          `<button type="button" class="session-del" data-del-sid="${esc(s.id)}" title="Delete session">&times;</button>` +
        `</div>`
      );
    }).join('');
  }

  // Turns
  const turns = snap.session?.turns || [];
  $('welcomeView').classList.toggle('hidden', turns.length > 0 || snap.isRunning);
  $('turnsList').innerHTML = turns.map((t) => {
    const metaParts = [];
    if (t.usage?.totalTokens) metaParts.push(`${t.usage.totalTokens.toLocaleString()} tok`);
    if (t.durationMs) metaParts.push(`${(t.durationMs / 1000).toFixed(1)}s`);
    const metaHtml = metaParts.length ? `<div class="turn-meta"><span>${metaParts.join(' · ')}</span></div>` : '';
    return (
      `<div class="turn">` +
        `<div class="msg-user">${esc(t.userPrompt)}</div>` +
        `<div class="msg-assistant${t.isSystemNotice ? ' notice' : ''}">` +
          `<div class="segments">${renderSegmentsHTML(t.segments)}</div>` +
          `<div class="markdown">${renderMarkdown(t.agentResponse)}</div>` +
          metaHtml +
        `</div>` +
      `</div>`
    );
  }).join('');

  // Running state
  setRunningUI(Boolean(snap.isRunning));

  // Pending permission
  if (snap.pendingPermission) {
    showPermissionBanner(snap.pendingPermission);
  } else {
    $('permBanner').classList.add('hidden');
  }

  scrollToBottom();
}

function setRunningUI(running) {
  $('sendBtn').classList.toggle('hidden', running);
  $('stopBtn').classList.toggle('hidden', !running);
  $('promptInput').disabled = running;
  $('compactBtn').disabled = running;
  $('newSessionBtn').disabled = running;
  $('composerHint').textContent = running ? 'Generating… press Esc to cancel' : 'Enter to send';

  if (running) {
    if (!state.runStartedAt) state.runStartedAt = Date.now();
    clearInterval(state.timerInterval);
    state.timerInterval = setInterval(() => {
      const secs = Math.floor((Date.now() - state.runStartedAt) / 1000);
      $('activityTimer').textContent = `${secs}s`;
    }, 500);
  } else {
    state.runStartedAt = 0;
    clearInterval(state.timerInterval);
    state.timerInterval = null;
    $('liveTurn').classList.add('hidden');
  }
}

function describeActivity(act) {
  if (!act || act.phase === 'idle') return '';
  if (act.detail) return act.detail;
  switch (act.phase) {
    case 'connecting': return `Contacting model (step ${act.step || 1})…`;
    case 'reasoning': return act.preview ? `Reasoning: ${act.preview}` : `Reasoning (${act.chars || 0} chars)…`;
    case 'preparing-tool': return `Preparing ${act.toolName} (${act.chars || 0} chars)…`;
    case 'running-tool': return `Running ${act.toolName}${act.summary ? `: ${act.summary}` : ''}…`;
    case 'streaming': return `Streaming response (${act.chars || 0} chars)…`;
    default: return 'Working…';
  }
}

function showPermissionBanner(perm) {
  const card = $('permCard');
  const isHigh = perm.risk === 'high';
  card.classList.toggle('high-risk', isHigh);
  $('permRiskBadge').classList.toggle('hidden', !isHigh);
  $('permAllowSessionBtn').classList.toggle('hidden', isHigh);
  $('permToolName').textContent = perm.toolName;
  $('permSummary').textContent = perm.summary;
  card.dataset.permId = perm.id;
  $('permBanner').classList.remove('hidden');
}

// ---------- SSE Connection ----------

function connectEvents() {
  const es = new EventSource('/api/events', { withCredentials: true });

  es.addEventListener('state', (e) => {
    renderSnapshot(JSON.parse(e.data));
  });

  es.addEventListener('run-start', (e) => {
    const data = JSON.parse(e.data);
    state.liveText = '';
    state.liveSegments = [];
    state.runStartedAt = Date.now();
    $('welcomeView').classList.add('hidden');
    $('liveUserPrompt').textContent = data.prompt;
    $('liveSegments').innerHTML = '';
    $('liveMarkdown').innerHTML = '';
    $('activityText').textContent = 'Contacting model…';
    $('activityTimer').textContent = '0s';
    $('liveTurn').classList.remove('hidden');
    setRunningUI(true);
    scrollToBottom();
  });

  es.addEventListener('token', (e) => {
    const data = JSON.parse(e.data);
    state.liveText += data.delta || '';
    $('liveMarkdown').innerHTML = renderMarkdown(state.liveText);
    scrollToBottom();
  });

  es.addEventListener('segment', (e) => {
    const seg = JSON.parse(e.data);
    state.liveSegments.push(seg);
    $('liveSegments').innerHTML = renderSegmentsHTML(state.liveSegments);
    scrollToBottom();
  });

  es.addEventListener('activity', (e) => {
    const act = JSON.parse(e.data);
    const label = describeActivity(act);
    if (label) $('activityText').textContent = label;
  });

  es.addEventListener('permission-request', (e) => {
    showPermissionBanner(JSON.parse(e.data));
  });

  es.addEventListener('permission-resolved', () => {
    $('permBanner').classList.add('hidden');
  });

  es.addEventListener('turn-complete', (e) => {
    const data = JSON.parse(e.data);
    if (state.snapshot) {
      state.snapshot.session.turns.push(data.turn);
      state.snapshot.session.usage = data.usage;
      state.snapshot.undoCount = data.undoCount;
      state.snapshot.sessions = data.sessions;
      if (data.workspaceFiles) state.snapshot.workspaceFiles = data.workspaceFiles;
      state.snapshot.session.compactedSummary = data.compactedSummary;
      state.snapshot.isRunning = false;
      renderSnapshot(state.snapshot);
    }
  });

  es.addEventListener('run-error', (e) => {
    const data = JSON.parse(e.data);
    showToast(data.message || 'Agent error');
    setRunningUI(false);
  });
}

// ---------- Modals ----------

function openModal(modalId) {
  $('modalBackdrop').classList.remove('hidden');
  document.querySelectorAll('.modal').forEach((m) => m.classList.add('hidden'));
  $(modalId).classList.remove('hidden');
}

function closeModals() {
  $('modalBackdrop').classList.add('hidden');
  document.querySelectorAll('.modal').forEach((m) => m.classList.add('hidden'));
}

async function openConfigModal() {
  try {
    const data = await api('/api/config');
    state.configData = data;

    const pSel = $('cfgProvider');
    pSel.innerHTML = Object.values(data.providers)
      .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)
      .join('');

    const activePid =
      data.activeProvider && data.providers[data.activeProvider]
        ? data.activeProvider
        : Object.keys(data.providers)[0];
    pSel.value = activePid;
    populateConfigFields(activePid);
    $('cfgError').classList.add('hidden');
    openModal('configModal');
  } catch (err) {
    showToast(err.message);
  }
}

function populateConfigFields(pid) {
  const data = state.configData;
  if (!data) return;
  const prov = data.providers[pid];
  if (!prov) return;

  const mSel = $('cfgModel');
  const models = prov.models || [];
  mSel.innerHTML = [
    ...models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`),
    `<option value="${CUSTOM_MODEL}">+ Enter custom model ID…</option>`,
  ].join('');

  if (prov.selectedModel && models.includes(prov.selectedModel)) {
    mSel.value = prov.selectedModel;
    $('cfgCustomModelWrap').classList.add('hidden');
    $('cfgCustomModel').value = '';
  } else if (prov.selectedModel) {
    mSel.value = CUSTOM_MODEL;
    $('cfgCustomModelWrap').classList.remove('hidden');
    $('cfgCustomModel').value = prov.selectedModel;
  } else if (models.length > 0) {
    mSel.value = models[0];
    $('cfgCustomModelWrap').classList.add('hidden');
    $('cfgCustomModel').value = '';
  } else {
    mSel.value = CUSTOM_MODEL;
    $('cfgCustomModelWrap').classList.remove('hidden');
    $('cfgCustomModel').value = '';
  }

  const isVertex = prov.sdkAdapter === 'google-vertex';
  $('cfgCustomModelHint').textContent = isVertex
    ? 'Supports Vertex Gemini models and Claude-on-Vertex (claude-*) via Google ADC'
    : 'Saved locally to ~/.astra/config.json — works with any provider model ID';

  // API Key fields
  $('cfgApiKeyWrap').classList.toggle('hidden', !prov.requiresApiKey);
  $('cfgApiKey').value = '';
  if (prov.requiresApiKey) {
    const note = $('cfgKeyStatus');
    note.classList.remove('ok', 'warn');
    if (prov.envPresent) {
      note.textContent = `✓ Environment variable ${prov.envVar} is set (used automatically).`;
      note.classList.add('ok');
    } else if (prov.hasStoredKey) {
      note.textContent = '✓ API key already stored in ~/.astra/astra-cred.json.';
      note.classList.add('ok');
    } else {
      note.textContent = `⚠ No key found yet. Enter a key below or set ${prov.envVar}.`;
      note.classList.add('warn');
    }
  }

  // Vertex GCP ADC fields
  $('cfgVertexWrap').classList.toggle('hidden', !isVertex);
  if (isVertex) {
    const adc = data.adc || { detected: false, source: 'none' };
    const adcEl = $('cfgAdcStatus');
    adcEl.classList.remove('ok', 'warn');
    if (adc.detected) {
      adcEl.textContent =
        adc.source === 'env-file'
          ? '✓ Google ADC detected via GOOGLE_APPLICATION_CREDENTIALS'
          : '✓ Google ADC detected via gcloud application-default credentials';
      adcEl.classList.add('ok');
    } else if (adc.missingEnvPath) {
      adcEl.textContent = `⚠ GOOGLE_APPLICATION_CREDENTIALS file not found: ${adc.missingEnvPath}`;
      adcEl.classList.add('warn');
    } else {
      adcEl.textContent = '⚠ Local ADC not found — run: gcloud auth application-default login';
      adcEl.classList.add('warn');
    }

    $('cfgVertexProject').value = prov.vertexProject || '';
    const presets = data.vertexLocationPresets || ['global', 'us-central1'];
    const locSel = $('cfgVertexLocation');
    locSel.innerHTML = [
      ...presets.map((l) => `<option value="${esc(l)}">${esc(l === 'global' ? 'global (recommended for Gemini 3/4)' : l)}</option>`),
      `<option value="${CUSTOM_LOC}">+ Enter custom region…</option>`,
    ].join('');

    const curLoc = prov.vertexLocation || 'global';
    if (presets.includes(curLoc)) {
      locSel.value = curLoc;
      $('cfgVertexCustomLocWrap').classList.add('hidden');
      $('cfgVertexCustomLoc').value = '';
    } else {
      locSel.value = CUSTOM_LOC;
      $('cfgVertexCustomLocWrap').classList.remove('hidden');
      $('cfgVertexCustomLoc').value = curLoc;
    }
  }
}

async function openMcpModal() {
  renderMcpList(state.snapshot?.mcpStatuses || []);
  $('mcpError').classList.add('hidden');
  openModal('mcpModal');
}

function renderMcpList(servers) {
  const list = $('mcpList');
  if (!servers || servers.length === 0) {
    list.innerHTML = '<div style="font-size:13px;color:var(--dim)">No MCP servers configured yet. Add a local stdio or HTTP/HTTPS connector below.</div>';
    return;
  }
  list.innerHTML = servers.map((s) => {
    const sub = s.state === 'error'
      ? `error: ${s.error || 'failed'}`
      : `${s.transport} · ${s.target} · ${s.toolCount} tool${s.toolCount === 1 ? '' : 's'}`;
    return (
      `<div class="list-row">` +
        `<div class="list-row-info">` +
          `<div class="list-row-title"><span class="state-dot ${esc(s.state)}"></span>${esc(s.name)} <span class="pill">${esc(s.scope)}</span></div>` +
          `<div class="list-row-sub" title="${esc(sub)}">${esc(sub)}</div>` +
        `</div>` +
        `<div class="list-row-actions">` +
          (s.scope === 'global'
            ? `<button type="button" class="btn small" data-mcp-toggle="${esc(s.name)}" data-enabled="${!s.enabled}">${s.enabled ? 'Disable' : 'Enable'}</button>` +
              `<button type="button" class="btn small danger" data-mcp-del="${esc(s.name)}">Remove</button>`
            : '<span class="pill">project</span>') +
        `</div>` +
      `</div>`
    );
  }).join('');
}

function openSkillsModal() {
  const list = $('skillsList');
  const skills = state.snapshot?.skills || [];
  if (skills.length === 0) {
    list.innerHTML = '<div style="font-size:13px;color:var(--dim)">No skills discovered yet. Create one below to scaffold a SKILL.md template.</div>';
  } else {
    list.innerHTML = skills.map((s) => (
      `<div class="list-row">` +
        `<div class="list-row-info">` +
          `<div class="list-row-title">/${esc(s.name)} <span class="pill">${esc(s.scope)}</span></div>` +
          `<div class="list-row-sub">${esc(s.description)}</div>` +
        `</div>` +
        `<div class="list-row-actions">` +
          `<button type="button" class="btn small primary" data-use-skill="${esc(s.name)}">Use</button>` +
        `</div>` +
      `</div>`
    )).join('');
  }
  $('skillError').classList.add('hidden');
  openModal('skillsModal');
}

async function openDiffModal() {
  $('diffOutput').textContent = 'Loading git diff…';
  openModal('diffModal');
  try {
    const res = await api('/api/diff');
    $('diffOutput').textContent = res.diff || '(clean working tree)';
  } catch (err) {
    $('diffOutput').textContent = `Error: ${err.message}`;
  }
}

// ---------- Autocomplete (/ commands & skills, @ workspace files) ----------

function hidePopup() {
  state.popupMode = null;
  state.popupItems = [];
  $('autocompletePopup').classList.add('hidden');
}

function updateAutocomplete() {
  const input = $('promptInput');
  const val = input.value;
  const caret = input.selectionStart ?? val.length;
  const before = val.slice(0, caret);

  // Slash command/skill palette at start of input
  if (/^\/[^\s]*$/.test(before)) {
    const q = before.slice(1).toLowerCase();
    const skillItems = (state.snapshot?.skills || []).map((s) => ({
      insert: `/${s.name} `,
      label: `/${s.name}`,
      desc: `[skill] ${s.description}`,
    }));
    const cmdItems = SLASH_COMMANDS.map((c) => ({
      insert: c.cmd,
      label: c.cmd,
      desc: c.desc,
    }));
    const matches = [...cmdItems, ...skillItems].filter((x) =>
      x.label.slice(1).toLowerCase().includes(q) || x.desc.toLowerCase().includes(q)
    ).slice(0, 10);
    if (matches.length > 0) {
      state.popupMode = 'slash';
      state.popupItems = matches;
      state.popupSel = 0;
      renderPopup();
      return;
    }
  }

  // @file mention anywhere
  const atMatch = /(?:^|\s)@([^\s]*)$/.exec(before);
  if (atMatch) {
    const q = atMatch[1].toLowerCase();
    const files = (state.snapshot?.workspaceFiles || [])
      .filter((f) => f.toLowerCase().includes(q))
      .slice(0, 10)
      .map((f) => ({
        insert: `@${f} `,
        label: `@${f}`,
        desc: 'Attach workspace file',
        replaceLen: atMatch[1].length + 1,
      }));
    if (files.length > 0) {
      state.popupMode = 'file';
      state.popupItems = files;
      state.popupSel = 0;
      renderPopup();
      return;
    }
  }

  hidePopup();
}

function renderPopup() {
  const pop = $('autocompletePopup');
  pop.innerHTML = state.popupItems.map((item, idx) => (
    `<button type="button" class="popup-item${idx === state.popupSel ? ' active' : ''}" data-pidx="${idx}">` +
      `<code>${esc(item.label)}</code><span>${esc(item.desc)}</span>` +
    `</button>`
  )).join('');
  pop.classList.remove('hidden');
}

function applyPopupSelection(idx) {
  const item = state.popupItems[idx];
  if (!item) return;
  const input = $('promptInput');
  const val = input.value;
  const caret = input.selectionStart ?? val.length;
  if (state.popupMode === 'slash') {
    input.value = item.insert;
  } else if (state.popupMode === 'file') {
    const start = caret - item.replaceLen;
    input.value = val.slice(0, start) + item.insert + val.slice(caret);
    const nextPos = start + item.insert.length;
    input.setSelectionRange(nextPos, nextPos);
  }
  hidePopup();
  autoResizeInput();
  input.focus();
}

function autoResizeInput() {
  const el = $('promptInput');
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
}

// ---------- Actions ----------

async function sendPrompt() {
  const input = $('promptInput');
  const raw = input.value.trim();
  if (!raw || state.snapshot?.isRunning) return;

  hidePopup();

  // Client-side shortcuts for instant UI modals & actions
  if (raw === '/config') { input.value = ''; autoResizeInput(); void openConfigModal(); return; }
  if (raw === '/mcp') { input.value = ''; autoResizeInput(); void openMcpModal(); return; }
  if (raw === '/skills') { input.value = ''; autoResizeInput(); openSkillsModal(); return; }
  if (raw === '/diff') { input.value = ''; autoResizeInput(); void openDiffModal(); return; }
  if (raw === '/new' || raw === '/clear') {
    input.value = ''; autoResizeInput();
    await api('/api/sessions/new', { method: 'POST' });
    showToast('Started a fresh session');
    return;
  }
  if (raw === '/undo') {
    input.value = ''; autoResizeInput();
    await handleUndo();
    return;
  }
  if (raw === '/compact' || raw.startsWith('/compact ')) {
    const focus = raw.slice('/compact'.length).trim();
    input.value = ''; autoResizeInput();
    await handleCompact(focus);
    return;
  }

  input.value = '';
  state.historyIdx = -1;
  autoResizeInput();
  try {
    await api('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ prompt: raw }),
    });
  } catch (err) {
    showToast(err.message);
  }
}

async function handleUndo() {
  try {
    const res = await api('/api/undo', { method: 'POST' });
    showToast(`Reverted "${res.label}" (${res.restored.length} restored, ${res.removed.length} removed)`);
  } catch (err) {
    showToast(err.message);
  }
}

async function handleCompact(focus = '') {
  try {
    showToast('Compacting conversation…');
    const res = await api('/api/compact', {
      method: 'POST',
      body: JSON.stringify({ focus }),
    });
    showToast(`Compacted ${res.compactedCount} turns (~${res.tokensBefore} → ~${res.tokensAfter} tok)`);
  } catch (err) {
    showToast(err.message);
  }
}

async function resolvePermission(decision) {
  const id = $('permCard').dataset.permId;
  if (!id) return;
  try {
    await api(`/api/permissions/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    });
    $('permBanner').classList.add('hidden');
  } catch (err) {
    showToast(err.message);
  }
}

// ---------- Event Listeners ----------

$('sendBtn').addEventListener('click', () => void sendPrompt());
$('stopBtn').addEventListener('click', () => void api('/api/cancel', { method: 'POST' }));
$('newSessionBtn').addEventListener('click', async () => {
  await api('/api/sessions/new', { method: 'POST' });
  $('sidebar').classList.remove('open');
  showToast('Started a new session');
});

$('openConfigBtn').addEventListener('click', () => { $('sidebar').classList.remove('open'); void openConfigModal(); });
$('modelPillBtn').addEventListener('click', () => void openConfigModal());
$('openMcpBtn').addEventListener('click', () => { $('sidebar').classList.remove('open'); void openMcpModal(); });
$('openSkillsBtn').addEventListener('click', () => { $('sidebar').classList.remove('open'); openSkillsModal(); });
$('openDiffBtn').addEventListener('click', () => { $('sidebar').classList.remove('open'); void openDiffModal(); });
$('undoBtn').addEventListener('click', () => void handleUndo());
$('compactBtn').addEventListener('click', () => void handleCompact());
$('toggleSidebarBtn').addEventListener('click', () => $('sidebar').classList.toggle('open'));

$('checkUpdateBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/update/check', { method: 'POST' });
    const u = res.updateStatus;
    if (u?.status === 'update-available') {
      showToast(`Update available: v${u.latestVersion} — run "astra update"`);
    } else if (u?.status === 'up-to-date') {
      showToast(`Astra v${u.currentVersion} is up to date`);
    } else {
      showToast(u?.reason || 'Update check unavailable');
    }
  } catch (err) {
    showToast(err.message);
  }
});

$('effortSelect').addEventListener('change', async (e) => {
  try {
    await api('/api/effort', {
      method: 'POST',
      body: JSON.stringify({ effort: e.target.value }),
    });
    showToast(`Reasoning effort set to ${e.target.value}`);
  } catch (err) {
    showToast(err.message);
  }
});

$('permAllowOnceBtn').addEventListener('click', () => void resolvePermission('allow-once'));
$('permAllowSessionBtn').addEventListener('click', () => void resolvePermission('allow-session'));
$('permDenyBtn').addEventListener('click', () => void resolvePermission('deny'));

// Welcome cards
$('welcomeView').addEventListener('click', (e) => {
  const card = e.target.closest('.welcome-card');
  if (!card) return;
  if (card.dataset.action === 'config') void openConfigModal();
  else if (card.dataset.action === 'mcp') void openMcpModal();
  else if (card.dataset.action === 'skills') openSkillsModal();
  else if (card.dataset.insert) {
    const input = $('promptInput');
    input.value = card.dataset.insert;
    input.focus();
    updateAutocomplete();
  }
});

// Sessions click & delete
$('sessionsList').addEventListener('click', async (e) => {
  const delBtn = e.target.closest('[data-del-sid]');
  if (delBtn) {
    e.stopPropagation();
    await api('/api/sessions/delete', {
      method: 'POST',
      body: JSON.stringify({ id: delBtn.dataset.delSid }),
    });
    showToast('Session deleted');
    return;
  }
  const item = e.target.closest('[data-sid]');
  if (!item) return;
  try {
    await api('/api/sessions/load', {
      method: 'POST',
      body: JSON.stringify({ id: item.dataset.sid }),
    });
    $('sidebar').classList.remove('open');
  } catch (err) {
    showToast(err.message);
  }
});

// Copy code buttons in markdown
$('chatScroll').addEventListener('click', async (e) => {
  const btn = e.target.closest('.copy-code-btn');
  if (!btn) return;
  const code = btn.closest('.code-block')?.querySelector('code')?.textContent || '';
  try {
    await navigator.clipboard.writeText(code);
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1400);
  } catch {
    showToast('Copy failed');
  }
});

// Composer keyboard handling
$('promptInput').addEventListener('input', () => {
  autoResizeInput();
  updateAutocomplete();
});

$('promptInput').addEventListener('keydown', (e) => {
  if (state.popupMode) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      state.popupSel = (state.popupSel + 1) % state.popupItems.length;
      renderPopup();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      state.popupSel = (state.popupSel - 1 + state.popupItems.length) % state.popupItems.length;
      renderPopup();
      return;
    }
    if (e.key === 'Tab' || e.key === 'Enter') {
      e.preventDefault();
      applyPopupSelection(state.popupSel);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      hidePopup();
      return;
    }
  }

  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    void sendPrompt();
    return;
  }

  // Prompt history recall (↑/↓ on single-line input)
  const hist = state.snapshot?.promptHistory || [];
  const input = $('promptInput');
  if (e.key === 'ArrowUp' && !input.value.includes('\n') && hist.length > 0) {
    e.preventDefault();
    if (state.historyIdx === -1) {
      state.draftBackup = input.value;
      state.historyIdx = hist.length - 1;
    } else if (state.historyIdx > 0) {
      state.historyIdx--;
    }
    input.value = hist[state.historyIdx] || '';
    autoResizeInput();
  } else if (e.key === 'ArrowDown' && state.historyIdx !== -1 && !input.value.includes('\n')) {
    e.preventDefault();
    if (state.historyIdx < hist.length - 1) {
      state.historyIdx++;
      input.value = hist[state.historyIdx] || '';
    } else {
      state.historyIdx = -1;
      input.value = state.draftBackup;
    }
    autoResizeInput();
  }
});

$('autocompletePopup').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-pidx]');
  if (btn) applyPopupSelection(Number(btn.dataset.pidx));
});

// Modal close & global Esc
document.querySelectorAll('[data-close-modal]').forEach((btn) => btn.addEventListener('click', closeModals));
$('modalBackdrop').addEventListener('click', (e) => {
  if (e.target === $('modalBackdrop')) closeModals();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('modalBackdrop').classList.contains('hidden')) {
      closeModals();
    } else if (state.snapshot?.isRunning) {
      void api('/api/cancel', { method: 'POST' });
    }
  }
});

// Config modal interactions
$('cfgProvider').addEventListener('change', (e) => populateConfigFields(e.target.value));
$('cfgModel').addEventListener('change', (e) => {
  $('cfgCustomModelWrap').classList.toggle('hidden', e.target.value !== CUSTOM_MODEL);
});
$('cfgVertexLocation').addEventListener('change', (e) => {
  $('cfgVertexCustomLocWrap').classList.toggle('hidden', e.target.value !== CUSTOM_LOC);
});

$('configForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const providerId = $('cfgProvider').value;
  const isCustom = $('cfgModel').value === CUSTOM_MODEL;
  const modelId = (isCustom ? $('cfgCustomModel').value : $('cfgModel').value).trim();
  const isCustomLoc = $('cfgVertexLocation').value === CUSTOM_LOC;
  const vertexLocation = (isCustomLoc ? $('cfgVertexCustomLoc').value : $('cfgVertexLocation').value).trim();

  try {
    await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        providerId,
        modelId,
        saveAsCustom: isCustom,
        apiKey: $('cfgApiKey').value.trim(),
        vertexProject: $('cfgVertexProject').value.trim(),
        vertexLocation,
      }),
    });
    closeModals();
    showToast(`Active model: ${providerId}/${modelId}`);
  } catch (err) {
    $('cfgError').textContent = err.message;
    $('cfgError').classList.remove('hidden');
  }
});

// MCP modal interactions
$('mcpTransport').addEventListener('change', (e) => {
  const isStdio = e.target.value === 'stdio';
  $('mcpHttpFields').classList.toggle('hidden', isStdio);
  $('mcpStdioFields').classList.toggle('hidden', !isStdio);
});

$('mcpForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('mcpError').classList.add('hidden');
  try {
    const res = await api('/api/mcp', {
      method: 'POST',
      body: JSON.stringify({
        name: $('mcpName').value.trim(),
        transport: $('mcpTransport').value,
        url: $('mcpUrl').value.trim(),
        authHeader: $('mcpAuthHeader').value.trim(),
        command: $('mcpCommand').value.trim(),
        args: $('mcpArgs').value.trim(),
      }),
    });
    $('mcpForm').reset();
    $('mcpHttpFields').classList.remove('hidden');
    $('mcpStdioFields').classList.add('hidden');
    renderMcpList(res.servers);
    showToast('MCP connector saved & connected');
  } catch (err) {
    $('mcpError').textContent = err.message;
    $('mcpError').classList.remove('hidden');
  }
});

$('mcpList').addEventListener('click', async (e) => {
  const toggleBtn = e.target.closest('[data-mcp-toggle]');
  if (toggleBtn) {
    const res = await api('/api/mcp/toggle', {
      method: 'POST',
      body: JSON.stringify({
        name: toggleBtn.dataset.mcpToggle,
        enabled: toggleBtn.dataset.enabled === 'true',
      }),
    });
    renderMcpList(res.servers);
    return;
  }
  const delBtn = e.target.closest('[data-mcp-del]');
  if (delBtn) {
    const res = await api('/api/mcp/delete', {
      method: 'POST',
      body: JSON.stringify({ name: delBtn.dataset.mcpDel }),
    });
    renderMcpList(res.servers);
    showToast('MCP server removed');
  }
});

$('mcpReloadBtn').addEventListener('click', async () => {
  const res = await api('/api/mcp/reload', { method: 'POST' });
  renderMcpList(res.servers);
  showToast('MCP servers reloaded');
});

// Skills modal interactions
$('skillsList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-use-skill]');
  if (!btn) return;
  closeModals();
  const input = $('promptInput');
  input.value = `/${btn.dataset.useSkill} `;
  input.focus();
  autoResizeInput();
});

$('skillCreateForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('skillError').classList.add('hidden');
  try {
    const res = await api('/api/skills/create', {
      method: 'POST',
      body: JSON.stringify({ name: $('newSkillName').value.trim() }),
    });
    $('newSkillName').value = '';
    showToast(`Created skill at ${res.skill.filePath}`);
    openSkillsModal();
  } catch (err) {
    $('skillError').textContent = err.message;
    $('skillError').classList.remove('hidden');
  }
});

$('skillsReloadBtn').addEventListener('click', async () => {
  const res = await api('/api/skills/reload', { method: 'POST' });
  showToast(`Reloaded ${res.count} skill(s)`);
  openSkillsModal();
});

// ---------- Boot ----------
async function boot() {
  try {
    const snap = await api('/api/state');
    renderSnapshot(snap);
    connectEvents();
  } catch (err) {
    showToast(err.message);
  }
}

void boot();
