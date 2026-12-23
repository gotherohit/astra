// Astra Studio Web Client — synced 1:1 with Astra CLI core.

const $ = (id) => document.getElementById(id);

const state = {
  snapshot: null,
  configData: null,
  activeSettingsTab: 'models',
  liveText: '',
  liveSegments: [],
  runStartedAt: 0,
  timerInterval: null,
  historyIdx: -1,
  draftBackup: '',
  popupItems: [],
  popupSel: 0,
  popupMode: null, // 'slash' | 'file' | null
  pendingAttachments: [], // [{ id, name, kind, mediaType, sizeBytes, base64, previewUrl? }]
  mcpEditingName: null,
  mcpExpandedLogs: new Set(),
};

const CUSTOM_MODEL = '__custom__';
const CUSTOM_LOC = '__custom_loc__';
const THEME_KEY = 'astra_studio_theme';

// Commands that open a panel here instead of printing text, as they do in the terminal.
const PANEL_COMMANDS = {
  '/config': () => openSettingsModal('models'),
  '/provider': () => openSettingsModal('endpoints'),
  '/mcp': () => openSettingsModal('mcp'),
  '/skills': () => openSettingsModal('skills'),
  '/memory': () => openSettingsModal('memory'),
  '/model': () => openModelPicker(),
  '/diff': () => openDiffModal(),
  '/voice': () => toggleHandsFreeVoiceMode(),
  '/export': () => handleExportSession(),
  '/undo': () => handleUndo(),
  '/update': () => $('checkUpdateBtn').click(),
  '/resume': () => {
    $('appShell').classList.remove('sidebar-collapsed');
    $('sidebar').classList.add('open');
    showToast('Pick a session from the list on the left');
  },
  '/steps': () => {
    // Only the outer box of a turn; boxes inside a closed one would stay invisible.
    const boxes = [...document.querySelectorAll('#turnsList details')].filter((d) => !d.parentElement.closest('details'));
    const last = boxes[boxes.length - 1];
    if (!last) return showToast('No tool steps recorded in this session yet.');
    last.open = true;
    last.scrollIntoView({ block: 'center' });
  },
  '/exit': () => showToast('Close this tab, then press Ctrl+C in the terminal that runs "astra ui".'),
};

// Answered by the server with the same text as in the terminal.
const SHARED_COMMANDS = new Set([
  '/permissions', '/trust', '/sandbox', '/lsp', '/ps', '/keys', '/provider', '/effort', '/status', '/usage',
]);

// ---------- Copying ----------

const COPY_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CLOSE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

async function copyText(text, name) {
  if (!text) return showToast(name === 'code block' ? 'No code block in this session yet' : 'Nothing to copy yet');
  try {
    await navigator.clipboard.writeText(text);
    showToast(`Copied ${name}`);
  } catch { showToast('Copy failed'); }
}

/** The same three choices as /copy in the terminal. */
function runCopyCommand(target) {
  const turns = [...(state.snapshot?.session?.turns || [])].reverse();
  if (target === 'prompt') {
    return copyText(turns.find((t) => t.noticeStyle !== 'line' && t.noticeStyle !== 'card')?.userPrompt, 'prompt');
  }
  if (target === 'code') {
    const blocks = document.querySelectorAll('#turnsList .msg-assistant:not(.notice) .asst-body > .markdown .code-block code');
    return copyText(blocks[blocks.length - 1]?.textContent, 'code block');
  }
  return copyText(turns.find((t) => !t.isSystemNotice && t.agentResponse)?.agentResponse, 'answer');
}

// ---------- Theme ----------

function applyTheme(mode) {
  const theme = mode === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', theme);
  $('themeSunIcon').classList.toggle('hidden', theme === 'light');
  $('themeMoonIcon').classList.toggle('hidden', theme !== 'light');
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* ignore */ }
}

function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem(THEME_KEY); } catch { /* ignore */ }
  applyTheme(saved === 'light' ? 'light' : 'dark');
}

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
let toastPinned = false;
let toastHovering = false;

function hideToast() {
  clearTimeout(toastTimer);
  toastPinned = false;
  const el = $('toast');
  el.classList.add('hidden');
  el.classList.remove('pinned');
}

function scheduleToastDismiss() {
  clearTimeout(toastTimer);
  if (toastPinned || toastHovering) return;
  toastTimer = setTimeout(() => hideToast(), 5000);
}

function showToast(msg) {
  const el = $('toast');
  const body = $('toastBody');
  const badge = $('toastBadge');
  toastPinned = false;
  el.classList.remove('pinned');
  if (badge) badge.textContent = 'Notice · click to pin';
  if (body) {
    body.textContent = msg;
    body.scrollTop = 0;
  } else {
    el.textContent = msg;
  }
  el.classList.remove('hidden');
  scheduleToastDismiss();
}

(function initInteractiveToast() {
  const el = $('toast');
  const handle = $('toastDragHandle');
  const closeBtn = $('toastCloseBtn');
  const badge = $('toastBadge');
  if (!el) return;

  closeBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    hideToast();
  });

  el.addEventListener('mouseenter', () => {
    toastHovering = true;
    clearTimeout(toastTimer);
  });
  el.addEventListener('mouseleave', () => {
    toastHovering = false;
    scheduleToastDismiss();
  });

  el.addEventListener('click', () => {
    if (!toastPinned) {
      toastPinned = true;
      clearTimeout(toastTimer);
      el.classList.add('pinned');
      if (badge) badge.textContent = 'Pinned · drag or close';
    }
  });

  // Draggable header
  let dragging = false;
  let offsetX = 0;
  let offsetY = 0;
  handle?.addEventListener('pointerdown', (e) => {
    if (e.target === closeBtn) return;
    dragging = true;
    toastPinned = true;
    clearTimeout(toastTimer);
    el.classList.add('pinned');
    if (badge) badge.textContent = 'Pinned · drag or close';
    const rect = el.getBoundingClientRect();
    offsetX = e.clientX - rect.left;
    offsetY = e.clientY - rect.top;
    el.style.right = 'auto';
    el.style.bottom = 'auto';
    el.style.left = `${rect.left}px`;
    el.style.top = `${rect.top}px`;
    handle.setPointerCapture(e.pointerId);
  });
  handle?.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const maxX = Math.max(8, window.innerWidth - el.offsetWidth - 8);
    const maxY = Math.max(8, window.innerHeight - el.offsetHeight - 8);
    const nextX = Math.min(Math.max(8, e.clientX - offsetX), maxX);
    const nextY = Math.min(Math.max(8, e.clientY - offsetY), maxY);
    el.style.left = `${nextX}px`;
    el.style.top = `${nextY}px`;
  });
  const endDrag = () => { dragging = false; };
  handle?.addEventListener('pointerup', endDrag);
  handle?.addEventListener('pointercancel', endDrag);
})();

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

// Lightweight, zero-dependency syntax highlighter (operates on plain text, escapes safely)
function highlightCode(code, lang) {
  const l = String(lang || '').toLowerCase();
  if (!code) return '';
  if (l === 'diff' || l === 'patch') {
    return code.split('\n').map((line) => {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) return `<span class="tok-meta">${esc(line)}</span>`;
      if (line.startsWith('@@')) return `<span class="tok-kw">${esc(line)}</span>`;
      if (line.startsWith('+')) return `<span class="tok-add">${esc(line)}</span>`;
      if (line.startsWith('-')) return `<span class="tok-del">${esc(line)}</span>`;
      return esc(line);
    }).join('\n');
  }

  const isJson = l === 'json' || l === 'jsonc' || l === 'jsonl';
  const isPy = l === 'py' || l === 'python';
  const isShell = l === 'sh' || l === 'bash' || l === 'zsh' || l === 'shell' || l === 'powershell' || l === 'ps1';
  const isSql = l === 'sql';
  const isYaml = l === 'yaml' || l === 'yml' || l === 'toml';
  const isMarkup = l === 'html' || l === 'xml' || l === 'svg';
  const isCode =
    isJson || isPy || isShell || isSql || isYaml || isMarkup ||
    ['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'javascript', 'typescript', 'java', 'go', 'rs', 'rust', 'c', 'cpp', 'cs', 'css', 'scss'].includes(l);

  if (!isCode) return esc(code);

  const kwSets = {
    py: /\b(def|class|return|import|from|as|if|elif|else|for|while|in|not|and|or|try|except|finally|with|yield|lambda|async|await|pass|break|continue|raise|True|False|None)\b/,
    shell: /\b(if|then|else|elif|fi|for|do|done|while|case|esac|function|export|local|return|exit|echo|cd|npm|npx|git|node|python|pip|astra)\b/,
    sql: /\b(SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|ON|GROUP|BY|ORDER|LIMIT|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|ALTER|DROP|AS|AND|OR|NOT|NULL|IN|IS|CASE|WHEN|THEN|ELSE|END|DISTINCT|COUNT|SUM|AVG)\b/i,
    default: /\b(const|let|var|function|return|import|export|from|default|class|extends|implements|interface|type|enum|if|else|for|while|do|switch|case|break|continue|try|catch|finally|throw|new|async|await|typeof|instanceof|void|true|false|null|undefined|this|super|public|private|readonly|struct|fn|impl|pub|match|package|func|defer|go)\b/,
  };

  const kwRe = isPy ? kwSets.py : isShell ? kwSets.shell : isSql ? kwSets.sql : kwSets.default;
  const tokenRe = isMarkup
    ? /(<!--[\s\S]*?-->|<\/?[A-Za-z][A-Za-z0-9:-]*|\/?>|[a-zA-Z_:][a-zA-Z0-9_.:-]*(?==)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g
    : isJson
      ? /("(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g
      : isYaml
        ? /(#[^\n]*|^[ \t]*[A-Za-z0-9_.-]+(?=:)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:true|false|null)\b|\b\d+(?:\.\d+)?\b)/gm
        : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|--[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b(?=\s*\()|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

  let out = '';
  let last = 0;
  let m;
  while ((m = tokenRe.exec(code)) !== null) {
    if (m.index > last) out += esc(code.slice(last, m.index));
    const tok = m[0];
    let cls = '';
    if (isMarkup) {
      if (tok.startsWith('<!--')) cls = 'tok-cm';
      else if (tok.startsWith('<') || tok === '>' || tok === '/>') cls = 'tok-kw';
      else if (tok.startsWith('"') || tok.startsWith("'")) cls = 'tok-str';
      else cls = 'tok-fn';
    } else if (isJson) {
      if (tok.startsWith('"')) {
        const nextChar = code.slice(tokenRe.lastIndex).trimStart()[0];
        cls = nextChar === ':' ? 'tok-fn' : 'tok-str';
      } else if (/^(true|false|null)$/.test(tok)) cls = 'tok-kw';
      else cls = 'tok-num';
    } else if (isYaml) {
      if (tok.startsWith('#')) cls = 'tok-cm';
      else if (tok.startsWith('"') || tok.startsWith("'")) cls = 'tok-str';
      else if (/^(true|false|null)$/.test(tok)) cls = 'tok-kw';
      else if (/^\d/.test(tok)) cls = 'tok-num';
      else cls = 'tok-fn';
    } else {
      if (tok.startsWith('//') || tok.startsWith('/*') || (tok.startsWith('#') && (isPy || isShell)) || (tok.startsWith('--') && isSql)) {
        cls = 'tok-cm';
      } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
        cls = 'tok-str';
      } else if (/^\d/.test(tok)) {
        cls = 'tok-num';
      } else if (kwRe.test(tok)) {
        cls = 'tok-kw';
      } else if (code[tokenRe.lastIndex] === '(') {
        cls = 'tok-fn';
      }
    }
    out += cls ? `<span class="${cls}">${esc(tok)}</span>` : esc(tok);
    last = tokenRe.lastIndex;
  }
  if (last < code.length) out += esc(code.slice(last));
  return out;
}

// Studio-grade safe Markdown renderer (HTML-escaped before formatting; supports streaming fences,
// syntax-highlighted code blocks, scrollable GFM tables, callouts, blockquotes, checklists, nested lists, H1-H5)
function renderMarkdown(raw) {
  if (!raw) return '';
  const blocks = [];
  const normalized = String(raw).replace(/\r\n/g, '\n');

  // Extract complete fenced blocks and gracefully handle an in-progress unclosed streaming fence
  let withPlaceholders = normalized.replace(/```([a-zA-Z0-9_+#.-]*)[ \t]*\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = blocks.length;
    blocks.push({ lang: lang || 'text', code: code.replace(/\n$/, ''), streaming: false });
    return `\n\u0000CODEBLOCK_${idx}\u0000\n`;
  });

  const openFenceIdx = withPlaceholders.search(/(?:^|\n)```([a-zA-Z0-9_+#.-]*)[ \t]*\n/);
  if (openFenceIdx !== -1) {
    const head = withPlaceholders.slice(0, openFenceIdx);
    const tail = withPlaceholders.slice(openFenceIdx).replace(/^\n/, '');
    const m = /^```([a-zA-Z0-9_+#.-]*)[ \t]*\n([\s\S]*)$/.exec(tail);
    if (m) {
      const idx = blocks.length;
      blocks.push({ lang: m[1] || 'text', code: m[2] || '', streaming: true });
      withPlaceholders = `${head}\n\u0000CODEBLOCK_${idx}\u0000\n`;
    }
  }

  const renderCodeBlock = (b) => {
    const langLabel = b.lang || 'text';
    const highlighted = highlightCode(b.code, langLabel);
    return (
      `<div class="code-block">` +
        `<div class="code-head">` +
          `<span class="code-lang">${esc(langLabel)}${b.streaming ? ' · streaming…' : ''}</span>` +
          `<button type="button" class="copy-code-btn">Copy</button>` +
        `</div>` +
        `<pre><code>${highlighted}</code></pre>` +
      `</div>`
    );
  };

  // Inline formatter that protects inline `code` spans before applying bold/italic/strike/links
  const inline = (line) => {
    const codeSpans = [];
    const masked = String(line).replace(/`([^`\n]+)`/g, (_m, inner) => {
      const idx = codeSpans.length;
      codeSpans.push(`<code>${esc(inner)}</code>`);
      return `\u0001ICODE_${idx}\u0001`;
    });
    let s = esc(masked);
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    s = s.replace(/(^|[\s(>])\*([^*\n]+)\*(?=$|[\s.,;:!?)]|$)/g, '$1<em>$2</em>');
    return s.replace(/\u0001ICODE_(\d+)\u0001/g, (_m, n) => codeSpans[Number(n)] || '');
  };

  const lines = withPlaceholders.split('\n');
  const out = [];
  const listStack = []; // [{ tag: 'ul'|'ol', indent: number }]
  let paraBuf = [];

  const flushPara = () => {
    if (paraBuf.length === 0) return;
    out.push(`<p>${paraBuf.map(inline).join('<br />')}</p>`);
    paraBuf = [];
  };

  const closeListsTo = (targetIndent) => {
    while (listStack.length > 0 && listStack[listStack.length - 1].indent > targetIndent) {
      out.push(`</${listStack.pop().tag}>`);
    }
  };
  const closeAllLists = () => {
    while (listStack.length > 0) out.push(`</${listStack.pop().tag}>`);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed === '') {
      flushPara();
      closeAllLists();
      continue;
    }

    const blockMatch = /^\u0000CODEBLOCK_(\d+)\u0000$/.exec(trimmed);
    if (blockMatch) {
      flushPara();
      closeAllLists();
      out.push(renderCodeBlock(blocks[Number(blockMatch[1])]));
      continue;
    }

    // GFM Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      flushPara();
      closeAllLists();
      const splitRow = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
      const headers = splitRow(line);
      const alignCells = lines[++i].trim().replace(/^\||\|$/g, '').split('|').map((c) => {
        const t = c.trim();
        if (t.startsWith(':') && t.endsWith(':')) return 'center';
        if (t.endsWith(':')) return 'right';
        return 'left';
      });
      const rows = [];
      while (i + 1 < lines.length && lines[i + 1].includes('|') && lines[i + 1].trim() !== '') {
        rows.push(splitRow(lines[++i]));
      }
      out.push(
        `<div class="table-wrap"><table><thead><tr>` +
          headers.map((h, ci) => `<th style="text-align:${alignCells[ci] || 'left'}">${h}</th>`).join('') +
        `</tr></thead><tbody>` +
          rows.map((r) => `<tr>${r.map((c, ci) => `<td style="text-align:${alignCells[ci] || 'left'}">${c}</td>`).join('')}</tr>`).join('') +
        `</tbody></table></div>`
      );
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      flushPara();
      closeAllLists();
      out.push('<hr />');
      continue;
    }

    // Blockquotes & GitHub-style callout alerts (> [!NOTE], > [!TIP], > [!IMPORTANT], > [!WARNING], > [!CAUTION])
    const bqStart = /^>\s?(.*)$/.exec(line);
    if (bqStart) {
      flushPara();
      closeAllLists();
      const bqLines = [bqStart[1]];
      while (i + 1 < lines.length && /^>\s?/.test(lines[i + 1])) {
        bqLines.push(lines[++i].replace(/^>\s?/, ''));
      }
      const alertMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.exec(bqLines[0].trim());
      if (alertMatch) {
        const kind = alertMatch[1].toLowerCase();
        const label = alertMatch[1].charAt(0).toUpperCase() + alertMatch[1].slice(1).toLowerCase();
        const body = bqLines.slice(1).filter((l) => l.trim() !== '').map(inline).join('<br />');
        out.push(`<div class="callout ${kind}"><div class="callout-title">${esc(label)}</div><div class="callout-body">${body}</div></div>`);
      } else {
        out.push(`<blockquote>${bqLines.map(inline).join('<br />')}</blockquote>`);
      }
      continue;
    }

    // Headings H1–H5
    const hMatch = /^(#{1,5})\s+(.+)$/.exec(line);
    if (hMatch) {
      flushPara();
      closeAllLists();
      const level = hMatch[1].length;
      out.push(`<h${level}>${inline(hMatch[2])}</h${level}>`);
      continue;
    }

    // Unordered / Checklist / Ordered lists (with clean nesting)
    const ulMatch = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    const olMatch = /^(\s*)\d+\.\s+(.*)$/.exec(line);
    if (ulMatch || olMatch) {
      flushPara();
      const indent = Math.floor((ulMatch ? ulMatch[1] : olMatch[1]).length / 2);
      const tag = ulMatch ? 'ul' : 'ol';
      const content = ulMatch ? ulMatch[2] : olMatch[2];

      closeListsTo(indent);
      const top = listStack[listStack.length - 1];
      if (!top || top.indent < indent) {
        out.push(`<${tag}>`);
        listStack.push({ tag, indent });
      } else if (top.tag !== tag) {
        out.push(`</${listStack.pop().tag}>`);
        out.push(`<${tag}>`);
        listStack.push({ tag, indent });
      }

      const taskMatch = ulMatch ? /^\[( |x|X)\]\s+(.*)$/.exec(content) : null;
      if (taskMatch) {
        const checked = taskMatch[1].toLowerCase() === 'x';
        out.push(
          `<li class="task-item${checked ? ' checked' : ''}">` +
            `<span class="task-box" aria-hidden="true">${checked ? '✓' : ''}</span>` +
            `<span>${inline(taskMatch[2])}</span>` +
          `</li>`
        );
      } else {
        out.push(`<li>${inline(content)}</li>`);
      }
      continue;
    }

    closeAllLists();
    paraBuf.push(line);
  }
  flushPara();
  closeAllLists();

  return out.join('\n').replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, n) => renderCodeBlock(blocks[Number(n)]));
}

function formatRelTime(iso) {
  const diff = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function toolIconSvg(toolName) {
  const n = (toolName || '').toLowerCase();
  if (n === 'bash') {
    return '<svg class="tool-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>';
  }
  if (n === 'grep' || n === 'glob' || n === 'delegate_research') {
    return '<svg class="tool-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';
  }
  if (n === 'web_fetch') {
    return '<svg class="tool-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>';
  }
  if (n.startsWith('mcp__')) {
    return '<svg class="tool-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a6 6 0 0 1-12 0V8z"/></svg>';
  }
  return '<svg class="tool-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
}

function renderSegmentsHTML(segments, options = {}) {
  if (!segments || segments.length === 0) return '';
  const includeIntermediateText = Boolean(options.includeIntermediateText);
  // Find index of the last non-text segment so only text *before* tool calls is treated as intermediate narration
  let lastWorkIdx = -1;
  if (includeIntermediateText) {
    for (let k = segments.length - 1; k >= 0; k--) {
      if (segments[k].type !== 'text') { lastWorkIdx = k; break; }
    }
  }
  const cards = [];
  const usedResultIndices = new Set();
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.type === 'text') {
      if (includeIntermediateText && i < lastWorkIdx && (seg.text || '').trim() !== '') {
        cards.push(`<div class="work-note">${renderMarkdown(seg.text)}</div>`);
      }
    } else if (seg.type === 'notice') {
      cards.push(`<div class="notice-chip">${esc(seg.message)}</div>`);
    } else if (seg.type === 'tool-call') {
      let hasResult = false;
      let resultOutput = '';
      let resultImages = null;
      let isError = false;
      for (let k = i + 1; k < segments.length; k++) {
        if (usedResultIndices.has(k)) continue;
        const cand = segments[k];
        if (cand && cand.type === 'tool-result' && cand.toolName === seg.toolName) {
          usedResultIndices.add(k);
          hasResult = true;
          resultOutput = cand.output || '';
          resultImages = Array.isArray(cand.images) && cand.images.length > 0 ? cand.images : null;
          isError = Boolean(cand.isError);
          break;
        }
      }
      const cls = isError ? ' error' : hasResult ? '' : ' running';
      const label = isError ? 'error' : hasResult ? 'done' : 'running';
      const summary = seg.summary || (seg.input ? JSON.stringify(seg.input) : '');
      const imgsHtml = resultImages
        ? `<div class="tool-shot-grid">${resultImages
            .map(
              (img) =>
                `<img class="tool-shot-img" src="data:${esc(img.mediaType || 'image/jpeg')};base64,${img.base64}" alt="${esc(img.caption || 'screenshot')}" loading="lazy" />`,
            )
            .join('')}</div>`
        : '';
      cards.push(
        `<details class="tool-card${cls}">` +
          `<summary>${toolIconSvg(seg.toolName)}<span class="tname">${esc(seg.toolName)}</span><span class="tsum">${esc(summary)}</span><span class="tool-state">${label}</span></summary>` +
          (resultOutput ? `<pre>${esc(resultOutput)}</pre>` : '') +
          imgsHtml +
        `</details>`
      );
    } else if (seg.type === 'tool-result') {
      if (usedResultIndices.has(i)) continue;
      const imgsHtml =
        Array.isArray(seg.images) && seg.images.length > 0
          ? `<div class="tool-shot-grid">${seg.images
              .map(
                (img) =>
                  `<img class="tool-shot-img" src="data:${esc(img.mediaType || 'image/jpeg')};base64,${img.base64}" alt="${esc(img.caption || 'screenshot')}" loading="lazy" />`,
              )
              .join('')}</div>`
          : '';
      cards.push(
        `<details class="tool-card${seg.isError ? ' error' : ''}">` +
          `<summary>${toolIconSvg(seg.toolName)}<span class="tname">${esc(seg.toolName)}</span><span class="tsum">tool output</span><span class="tool-state">${seg.isError ? 'error' : 'done'}</span></summary>` +
          `<pre>${esc(seg.output)}</pre>` +
          imgsHtml +
        `</details>`
      );
    }
  }
  return cards.join('');
}

function renderCompletedWorkBoxHTML(segments, durationMs) {
  if (!segments || segments.length === 0) return '';
  const inner = renderSegmentsHTML(segments, { includeIntermediateText: true });
  if (!inner) return '';

  const toolCounts = new Map();
  let toolTotal = 0;
  let noticeTotal = 0;
  let errorCount = 0;
  for (const seg of segments) {
    if (seg.type === 'tool-call') {
      toolTotal++;
      const shortName = seg.toolName.startsWith('mcp__')
        ? seg.toolName.split('__').slice(-1)[0]
        : seg.toolName;
      toolCounts.set(shortName, (toolCounts.get(shortName) || 0) + 1);
    } else if (seg.type === 'tool-result' && seg.isError) {
      errorCount++;
    } else if (seg.type === 'notice') {
      noticeTotal++;
    }
  }

  const stepCount = toolTotal || noticeTotal;
  const label = toolTotal > 0
    ? `Worked through ${toolTotal} step${toolTotal === 1 ? '' : 's'}`
    : `${noticeTotal} workspace note${noticeTotal === 1 ? '' : 's'}`;
  const toolChips = [...toolCounts.entries()]
    .slice(0, 5)
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .join(' · ');
  const errBadge = errorCount > 0
    ? `<span class="work-err-pill">${errorCount} error${errorCount === 1 ? '' : 's'}</span>`
    : '';
  const durBadge = durationMs && toolTotal > 0
    ? `<span class="work-dur">${(durationMs / 1000).toFixed(1)}s</span>`
    : '';

  return (
    `<details class="work-bundle${errorCount > 0 ? ' has-error' : ''}" data-steps="${stepCount}">` +
      `<summary class="work-bundle-head">` +
        `<svg class="work-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>` +
        `<span class="work-label">${esc(label)}</span>` +
        (toolChips ? `<span class="work-tools-summary">${esc(toolChips)}</span>` : '') +
        errBadge +
        durBadge +
      `</summary>` +
      `<div class="work-bundle-body">${inner}</div>` +
    `</details>`
  );
}

function renderColoredDiff(patchText) {
  const lines = String(patchText || '').split(/\r?\n/);
  return lines.map((line) => {
    let cls = '';
    if (line.startsWith('diff --git') || line.startsWith('--- ') || line.startsWith('+++ ')) cls = ' file';
    else if (line.startsWith('@@')) cls = ' hunk';
    else if (line.startsWith('+')) cls = ' add';
    else if (line.startsWith('-')) cls = ' del';
    return `<div class="diff-line${cls}">${esc(line || ' ')}</div>`;
  }).join('');
}

function scrollToBottom() {
  const sc = $('chatScroll');
  sc.scrollTop = sc.scrollHeight;
}

function updateSendEnabled() {
  const hasText = $('promptInput').value.trim() !== '';
  const hasFiles = state.pendingAttachments.length > 0;
  $('sendBtn').disabled = (!hasText && !hasFiles) || Boolean(state.snapshot?.isRunning);
}

function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileExtLabel(name, kind) {
  const m = /\.([a-zA-Z0-9]{1,6})$/.exec(name || '');
  if (m) return m[1].toUpperCase();
  if (kind === 'image') return 'IMG';
  if (kind === 'pdf') return 'PDF';
  return 'TXT';
}

function renderAttachmentsPillsHTML(attachments) {
  if (!attachments || attachments.length === 0) return '';
  return attachments.map((a) => {
    const badge = fileExtLabel(a.name, a.kind);
    const kindCls = a.kind === 'pdf' ? ' pdf' : '';
    return (
      `<span class="msg-att-pill" title="${esc(a.name)} (${formatFileSize(a.sizeBytes || 0)})">` +
        `<span class="att-kind${kindCls}">${esc(badge)}</span>` +
        `<span class="att-name">${esc(a.name)}</span>` +
      `</span>`
    );
  }).join('');
}

function renderPendingAttachments() {
  const tray = $('attachTray');
  if (state.pendingAttachments.length === 0) {
    tray.innerHTML = '';
    tray.classList.add('hidden');
    updateSendEnabled();
    return;
  }
  tray.classList.remove('hidden');
  tray.innerHTML = state.pendingAttachments.map((a) => {
    const thumb = a.kind === 'image' && a.previewUrl
      ? `<img class="attach-thumb" src="${a.previewUrl}" alt="${esc(a.name)}" />`
      : `<span class="attach-ext-badge${a.kind === 'pdf' ? ' pdf' : ''}">${esc(fileExtLabel(a.name, a.kind))}</span>`;
    return (
      `<div class="attach-chip" title="${esc(a.name)}">` +
        thumb +
        `<div class="attach-meta">` +
          `<span class="attach-name">${esc(a.name)}</span>` +
          `<span class="attach-size">${formatFileSize(a.sizeBytes)}</span>` +
        `</div>` +
        `<button type="button" class="attach-rm" data-rm-att="${esc(a.id)}" aria-label="Remove attachment">&times;</button>` +
      `</div>`
    );
  }).join('');
  updateSendEnabled();
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const DISALLOWED_BIN_RE = /\.(exe|dll|so|dylib|bin|zip|tar|gz|7z|rar|mp3|wav|ogg|flac|mp4|mov|avi|mkv|webm|docx?|xlsx?|pptx?|sqlite|db|wasm)$/i;

function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function addFilesToPending(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  for (const file of files) {
    if (state.pendingAttachments.length >= 8) {
      showToast('Maximum 8 attachments per message.');
      break;
    }
    const name = file.name || `pasted-image-${Date.now()}.png`;
    const isImage = file.type.startsWith('image/') || IMAGE_EXT_RE.test(name);
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(name);
    const isNotebook = /\.ipynb$/i.test(name);

    if (!isImage && !isPdf && DISALLOWED_BIN_RE.test(name)) {
      showToast(`Unsupported binary file: ${name}. Attach images, PDFs, or text/code/CSV/MD files.`);
      continue;
    }

    const maxBytes = isNotebook ? 20 * 1024 * 1024 : isPdf ? 12 * 1024 * 1024 : isImage ? 8 * 1024 * 1024 : 2 * 1024 * 1024;
    if (file.size > maxBytes) {
      showToast(`"${name}" is too large (max ${formatFileSize(maxBytes)}).`);
      continue;
    }

    try {
      const dataUrl = await readFileAsDataURL(file);
      state.pendingAttachments.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name,
        kind: isImage ? 'image' : isPdf ? 'pdf' : 'text',
        mediaType: file.type || (isPdf ? 'application/pdf' : isImage ? 'image/png' : 'text/plain'),
        sizeBytes: file.size,
        base64: dataUrl,
        previewUrl: isImage ? dataUrl : null,
      });
    } catch (err) {
      showToast(err.message || `Could not attach ${name}`);
    }
  }
  renderPendingAttachments();
}

// ---------- Rendering ----------

function renderSnapshot(snap) {
  state.snapshot = snap;
  $('versionLabel').textContent = `v${snap.version}`;
  $('cwdLabel').textContent = snap.cwd;
  $('welcomeCwdChip').title = snap.cwd;

  // Model selector pill
  const pill = $('modelPillBtn');
  if (snap.model.providerId && snap.model.modelId) {
    pill.classList.remove('unconfigured');
    $('activeModelLabel').textContent = `${snap.model.providerId}/${snap.model.modelId}`;
    $('settingsMetaPill').textContent = snap.model.providerId;
  } else {
    pill.classList.add('unconfigured');
    $('activeModelLabel').textContent = 'Configure Provider';
    $('settingsMetaPill').textContent = 'setup';
  }

  // Vertex GCP chip
  const vPill = $('vertexPill');
  if (snap.model.vertexProject) {
    vPill.textContent = `${snap.model.vertexProject} · ${snap.model.vertexLocation || 'global'}`;
    vPill.classList.remove('hidden');
  } else {
    vPill.classList.add('hidden');
  }

  // Effort segmented control
  const curEffort = snap.effort || 'medium';
  $('effortWrap').classList.toggle('hidden', !snap.model.supportsEffort);
  document.querySelectorAll('.seg-btn[data-effort]').forEach((b) => {
    b.classList.toggle('active', b.dataset.effort === curEffort);
  });

  // Tokens, Cost & Plan Mode
  const tok = snap.session?.usage?.totalTokens || 0;
  const costText = snap.formattedCost ? ` · ${snap.formattedCost}` : '';
  $('tokensLabel').textContent = `${tok.toLocaleString()} tok${costText}`;
  const planBtn = $('planModeBtn');
  if (planBtn) {
    planBtn.classList.toggle('active-plan', Boolean(snap.planMode));
    planBtn.setAttribute('aria-pressed', String(Boolean(snap.planMode)));
    planBtn.title = snap.planMode
      ? 'Plan Mode ON (read-only) — click to disable and allow edits'
      : 'Toggle read-only Plan Mode (review implementation plan before editing)';
  }
  $('undoBtn').disabled = snap.undoCount === 0 || snap.isRunning;
  $('undoBadge').textContent = String(snap.undoCount);
  $('undoBadge').classList.toggle('hidden', snap.undoCount === 0);
  $('topbarMoreDot')?.classList.toggle('hidden', snap.undoCount === 0);

  // Settings tab badges & General tab status
  const mcpConnected = (snap.mcpStatuses || []).filter((s) => s.state === 'connected').length;
  $('tabMcpCount').textContent = `${mcpConnected}/${(snap.mcpStatuses || []).length}`;
  $('tabSkillsCount').textContent = String((snap.skills || []).length);
  const memCount = (snap.memories || []).length;
  if ($('tabMemoryCount')) {
    $('tabMemoryCount').textContent = String(memCount);
  }
  if ($('menuMemoryBadge')) {
    $('menuMemoryBadge').textContent = String(memCount);
    $('menuMemoryBadge').classList.toggle('hidden', memCount === 0);
  }
  if (state.activeSettingsTab === 'memory') {
    renderMemoryList(snap.memories || []);
  }
  const allowed = snap.sessionAllowedTools || [];
  $('sessionPermsLabel').textContent = allowed.length ? allowed.join(', ') : 'Nothing approved yet';
  renderSafety(snap);

  // Update banner
  const upd = snap.updateStatus;
  if (upd && upd.status === 'update-available') {
    $('updateBannerText').textContent = `v${upd.latestVersion} available`;
    $('updateBanner').classList.remove('hidden');
    $('generalUpdateLabel').textContent = `Update available: v${upd.currentVersion} → v${upd.latestVersion} — run "astra update"`;
  } else {
    $('updateBanner').classList.add('hidden');
  }

  // Sessions list
  const sessions = snap.sessions || [];
  $('sessionsCount').textContent = String(sessions.length);
  const sList = $('sessionsList');
  if (sessions.length === 0) {
    sList.innerHTML = '<div class="sessions-empty">Conversations in this workspace appear here — shared with Astra CLI.</div>';
  } else {
    sList.innerHTML = sessions.map((s) => {
      const active = s.id === snap.session.id ? ' active' : '';
      const compactPill = s.hasSummary ? '<span class="session-compact-pill">compacted</span>' : '';
      const turnLabel = s.turnCount === 0 && s.hasSummary
        ? 'compacted'
        : `${s.turnCount} turn${s.turnCount === 1 ? '' : 's'}`;
      return (
        `<div class="session-item${active}" data-sid="${esc(s.id)}">` +
          `<div class="session-info">` +
            `<div class="session-title">${esc(s.title)}</div>` +
            `<div class="session-meta">${turnLabel} · ${formatRelTime(s.updatedAt)}${s.turnCount > 0 ? compactPill : ''}</div>` +
          `</div>` +
          `<button type="button" class="session-del" data-del-sid="${esc(s.id)}" title="Delete session" aria-label="Delete session">` +
            `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>` +
          `</button>` +
        `</div>`
      );
    }).join('');
  }

  // Persistent Compacted Working Memory card
  const summaryText = snap.session?.compactedSummary || '';
  const memCard = $('compactMemoryCard');
  if (summaryText.trim() !== '') {
    $('compactMemoryBody').innerHTML = renderMarkdown(summaryText);
    memCard.classList.remove('hidden');
  } else {
    $('compactMemoryBody').innerHTML = '';
    $('compactMemoryMeta').textContent = 'Carried forward into future turns';
    memCard.classList.add('hidden');
  }

  // Checkpoint map by turnId for per-turn "Restore before this turn"
  const ckptByTurn = new Map();
  for (const ck of snap.checkpoints || []) {
    if (ck.turnId) ckptByTurn.set(ck.turnId, ck);
  }

  // Turns
  const turns = snap.session?.turns || [];
  const hasRealTurns = turns.some((t) => !t.isSystemNotice);
  $('welcomeView').classList.toggle('hidden', turns.length > 0 || summaryText.trim() !== '' || Boolean(snap.isRunning));
  $('turnsList').innerHTML = turns.map((t, idx) => {
    const metaParts = [];
    if (t.usage?.totalTokens) metaParts.push(`${t.usage.totalTokens.toLocaleString()} tok`);
    if (t.durationMs) metaParts.push(`${(t.durationMs / 1000).toFixed(1)}s`);
    const ck = ckptByTurn.get(t.id);
    const restoreBtn = ck
      ? `<button type="button" class="foot-btn restore" data-restore-ckpt="${esc(ck.id)}" data-file-count="${ck.fileCount}" title="Revert file changes from this turn and any later turns">` +
          `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>` +
          `Restore before this turn (${ck.fileCount} file${ck.fileCount === 1 ? '' : 's'})` +
        `</button>`
      : '';

    const attHtml = t.attachments && t.attachments.length > 0
      ? `<div class="msg-attachments">${renderAttachmentsPillsHTML(t.attachments)}</div>`
      : '';

    const dismissBtn = t.isSystemNotice
      ? `<button type="button" class="icon-mini" data-dismiss-notice="${esc(t.id)}" title="Remove" aria-label="Remove this message">${CLOSE_ICON}</button>`
      : '';
    // Command replies are not part of the conversation, so they do not look like a message.
    if (t.noticeStyle === 'line' || t.noticeStyle === 'card') {
      return (
        `<div class="command-reply ${t.noticeStyle}">` +
          `<code class="command-name">${esc(t.userPrompt)}</code>` +
          `<div class="markdown">${renderMarkdown(t.agentResponse)}</div>` +
          dismissBtn +
        `</div>`
      );
    }

    const workBoxHtml = renderCompletedWorkBoxHTML(t.segments, t.durationMs);

    return (
      `<div class="turn">` +
        `<div class="msg-user-wrap"><div class="msg-user-col">${attHtml}<div class="msg-user">${esc(t.userPrompt)}</div>` +
          `<button type="button" class="icon-mini" data-copy-prompt="${idx}" title="Copy prompt" aria-label="Copy prompt">${COPY_ICON}</button></div></div>` +
        `<div class="msg-assistant${t.isSystemNotice ? ' notice' : ''}">` +
          `<div class="asst-avatar" aria-hidden="true"><svg viewBox="0 0 64 64"><use href="#astra-emblem" /></svg></div>` +
          `<div class="asst-body">` +
            workBoxHtml +
            `<div class="markdown">${renderMarkdown(t.agentResponse)}</div>` +
            `<div class="turn-foot">` +
              (t.isSystemNotice ? '' : `<button type="button" class="foot-btn" data-copy-turn="${idx}">${COPY_ICON}Copy</button>`) +
              restoreBtn +
              (metaParts.length ? `<span>${metaParts.join(' · ')}</span>` : '') +
            `</div>` +
          `</div>` +
          dismissBtn +
        `</div>` +
      `</div>`
    );
  }).join('');

  setRunningUI(Boolean(snap.isRunning));
  if (!snap.isRunning) {
    $('compactBtn').disabled = !hasRealTurns;
  }

  if (snap.pendingPermission) {
    showPermissionBanner(snap.pendingPermission);
  } else {
    $('permBanner').classList.add('hidden');
  }

  scrollToBottom();
}

function setRunningUI(running, isCompacting = false) {
  $('sendBtn').classList.toggle('hidden', running);
  $('stopBtn').classList.toggle('hidden', !running);
  $('promptInput').disabled = running;
  $('compactBtn').disabled = running;
  $('compactBtnLabel').textContent = isCompacting ? 'Compacting…' : 'Compact context';
  $('newSessionBtn').disabled = running;
  $('composerHint').textContent = running
    ? (isCompacting ? 'Compacting conversation… Press Esc to cancel' : 'Press Esc to stop generation')
    : 'Enter to send · Shift+Enter newline';
  updateSendEnabled();

  if (running) {
    if (!state.runStartedAt) state.runStartedAt = Date.now();
    clearInterval(state.timerInterval);
    state.timerInterval = setInterval(() => {
      const secs = Math.floor((Date.now() - state.runStartedAt) / 1000);
      $('activityTimer').textContent = `${secs}s`;
      $('compactLiveTimer').textContent = `${secs}s`;
    }, 500);
  } else {
    state.runStartedAt = 0;
    clearInterval(state.timerInterval);
    state.timerInterval = null;
    $('liveTurn').classList.add('hidden');
    $('compactLiveBanner').classList.add('hidden');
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
  $('permReason').textContent = perm.reason || '';
  $('permAllowSessionBtn').textContent = perm.sessionScope
    ? `Allow for this session: ${perm.sessionScope}`
    : 'Allow for this session';
  card.dataset.permId = perm.id;
  $('permBanner').classList.remove('hidden');
}

// ---------- SSE Connection ----------

function connectEvents() {
  const es = new EventSource('/api/events', { withCredentials: true });

  es.addEventListener('state', (e) => renderSnapshot(JSON.parse(e.data)));

  es.addEventListener('run-start', (e) => {
    const data = JSON.parse(e.data);
    state.liveText = '';
    state.liveSegments = [];
    state.runStartedAt = Date.now();
    $('welcomeView').classList.add('hidden');
    const liveAtt = $('liveUserAttachments');
    if (data.attachments && data.attachments.length > 0) {
      liveAtt.innerHTML = renderAttachmentsPillsHTML(data.attachments);
      liveAtt.classList.remove('hidden');
    } else {
      liveAtt.innerHTML = '';
      liveAtt.classList.add('hidden');
    }
    if (data.missingFiles && data.missingFiles.length > 0) {
      showToast(`Could not attach: ${data.missingFiles.join(', ')}`);
    }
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
    const liveEl = $('liveSegments');
    const wasNearBottom =
      liveEl.scrollHeight - liveEl.scrollTop - liveEl.clientHeight < 48;
    liveEl.innerHTML = renderSegmentsHTML(state.liveSegments);
    if (wasNearBottom) {
      liveEl.scrollTop = liveEl.scrollHeight;
    }
    scrollToBottom();
  });

  es.addEventListener('compact-start', (e) => {
    const data = JSON.parse(e.data);
    state.runStartedAt = Date.now();
    $('welcomeView').classList.add('hidden');
    const n = data.turnCount || 0;
    $('compactLiveTitle').textContent = n > 0
      ? `Compacting ${n} turn${n === 1 ? '' : 's'} into working memory…`
      : 'Compacting conversation into working memory…';
    $('compactLiveTimer').textContent = '0s';
    $('compactLiveBanner').classList.remove('hidden');
    setRunningUI(true, true);
    scrollToBottom();
  });

  es.addEventListener('compact-complete', (e) => {
    const data = JSON.parse(e.data);
    $('compactLiveBanner').classList.add('hidden');
    const keptNote = data.keptCount > 0 ? ` · kept last ${data.keptCount} verbatim` : '';
    $('compactMemoryMeta').textContent =
      `Compacted ${data.compactedCount} turn${data.compactedCount === 1 ? '' : 's'} · ~${(data.tokensBefore || 0).toLocaleString()} → ~${(data.tokensAfter || 0).toLocaleString()} tok (${data.savedPercent || 0}% saved)${keptNote}`;
    $('compactMemoryCard').open = true;
    scrollToBottom();
  });

  es.addEventListener('activity', (e) => {
    const label = describeActivity(JSON.parse(e.data));
    if (label) {
      $('activityText').textContent = label;
      if (!$('compactLiveBanner').classList.contains('hidden')) {
        $('compactLiveTitle').textContent = label;
      }
    }
  });

  es.addEventListener('permission-request', (e) => showPermissionBanner(JSON.parse(e.data)));
  es.addEventListener('permission-resolved', () => $('permBanner').classList.add('hidden'));

  es.addEventListener('turn-complete', (e) => {
    const data = JSON.parse(e.data);
    if (state.snapshot) {
      state.snapshot.session.turns.push(data.turn);
      state.snapshot.session.usage = data.usage;
      if (data.estimatedCostUsd !== undefined) state.snapshot.estimatedCostUsd = data.estimatedCostUsd;
      if (data.formattedCost !== undefined) state.snapshot.formattedCost = data.formattedCost;
      if (Array.isArray(data.memories)) state.snapshot.memories = data.memories;
      state.snapshot.undoCount = data.undoCount;
      if (data.safety) state.snapshot.safety = data.safety;
      if (data.checkpoints) state.snapshot.checkpoints = data.checkpoints;
      state.snapshot.sessions = data.sessions;
      if (data.workspaceFiles) state.snapshot.workspaceFiles = data.workspaceFiles;
      state.snapshot.session.compactedSummary = data.compactedSummary;
      state.snapshot.isRunning = false;
      renderSnapshot(state.snapshot);
      if (data.turn && !data.turn.isSystemNotice && (voiceState.handsFree || voiceState.pendingVoiceReply)) {
        voiceState.pendingVoiceReply = false;
        void speakVoiceReply(data.turn.agentResponse || '');
      }
    }
  });

  es.addEventListener('run-error', (e) => {
    const data = JSON.parse(e.data);
    showToast(String(data.message || 'Agent error'));
    setRunningUI(false);
  });

  es.onerror = () => {
    if (state.snapshot?.isRunning || !$('liveTurn').classList.contains('hidden')) {
      setRunningUI(false);
      $('liveTurn').classList.add('hidden');
      showToast('Lost connection to local Astra server. Restart "astra ui" if it exited.');
    }
  };
}

// ---------- Safety: trust, sandbox, rules, keys, background commands ----------

let dismissedTrustHash = null;

function renderSafety(snap) {
  const { trust, safety } = snap;
  if (!trust || !safety) return;
  $('trustBanner').classList.toggle('hidden', !trust.needsReview || trust.hash === dismissedTrustHash);
  $('trustDetails').textContent = trust.details.map((d) => `• ${d}`).join('\n');
  $('trustLabel').textContent = trust.files.length === 0
    ? 'This folder has no MCP servers, hooks or rules of its own'
    : `${trust.trusted ? 'Trusted' : 'Not trusted, so these are off'}: ${trust.files.join(', ')}`;
  $('trustToggleBtn').textContent = trust.trusted ? 'Stop trusting' : 'Review';
  $('trustToggleBtn').classList.toggle('hidden', trust.files.length === 0);

  const support = safety.sandboxSupport;
  $('sandboxSelect').disabled = !support.available;
  $('sandboxSelect').value = safety.sandbox === 'workspace-write' ? 'on' : safety.sandbox;
  $('sandboxLabel').textContent = support.available
    ? 'Confined commands run without asking: no network, no access to your keys'
    : `Not available here. ${support.reason}`;
  $('lspToggle').checked = safety.lsp;

  const isSecure = safety.keyStorage === 'keychain';
  $('keyStorageLabel').textContent = isSecure
    ? 'Encrypted by your operating system'
    : '~/.astra/astra-cred.json, readable only by your account';
  $('keyStorageBtn').textContent = isSecure ? 'Move back to file' : 'Encrypt';

  $('rulesList').innerHTML = safety.permissionRules.length === 0
    ? '<div class="sessions-empty">No rules yet. The last matching rule wins; destructive commands always ask.</div>'
    : safety.permissionRules.map((rule, i) => (
        `<div class="list-row"><div class="list-row-info"><div class="list-row-title">${esc(rule.effect)} ${esc(rule.tool)}</div>` +
        `<div class="list-row-sub wrap">${esc(rule.pattern)}</div></div>` +
        `<button type="button" class="btn small" data-rule="${i + 1}">Remove</button></div>`
      )).join('');
  $('processList').innerHTML = safety.processes.length === 0
    ? '<div class="sessions-empty">None running</div>'
    : safety.processes.map((p) => (
        `<div class="list-row"><div class="list-row-info"><div class="list-row-title">${esc(p.id)} · ${esc(p.status)}</div>` +
        `<div class="list-row-sub wrap">${esc(p.command)}</div></div>` +
        (p.isRunning ? `<button type="button" class="btn small danger" data-stop="${esc(p.id)}">Stop</button>` : '') +
        `</div>`
      )).join('');
}

/** Runs a shared command from the Safety tab and shows its answer there. */
async function safetyCommand(name, args) {
  try {
    showSafetyMessage((await post('/api/command', { name, args, silent: true })).message);
  } catch (err) {
    showSafetyMessage(err.message);
  }
}

function showSafetyMessage(text) {
  $('safetyMessage').textContent = text.replace(/\*\*|`/g, '');
  $('safetyMessage').classList.toggle('hidden', !text);
  $('safetyMessage').scrollIntoView({ block: 'nearest' });
}

// ---------- Model picker ----------

const picker = { models: [], matches: [], sel: 0 };

async function openModelPicker(query = '') {
  $('modelSearch').value = query;
  $('modelList').innerHTML = '<div class="model-empty">Loading models…</div>';
  openModal('modelModal');
  $('modelSearch').focus();
  try {
    picker.models = (await api('/api/models')).models;
    renderModelList();
  } catch (err) {
    $('modelList').innerHTML = `<div class="model-empty">${esc(err.message)}</div>`;
  }
}

function renderModelList() {
  const query = $('modelSearch').value.trim();
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  picker.matches = picker.models.filter((m) => {
    const text = `${m.ref} ${m.providerName} ${m.detail}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  picker.sel = 0;
  if (picker.matches.length === 0) {
    $('modelList').innerHTML = `<div class="model-empty">${query
      ? `No match. Press Enter to use “${esc(query)}” as an exact model ID.`
      : 'No provider is connected yet.'}</div>`;
    return;
  }
  let group = '';
  $('modelList').innerHTML = picker.matches.map((m, i) => {
    const name = m.recent ? 'Recent' : m.providerName;
    const heading = name === group ? '' : `<div class="model-group">${esc(name)}</div>`;
    group = name;
    return `${heading}<button type="button" class="model-row${m.active ? ' active' : ''}${i === 0 ? ' sel' : ''}" role="option" aria-selected="${m.active}" data-idx="${i}">` +
      `<b>${esc(m.recent ? m.ref : m.modelId)}</b><span>${esc(m.detail)}${m.active ? ' · active' : ''}</span></button>`;
  }).join('');
}

function movePickerSelection(delta) {
  if (picker.matches.length === 0) return;
  picker.sel = (picker.sel + delta + picker.matches.length) % picker.matches.length;
  document.querySelectorAll('.model-row').forEach((row, i) => {
    row.classList.toggle('sel', i === picker.sel);
    if (i === picker.sel) row.scrollIntoView({ block: 'nearest' });
  });
}

async function chooseModel(ref) {
  if (!ref) return;
  try {
    showToast((await post('/api/model', { model: ref })).message);
    closeModals();
  } catch (err) {
    showToast(err.message);
  }
}

// ---------- Custom URLs ----------

let editingEndpoint = '';

function renderEndpoints() {
  const list = Object.values(state.configData?.providers || {}).filter((p) => p.custom);
  $('endpointsList').innerHTML = list.length === 0
    ? '<div class="sessions-empty">Connect any OpenAI- or Anthropic-compatible server by its base URL: a company gateway, LM Studio, vLLM, or a provider Astra does not list.</div>'
    : list.map((p) => (
        `<div class="list-row"><div class="list-row-info"><div class="list-row-title">${esc(p.name)}</div>` +
        `<div class="list-row-sub">${esc(p.custom.baseUrl)}</div></div><div class="list-row-actions">` +
        `<button type="button" class="btn small" data-ep-edit="${esc(p.id)}">Edit</button>` +
        `<button type="button" class="btn small danger" data-ep-del="${esc(p.id)}">Remove</button></div></div>`
      )).join('');
}

function fillEndpointForm(id = '') {
  const p = state.configData?.providers[id]?.custom;
  editingEndpoint = p ? id : '';
  $('endpointFormHeading').textContent = p ? `Edit ${p.name}` : 'Add an endpoint';
  $('epCancelEditBtn').classList.toggle('hidden', !p);
  $('epName').value = p?.name || '';
  $('epBaseUrl').value = p?.baseUrl || '';
  $('epApi').value = p?.api || 'openai';
  $('epNeedsKey').checked = p?.requiresApiKey ?? true;
  $('epApiKey').value = '';
  $('epApiKey').placeholder = p ? 'Leave blank to keep the saved key' : 'Sent only to the base URL above';
  $('epEnvVar').value = p?.envVar || '';
  $('epModels').value = p?.models || '';
  $('epKeyFields').classList.toggle('hidden', !$('epNeedsKey').checked);
  setEndpointStatus('');
}

const readEndpointForm = () => ({
  id: editingEndpoint,
  name: $('epName').value,
  baseUrl: $('epBaseUrl').value,
  api: $('epApi').value,
  requiresApiKey: $('epNeedsKey').checked,
  apiKey: $('epApiKey').value,
  envVar: $('epEnvVar').value,
  models: $('epModels').value,
});

function setEndpointStatus(text, kind = '') {
  $('epStatus').textContent = text;
  $('epStatus').className = `status-note ${kind}${text ? '' : ' hidden'}`;
}

async function testEndpoint() {
  setEndpointStatus('Testing the connection…');
  try {
    const res = await post('/api/providers/test', readEndpointForm());
    if (res.ok) {
      const names = res.models.slice(0, 5).join(', ');
      setEndpointStatus(`Connected. ${res.models.length} model${res.models.length === 1 ? '' : 's'} found${names ? `: ${names}${res.models.length > 5 ? ', …' : ''}` : ''}`, 'ok');
    } else {
      setEndpointStatus(res.error || 'The test failed.', 'warn');
    }
  } catch (err) {
    setEndpointStatus(err.message, 'warn');
  }
}

// ---------- Modals & Settings Tabs ----------

function closePlusMenu() {
  $('plusMenu').classList.add('hidden');
  $('plusBtn').classList.remove('open');
  $('plusBtn').setAttribute('aria-expanded', 'false');
}

function openModal(modalId) {
  closePlusMenu();
  $('modalBackdrop').classList.remove('hidden');
  document.querySelectorAll('.modal').forEach((m) => m.classList.add('hidden'));
  $(modalId).classList.remove('hidden');
}

function closeModals() {
  $('modalBackdrop').classList.add('hidden');
  document.querySelectorAll('.modal').forEach((m) => m.classList.add('hidden'));
}

function switchSettingsTab(tab) {
  state.activeSettingsTab = tab;
  document.querySelectorAll('.tab-btn[data-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('hidden', p.id !== `tab-${tab}`);
  });
  showSafetyMessage('');
  if (tab === 'mcp') renderMcpList(state.snapshot?.mcpStatuses || []);
  if (tab === 'skills') renderSkillsList(state.snapshot?.skills || []);
  if (tab === 'memory') renderMemoryList(state.snapshot?.memories || []);
}

async function openSettingsModal(tab = 'models') {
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
    renderEndpoints();
    fillEndpointForm();
    $('cfgError').classList.add('hidden');
    $('mcpError').classList.add('hidden');
    $('skillError').classList.add('hidden');
    renderMcpList(state.snapshot?.mcpStatuses || []);
    renderSkillsList(state.snapshot?.skills || []);
    renderMemoryList(state.snapshot?.memories || []);
    void loadVoiceSettingsIntoModal();
    switchSettingsTab(tab);
    openModal('settingsModal');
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

  $('cfgApiKeyWrap').classList.toggle('hidden', !prov.requiresApiKey);
  $('cfgApiKey').value = '';
  if (prov.requiresApiKey) {
    const note = $('cfgKeyStatus');
    note.classList.remove('ok', 'warn');
    if (prov.envPresent) {
      note.textContent = `✓ Environment variable ${prov.envVar} is set (used automatically).`;
      note.classList.add('ok');
    } else if (prov.hasStoredKey) {
      note.textContent = prov.keyStorage === 'keychain'
        ? '✓ API key saved in secure storage.'
        : '✓ API key saved in ~/.astra/astra-cred.json.';
      note.classList.add('ok');
    } else {
      note.textContent = `⚠ No key found yet. Enter a key below${prov.envVar ? ` or set ${prov.envVar}` : ''}.`;
      note.classList.add('warn');
    }
  }

  $('cfgBaseUrlWrap').classList.toggle('hidden', isVertex || prov.isCustom);
  $('cfgBaseUrl').value = prov.baseUrl || '';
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
      ...presets.map((l) => `<option value="${esc(l)}">${esc(l === 'global' ? 'global (recommended)' : l)}</option>`),
      `<option value="${CUSTOM_LOC}">+ Custom region…</option>`,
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

function resetMcpForm() {
  state.mcpEditingName = null;
  $('mcpForm').reset();
  $('mcpFormHeading').innerHTML = 'Add Global Connector <code>~/.astra/mcp.json</code>';
  $('mcpSubmitBtn').textContent = 'Save & Connect';
  $('mcpCancelEditBtn').classList.add('hidden');
  $('mcpAuthHint').classList.add('hidden');
  $('mcpClearAuthWrap').classList.add('hidden');
  $('mcpClearAuth').checked = false;
  $('mcpAuthHeader').placeholder = 'Bearer ${MY_MCP_TOKEN}';
  $('mcpHttpFields').classList.remove('hidden');
  $('mcpStdioFields').classList.add('hidden');
  $('mcpError').classList.add('hidden');
  renderMcpList(state.snapshot?.mcpStatuses || []);
}

function startEditMcpServer(server) {
  if (!server || server.scope !== 'global') return;
  const cfg = server.config || {};
  state.mcpEditingName = server.name;
  $('mcpFormHeading').innerHTML = `Edit Connector <code>${esc(server.name)}</code>`;
  $('mcpSubmitBtn').textContent = 'Save Changes & Reconnect';
  $('mcpCancelEditBtn').classList.remove('hidden');
  $('mcpError').classList.add('hidden');

  $('mcpName').value = server.name;
  const tr = cfg.transport || server.transport || 'http';
  $('mcpTransport').value = tr;
  const isStdio = tr === 'stdio';
  $('mcpHttpFields').classList.toggle('hidden', isStdio);
  $('mcpStdioFields').classList.toggle('hidden', !isStdio);

  if (isStdio) {
    $('mcpCommand').value = cfg.command || '';
    $('mcpArgs').value = Array.isArray(cfg.args) ? cfg.args.join(' ') : '';
    $('mcpCwd').value = cfg.cwd || '';
    $('mcpUrl').value = '';
    $('mcpAuthHeader').value = '';
    $('mcpAuthHint').classList.add('hidden');
    $('mcpClearAuthWrap').classList.add('hidden');
  } else {
    $('mcpUrl').value = cfg.url || '';
    $('mcpAuthHeader').value = cfg.authHeaderTemplate || '';
    $('mcpAuthHeader').placeholder = cfg.hasAuthHeader
      ? 'Stored (leave blank to keep existing header)'
      : 'Bearer ${MY_MCP_TOKEN}';
    $('mcpAuthHint').classList.toggle('hidden', !cfg.hasAuthHeader);
    $('mcpClearAuthWrap').classList.toggle('hidden', !cfg.hasAuthHeader);
    $('mcpClearAuth').checked = false;
    $('mcpCommand').value = '';
    $('mcpArgs').value = '';
    $('mcpCwd').value = '';
  }

  renderMcpList(state.snapshot?.mcpStatuses || []);
  $('mcpForm').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  $('mcpName').focus();
}

function renderMcpList(servers) {
  const list = $('mcpList');
  if (!servers || servers.length === 0) {
    list.innerHTML = '<div style="font-size:13px;color:var(--dim)">No MCP connectors configured yet. Add a local stdio or HTTP/HTTPS server below.</div>';
    return;
  }
  list.innerHTML = servers.map((s) => {
    const sub = s.state === 'error'
      ? `error: ${s.error || 'failed'}`
      : `${s.transport} · ${s.target} · ${s.toolCount} tool${s.toolCount === 1 ? '' : 's'}`;
    const isEditing = state.mcpEditingName === s.name;
    const logsOpen = state.mcpExpandedLogs.has(s.name);
    const logLines = Array.isArray(s.logs) ? s.logs : [];
    const logsText = logLines.length > 0
      ? logLines.join('\n')
      : 'No diagnostic log entries recorded yet. Click "Reload All" to capture connection logs.';
    const toolsHtml = Array.isArray(s.toolNames) && s.toolNames.length > 0
      ? `<div class="mcp-tools-bar"><span>Tools:</span>${s.toolNames.map((t) => `<span class="mcp-tool-pill">${esc(t)}</span>`).join('')}</div>`
      : '';

    return (
      `<div class="mcp-card${isEditing ? ' editing' : ''}">` +
        `<div class="list-row">` +
          `<div class="list-row-info">` +
            `<div class="list-row-title"><span class="state-dot ${esc(s.state)}"></span>${esc(s.name)} <span class="side-badge">${esc(s.scope)}</span></div>` +
            `<div class="list-row-sub" title="${esc(sub)}">${esc(sub)}</div>` +
          `</div>` +
          `<div class="list-row-actions">` +
            `<button type="button" class="btn small${s.state === 'error' && !logsOpen ? ' warn-outline' : ''}" data-mcp-logs="${esc(s.name)}">${logsOpen ? 'Hide Logs' : 'Logs'}</button>` +
            (s.scope === 'global'
              ? `<button type="button" class="btn small" data-mcp-edit="${esc(s.name)}">Edit</button>` +
                `<button type="button" class="btn small" data-mcp-toggle="${esc(s.name)}" data-enabled="${!s.enabled}">${s.enabled ? 'Disable' : 'Enable'}</button>` +
                `<button type="button" class="btn small danger" data-mcp-del="${esc(s.name)}">Remove</button>`
              : '<span class="side-badge">project</span>') +
          `</div>` +
        `</div>` +
        (logsOpen
          ? `<div class="mcp-logs-panel">` +
              `<div class="mcp-logs-head">` +
                `<span>Diagnostic logs (${logLines.length} lines · secrets auto-redacted)</span>` +
                `<button type="button" class="btn small" data-mcp-copy-logs="${esc(s.name)}">Copy</button>` +
              `</div>` +
              toolsHtml +
              `<pre class="mcp-logs-pre">${esc(logsText)}</pre>` +
            `</div>`
          : '') +
      `</div>`
    );
  }).join('');
}

function renderSkillsList(skills) {
  const list = $('skillsList');
  if (!skills || skills.length === 0) {
    list.innerHTML = '<div style="font-size:13px;color:var(--dim)">No skills discovered yet. Create one below to scaffold a SKILL.md workflow.</div>';
    return;
  }
  list.innerHTML = skills.map((s) => (
    `<div class="list-row">` +
      `<div class="list-row-info">` +
        `<div class="list-row-title">/${esc(s.name)} <span class="side-badge">${esc(s.scope)}</span></div>` +
        `<div class="list-row-sub">${esc(s.description)}</div>` +
      `</div>` +
      `<div class="list-row-actions">` +
        `<button type="button" class="btn small primary" data-use-skill="${esc(s.name)}">Use</button>` +
      `</div>` +
    `</div>`
  )).join('');
}

function renderMemoryList(memories) {
  const list = $('memoryList');
  if (!list) return;
  if (!memories || memories.length === 0) {
    list.innerHTML = '<div style="font-size:13px;color:var(--dim)">No project memories saved yet. Add facts or preferences below, or ask Astra to remember something across sessions.</div>';
    return;
  }
  list.innerHTML = memories.map((m) => (
    `<div class="list-row">` +
      `<div class="list-row-info">` +
        `<div class="list-row-title"><code>${esc(m.key)}</code></div>` +
        `<div class="list-row-sub">${esc(m.content)}</div>` +
      `</div>` +
      `<div class="list-row-actions">` +
        `<button type="button" class="btn small danger" data-del-memory="${esc(m.key)}">Delete</button>` +
      `</div>` +
    `</div>`
  )).join('');
}

async function openDiffModal() {
  $('diffStatus').classList.add('hidden');
  $('diffOutput').innerHTML = '<div class="diff-empty">Loading git diff…</div>';
  openModal('diffModal');
  try {
    const res = await api('/api/diff');
    const d = res.detailed;
    if (d && d.error) {
      $('diffOutput').innerHTML = `<div class="diff-empty">${esc(d.error)}</div>`;
      return;
    }
    if (d && d.clean) {
      $('diffOutput').innerHTML = '<div class="diff-empty">Working tree is clean — no uncommitted changes.</div>';
      return;
    }
    if (d && d.status) {
      $('diffStatus').textContent = d.status;
      $('diffStatus').classList.remove('hidden');
    }
    if (d && d.patch) {
      $('diffOutput').innerHTML = renderColoredDiff(d.patch);
    } else {
      $('diffOutput').innerHTML = `<div class="diff-empty">${esc(res.diff || 'Untracked files only — see status above.')}</div>`;
    }
  } catch (err) {
    $('diffOutput').innerHTML = `<div class="diff-empty">Error: ${esc(err.message)}</div>`;
  }
}

// ---------- Autocomplete ----------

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

  // Once a command is typed ("/keys", "/keys s"), offer its options, as the terminal does.
  const typed = /^(\/\S+)(?: (\S*))?$/.exec(before.toLowerCase());
  const chosen = typed && (state.snapshot?.commands || []).find((c) => c.command === typed[1] && c.options);
  if (chosen) {
    const option = typed[2] || '';
    const items = chosen.options
      .filter((o) => o.value.startsWith(option))
      .map((o) => ({
        insert: `${chosen.command} ${o.value}${o.takes ? ' ' : ''}`,
        label: `${chosen.command} ${o.value}${o.takes ? ` ${o.takes}` : ''}`,
        desc: o.description,
      }));
    // First, so that Enter never picks an option the user did not choose.
    if (option === '') items.unshift({ insert: chosen.command, label: chosen.command, desc: chosen.withoutOption });
    if (items.length > 0) {
      state.popupMode = 'slash';
      state.popupItems = items;
      state.popupSel = 0;
      renderPopup();
      return;
    }
  }

  if (/^\/[^\s]*$/.test(before)) {
    const q = before.slice(1).toLowerCase();
    const skillItems = (state.snapshot?.skills || []).map((s) => ({
      insert: `/${s.name} `,
      label: `/${s.name}`,
      desc: `[skill] ${s.description}`,
    }));
    const customCmdItems = (state.snapshot?.customCommands || []).map((c) => ({
      insert: `/${c.name} `,
      label: `/${c.name}`,
      desc: `[cmd · ${c.scope}] ${c.description}`,
    }));
    const cmdItems = (state.snapshot?.commands || []).map((c) => ({
      insert: c.options ? `${c.command} ` : c.command,
      label: c.command,
      desc: c.description,
      hasOptions: Boolean(c.options),
    }));
    const startsWithQuery = (x) => x.label.slice(1).toLowerCase().startsWith(q);
    const matches = [...cmdItems, ...customCmdItems, ...skillItems]
      .filter((x) => x.label.slice(1).toLowerCase().includes(q) || x.desc.toLowerCase().includes(q))
      .sort((a, b) => Number(startsWithQuery(b)) - Number(startsWithQuery(a)));
    if (matches.length > 0) {
      state.popupMode = 'slash';
      state.popupItems = matches;
      state.popupSel = 0;
      renderPopup();
      return;
    }
  }

  const atMatch = /(?:^|\s)@([^\s]*)$/.exec(before);
  if (atMatch) {
    const q = atMatch[1].toLowerCase();
    const files = (state.snapshot?.workspaceFiles || [])
      .filter((f) => f.toLowerCase().includes(q))
      .slice(0, 10)
      .map((f) => ({
        insert: `@${f} `,
        label: `@${f}`,
        desc: 'Attach file',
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
  updateSendEnabled();
  input.focus();
  if (item.hasOptions) updateAutocomplete();
}

function autoResizeInput() {
  const el = $('promptInput');
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
}

// ---------- Actions ----------

async function sendPrompt() {
  if (voiceState.recording) {
    stopVoiceCapture();
  }
  const input = $('promptInput');
  const raw = input.value.trim();
  const hasFiles = state.pendingAttachments.length > 0;
  if ((!raw && !hasFiles) || state.snapshot?.isRunning) return;

  hidePopup();
  closePlusMenu();

  if (!hasFiles) {
    if (raw.startsWith('/') && (await runSlashCommand(raw))) {
      void post('/api/history', { prompt: raw }).catch(() => {});
      input.value = '';
      state.historyIdx = -1;
      autoResizeInput();
      updateSendEnabled();
      return;
    }
  }

  const outboundAttachments = state.pendingAttachments.map((a) => ({
    name: a.name,
    mediaType: a.mediaType,
    base64: a.base64,
  }));

  input.value = '';
  state.historyIdx = -1;
  state.pendingAttachments = [];
  renderPendingAttachments();
  autoResizeInput();
  updateSendEnabled();
  try {
    await api('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ prompt: raw, attachments: outboundAttachments }),
    });
  } catch (err) {
    showToast(err.message);
  }
}

const post = (path, body = {}) => api(path, { method: 'POST', body: JSON.stringify(body) });

/** Runs a slash command. Returns false when the text should go to the model (skills, custom commands, /plan approve). */
async function runSlashCommand(raw) {
  const [head] = raw.split(/\s+/);
  const name = head.toLowerCase();
  const args = raw.slice(head.length).trim();
  const [sub = ''] = args.split(/\s+/);
  const rest = args.slice(sub.length).trim();
  try {
    if (name === '/plan') {
      const action = sub.toLowerCase();
      if (action === 'approve') {
        await handleTogglePlanMode(false);
        await post('/api/chat', {
          prompt: 'The user approved your plan and exited Plan Mode. Execute the approved plan now step by step.',
        });
        return true;
      }
      await handleTogglePlanMode(action === 'on' ? true : action === 'off' ? false : !state.snapshot?.planMode);
      return true;
    }
    if (name === '/new' || name === '/clear') {
      await post('/api/sessions/new');
      showToast('Started a new session');
      return true;
    }
    if (name === '/copy') {
      await runCopyCommand(sub.toLowerCase());
      return true;
    }
    if (name === '/compact') {
      void handleCompact(args);
      return true;
    }
    if (name === '/help') {
      await post('/api/command', { name: 'help' });
      return true;
    }
    if (name === '/model' && args) {
      showToast((await post('/api/model', { model: args })).message);
      return true;
    }
    if (name === '/memory' && (sub === 'add' || sub === 'forget' || sub === 'clear')) {
      if (sub === 'add') {
        const sep = rest.indexOf(':');
        if (sep < 1) throw new Error('Usage: /memory add <key>: <fact or preference>');
        await post('/api/memory', { key: rest.slice(0, sep).trim(), content: rest.slice(sep + 1).trim() });
        showToast('Saved project memory');
      } else {
        if (sub === 'forget' && !rest) throw new Error('Usage: /memory forget <key>');
        await api(`/api/memory${sub === 'forget' ? `?key=${encodeURIComponent(rest)}` : ''}`, { method: 'DELETE' });
        showToast(sub === 'forget' ? `Deleted project memory "${rest}"` : 'Cleared project memories');
      }
      return true;
    }
    if (name === '/skills' && sub === 'create' && rest) {
      const res = await post('/api/skills/create', { name: rest });
      showToast(`Created skill "${res.skill.name}" at ${res.skill.filePath}`);
      return true;
    }
    if ((name === '/skills' || name === '/mcp') && sub === 'reload') {
      await post(`/api${name}/reload`);
      showToast('Reloaded');
      return true;
    }
    if (SHARED_COMMANDS.has(name) && (args || !PANEL_COMMANDS[name])) {
      await post('/api/command', { name: name.slice(1), args });
      return true;
    }
    if (PANEL_COMMANDS[name]) {
      await PANEL_COMMANDS[name]();
      return true;
    }
  } catch (err) {
    showToast(err.message);
    return true;
  }
  const own = [...(state.snapshot?.skills || []), ...(state.snapshot?.customCommands || [])];
  if (own.some((c) => `/${c.name}`.toLowerCase() === name) || !/^\/[a-z][\w-]*$/.test(name)) return false;
  showToast(`Unknown command "${head}". Type / to browse commands and skills.`);
  return true;
}

async function handleUndo() {
  try {
    const res = await api('/api/undo', { method: 'POST' });
    showToast(`Reverted "${res.label}" (${res.restored.length} restored, ${res.removed.length} removed)`);
  } catch (err) {
    showToast(err.message);
  }
}

async function handleRestoreBeforeTurn(checkpointId) {
  if (!confirm('Restore workspace files to their state right before this turn? Any file edits from this turn and later turns will be reverted.')) {
    return;
  }
  try {
    const res = await api('/api/checkpoints/restore', {
      method: 'POST',
      body: JSON.stringify({ checkpointId }),
    });
    showToast(
      `Rolled back ${res.revertedCount} turn${res.revertedCount === 1 ? '' : 's'} (${res.restored.length} restored, ${res.removed.length} removed)`
    );
  } catch (err) {
    showToast(err.message);
  }
}

async function handleCompact(focus = '') {
  if (state.snapshot?.isRunning) return;
  try {
    const res = await api('/api/compact', {
      method: 'POST',
      body: JSON.stringify({ focus }),
    });
    showToast(
      `Compacted ${res.compactedCount} turn${res.compactedCount === 1 ? '' : 's'} (~${res.tokensBefore.toLocaleString()} → ~${res.tokensAfter.toLocaleString()} tok, ${res.savedPercent}% saved)`
    );
  } catch (err) {
    $('compactLiveBanner').classList.add('hidden');
    setRunningUI(false);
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

$('collapseSidebarBtn').addEventListener('click', () => {
  if (window.innerWidth <= 860) $('sidebar').classList.remove('open');
  else $('appShell').classList.toggle('sidebar-collapsed');
});
$('expandSidebarBtn').addEventListener('click', () => {
  if (window.innerWidth <= 860) $('sidebar').classList.toggle('open');
  else $('appShell').classList.remove('sidebar-collapsed');
});

$('themeToggleBtn').addEventListener('click', () => {
  const cur = document.documentElement.getAttribute('data-theme');
  applyTheme(cur === 'light' ? 'dark' : 'light');
});

$('openSettingsBtn').addEventListener('click', () => { $('sidebar').classList.remove('open'); void openSettingsModal('models'); });
$('modelPillBtn').addEventListener('click', () => void openModelPicker());
$('openDiffBtn').addEventListener('click', () => void openDiffModal());
$('refreshDiffBtn').addEventListener('click', () => void openDiffModal());
async function handleTogglePlanMode(enabled) {
  try {
    const res = await api('/api/plan-mode', {
      method: 'POST',
      body: JSON.stringify(typeof enabled === 'boolean' ? { enabled } : {}),
    });
    showToast(
      res.planMode
        ? 'Plan Mode ON — Astra is read-only until you approve or toggle off'
        : 'Plan Mode OFF — edits and commands are allowed again'
    );
  } catch (err) {
    showToast(err.message);
  }
}

function handleExportSession() {
  window.location.href = '/api/session/export';
  showToast('Exporting session to Markdown…');
}

function closeTopbarMoreMenu() {
  const menu = $('topbarMoreMenu');
  const btn = $('topbarMoreBtn');
  if (menu) menu.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

$('topbarMoreBtn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = $('topbarMoreMenu');
  if (!menu) return;
  const opening = menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !opening);
  $('topbarMoreBtn')?.setAttribute('aria-expanded', String(opening));
});

document.addEventListener('click', (e) => {
  const wrap = $('topbarMoreBtn')?.closest('.topbar-more-wrap');
  if (wrap && !wrap.contains(e.target)) {
    closeTopbarMoreMenu();
  }
});

$('undoBtn').addEventListener('click', () => { closeTopbarMoreMenu(); void handleUndo(); });
$('compactBtn').addEventListener('click', () => { closeTopbarMoreMenu(); void handleCompact(); });
$('planModeBtn')?.addEventListener('click', () => void handleTogglePlanMode());
$('exportSessionBtn')?.addEventListener('click', () => { closeTopbarMoreMenu(); handleExportSession(); });
$('openMemoryMenuBtn')?.addEventListener('click', () => { closeTopbarMoreMenu(); void openSettingsModal('memory'); });

$('memoryAddForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const keyEl = $('memoryKeyInput');
  const contentEl = $('memoryContentInput');
  const key = keyEl.value.trim();
  const content = contentEl.value.trim();
  if (!key || !content) return;
  try {
    await api('/api/memory', {
      method: 'POST',
      body: JSON.stringify({ key, content }),
    });
    keyEl.value = '';
    contentEl.value = '';
    showToast(`Saved memory "${key}"`);
  } catch (err) {
    showToast(err.message);
  }
});

$('memoryClearBtn')?.addEventListener('click', async () => {
  if (!confirm('Clear all persistent project memories for this workspace?')) return;
  try {
    await api('/api/memory', { method: 'DELETE' });
    showToast('Cleared all project memories');
  } catch (err) {
    showToast(err.message);
  }
});

$('memoryList')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-del-memory]');
  if (!btn) return;
  const key = btn.dataset.delMemory;
  try {
    await api(`/api/memory?key=${encodeURIComponent(key)}`, { method: 'DELETE' });
    showToast(`Deleted memory "${key}"`);
  } catch (err) {
    showToast(err.message);
  }
});

// Settings tab switching
document.querySelectorAll('.tab-btn[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => switchSettingsTab(btn.dataset.tab));
});

// Composer + button popover
$('plusBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const opening = $('plusMenu').classList.contains('hidden');
  $('plusMenu').classList.toggle('hidden', !opening);
  $('plusBtn').classList.toggle('open', opening);
  $('plusBtn').setAttribute('aria-expanded', String(opening));
});
document.addEventListener('click', (e) => {
  if (!$('plusMenu').contains(e.target) && !$('plusBtn').contains(e.target)) {
    closePlusMenu();
  }
});

$('plusUploadFile').addEventListener('click', () => {
  closePlusMenu();
  const picker = $('composerFileInput');
  picker.value = '';
  picker.click();
});

$('composerFileInput').addEventListener('change', (e) => {
  void addFilesToPending(e.target.files);
});

$('attachTray').addEventListener('click', (e) => {
  const rm = e.target.closest('[data-rm-att]');
  if (!rm) return;
  state.pendingAttachments = state.pendingAttachments.filter((a) => a.id !== rm.dataset.rmAtt);
  renderPendingAttachments();
});

// Paste screenshots / images / files directly into composer
$('promptInput').addEventListener('paste', (e) => {
  const items = Array.from(e.clipboardData?.items || []);
  const files = items
    .filter((it) => it.kind === 'file')
    .map((it) => it.getAsFile())
    .filter(Boolean);
  if (files.length > 0) {
    e.preventDefault();
    void addFilesToPending(files);
  }
});

// Drag & drop files onto the workspace / composer
const composerSurface = $('composerSurface');
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
    e.preventDefault();
    dragDepth++;
    composerSurface.classList.add('drag-over');
  }
});
window.addEventListener('dragover', (e) => {
  if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
    e.preventDefault();
  }
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) composerSurface.classList.remove('drag-over');
});
window.addEventListener('drop', (e) => {
  dragDepth = 0;
  composerSurface.classList.remove('drag-over');
  if (e.dataTransfer?.files?.length) {
    e.preventDefault();
    void addFilesToPending(e.dataTransfer.files);
  }
});

$('plusAttachFile').addEventListener('click', () => {
  closePlusMenu();
  const input = $('promptInput');
  const prefix = input.value && !input.value.endsWith(' ') ? ' @' : '@';
  input.value += prefix;
  input.focus();
  updateSendEnabled();
  updateAutocomplete();
});

$('plusInsertSkill').addEventListener('click', () => {
  closePlusMenu();
  const input = $('promptInput');
  input.value = '/';
  input.focus();
  updateSendEnabled();
  updateAutocomplete();
});

$('plusOpenSettings').addEventListener('click', () => {
  closePlusMenu();
  void openSettingsModal('models');
});

$('resetPermsBtn').addEventListener('click', async () => {
  await api('/api/permissions/reset', { method: 'POST' });
  showToast('Cleared session-approved permissions');
});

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

$('effortWrap').addEventListener('click', async (e) => {
  const btn = e.target.closest('.seg-btn[data-effort]');
  if (!btn) return;
  try {
    await api('/api/effort', {
      method: 'POST',
      body: JSON.stringify({ effort: btn.dataset.effort }),
    });
    showToast(`Reasoning effort set to ${btn.dataset.effort}`);
  } catch (err) {
    showToast(err.message);
  }
});

$('permAllowOnceBtn').addEventListener('click', () => void resolvePermission('allow-once'));
$('permAllowSessionBtn').addEventListener('click', () => void resolvePermission('allow-session'));
$('permDenyBtn').addEventListener('click', () => void resolvePermission('deny'));

// Welcome quick chips
$('welcomeView').addEventListener('click', (e) => {
  const chip = e.target.closest('.quick-chip');
  if (!chip) return;
  if (chip.dataset.prompt) {
    const input = $('promptInput');
    input.value = chip.dataset.prompt;
    autoResizeInput();
    updateSendEnabled();
    input.focus();
  } else if (chip.dataset.insert) {
    const input = $('promptInput');
    input.value = chip.dataset.insert;
    input.focus();
    updateSendEnabled();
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

// Chat actions: copy code, copy turn, per-turn Restore
$('chatScroll').addEventListener('click', async (e) => {
  const codeBtn = e.target.closest('.copy-code-btn');
  if (codeBtn) {
    const code = codeBtn.closest('.code-block')?.querySelector('code')?.textContent || '';
    try {
      await navigator.clipboard.writeText(code);
      codeBtn.textContent = 'Copied';
      setTimeout(() => { codeBtn.textContent = 'Copy'; }, 1400);
    } catch { showToast('Copy failed'); }
    return;
  }
  const turnBtn = e.target.closest('[data-copy-turn], [data-copy-prompt]');
  if (turnBtn) {
    const isPrompt = turnBtn.dataset.copyPrompt !== undefined;
    const turn = state.snapshot?.session?.turns?.[Number(turnBtn.dataset.copyPrompt ?? turnBtn.dataset.copyTurn)];
    await copyText(isPrompt ? turn?.userPrompt : turn?.agentResponse, isPrompt ? 'prompt' : 'answer');
    return;
  }
  const dismissBtn = e.target.closest('[data-dismiss-notice]');
  if (dismissBtn) {
    await post('/api/notices/dismiss', { id: dismissBtn.dataset.dismissNotice }).catch((err) => showToast(err.message));
    return;
  }
  const restoreBtn = e.target.closest('[data-restore-ckpt]');
  if (restoreBtn) {
    void handleRestoreBeforeTurn(restoreBtn.dataset.restoreCkpt);
  }
});

// Composer keyboard handling
$('promptInput').addEventListener('input', () => {
  state.historyIdx = -1;
  autoResizeInput();
  updateSendEnabled();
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
    const isTypedInFull = state.popupMode === 'slash'
      && state.popupItems[state.popupSel]?.insert === $('promptInput').value.trim().toLowerCase();
    if ((e.key === 'Tab' || e.key === 'Enter') && !(e.key === 'Enter' && isTypedInFull)) {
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
    updateSendEnabled();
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
    updateSendEnabled();
  }
});

$('autocompletePopup').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-pidx]');
  if (btn) applyPopupSelection(Number(btn.dataset.pidx));
});

// Modal close & global shortcuts
document.querySelectorAll('[data-close-modal]').forEach((btn) => btn.addEventListener('click', closeModals));
$('modalBackdrop').addEventListener('click', (e) => {
  if (e.target === $('modalBackdrop')) closeModals();
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    void openModelPicker();
    return;
  }
  if (e.altKey && e.key.toLowerCase() === 'n' && !state.snapshot?.isRunning) {
    e.preventDefault();
    void api('/api/sessions/new', { method: 'POST' }).then(() => showToast('Started a new session'));
    return;
  }
  if (e.key === 'Escape') {
    if (!$('plusMenu').classList.contains('hidden')) {
      closePlusMenu();
    } else if (!$('modalBackdrop').classList.contains('hidden')) {
      closeModals();
    } else if (state.snapshot?.isRunning) {
      void api('/api/cancel', { method: 'POST' });
    }
  }
});

// Model picker
$('modelSearch').addEventListener('input', renderModelList);
$('modelSearch').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    movePickerSelection(e.key === 'ArrowDown' ? 1 : -1);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    void chooseModel(picker.matches[picker.sel]?.ref || e.target.value.trim());
  }
});
$('modelList').addEventListener('click', (e) => {
  const row = e.target.closest('[data-idx]');
  if (row) void chooseModel(picker.matches[Number(row.dataset.idx)].ref);
});
$('modelConnectBtn').addEventListener('click', () => void openSettingsModal('models'));
$('modelAddUrlBtn').addEventListener('click', () => void openSettingsModal('endpoints'));

// Custom URLs
$('epNeedsKey').addEventListener('change', (e) => $('epKeyFields').classList.toggle('hidden', !e.target.checked));
$('epTestBtn').addEventListener('click', () => void testEndpoint());
$('epCancelEditBtn').addEventListener('click', () => fillEndpointForm());
$('endpointForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const saved = await post('/api/providers', readEndpointForm());
    showToast(`Saved "${saved.id}".${saved.note ? ` ${saved.note}.` : ''} Pick one of its models.`);
    await openModelPicker(`${saved.id}/`);
  } catch (err) {
    setEndpointStatus(err.message, 'warn');
  }
});
$('endpointsList').addEventListener('click', async (e) => {
  const { epEdit, epDel } = e.target.dataset;
  if (epEdit) fillEndpointForm(epEdit);
  if (!epDel || !confirm(`Remove "${epDel}" and its saved key?`)) return;
  try {
    await post('/api/providers/delete', { id: epDel });
    await openSettingsModal('endpoints');
  } catch (err) {
    showToast(err.message);
  }
});

// Safety
$('trustDismissBtn').addEventListener('click', () => {
  dismissedTrustHash = state.snapshot.trust.hash;
  renderSafety(state.snapshot);
});
$('trustAcceptBtn').addEventListener('click', async () => {
  try {
    await post('/api/trust', { hash: state.snapshot.trust.hash });
    showToast('Folder trusted. If these files change, Astra will ask again.');
  } catch (err) {
    showToast(err.message);
  }
});
$('trustToggleBtn').addEventListener('click', () => {
  if (state.snapshot.trust.trusted) {
    void safetyCommand('trust', 'revoke');
    return;
  }
  dismissedTrustHash = null;
  renderSafety(state.snapshot);
  closeModals();
});
$('sandboxSelect').addEventListener('change', (e) => void safetyCommand('sandbox', e.target.value));
$('lspToggle').addEventListener('change', (e) => void safetyCommand('lsp', e.target.checked ? 'on' : 'off'));
$('keyStorageBtn').addEventListener('click', () => {
  if (state.snapshot.safety.keyStorage === 'keychain') {
    void safetyCommand('keys', 'plain');
  } else if (confirm(
    'Move your API keys into the secure storage of your operating system?\n\n' +
    'Other tools that read ~/.astra/astra-cred.json will stop finding them. Astra Live is one of them: ' +
    'you would enter its keys in Astra Live itself or set them as environment variables.\n\n' +
    'You can move them back at any time.'
  )) {
    void safetyCommand('keys', 'secure confirm');
  }
});
$('ruleForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  await safetyCommand('permissions', `${$('ruleEffect').value} ${$('ruleTool').value.trim()} ${$('rulePattern').value.trim()}`);
  $('rulePattern').value = '';
});
$('rulesList').addEventListener('click', (e) => {
  if (e.target.dataset.rule) void safetyCommand('permissions', `remove ${e.target.dataset.rule}`);
});
$('processList').addEventListener('click', (e) => {
  if (e.target.dataset.stop) void safetyCommand('ps', `stop ${e.target.dataset.stop}`);
});

// Config form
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
    const saved = await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        providerId,
        modelId,
        saveAsCustom: isCustom,
        apiKey: $('cfgApiKey').value.trim(),
        baseUrl: $('cfgBaseUrl').value.trim(),
        vertexProject: $('cfgVertexProject').value.trim(),
        vertexLocation,
      }),
    });
    closeModals();
    showToast(saved.message);
  } catch (err) {
    $('cfgError').textContent = err.message;
    $('cfgError').classList.remove('hidden');
  }
});

// MCP form & list
$('mcpTransport').addEventListener('change', (e) => {
  const isStdio = e.target.value === 'stdio';
  $('mcpHttpFields').classList.toggle('hidden', isStdio);
  $('mcpStdioFields').classList.toggle('hidden', !isStdio);
});

$('mcpCancelEditBtn').addEventListener('click', () => resetMcpForm());

$('mcpForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('mcpError').classList.add('hidden');
  const wasEditing = state.mcpEditingName;
  try {
    const res = await api('/api/mcp', {
      method: 'POST',
      body: JSON.stringify({
        originalName: wasEditing || '',
        name: $('mcpName').value.trim(),
        transport: $('mcpTransport').value,
        url: $('mcpUrl').value.trim(),
        authHeader: $('mcpAuthHeader').value.trim(),
        clearAuthHeader: $('mcpClearAuth').checked,
        command: $('mcpCommand').value.trim(),
        args: $('mcpArgs').value.trim(),
        cwd: $('mcpCwd').value.trim(),
      }),
    });
    if (state.snapshot) state.snapshot.mcpStatuses = res.servers;
    resetMcpForm();
    renderMcpList(res.servers);
    showToast(wasEditing ? 'MCP connector updated & reconnected' : 'MCP connector saved & connected');
  } catch (err) {
    $('mcpError').textContent = err.message;
    $('mcpError').classList.remove('hidden');
  }
});

$('mcpList').addEventListener('click', async (e) => {
  const logsBtn = e.target.closest('[data-mcp-logs]');
  if (logsBtn) {
    const name = logsBtn.dataset.mcpLogs;
    if (state.mcpExpandedLogs.has(name)) state.mcpExpandedLogs.delete(name);
    else state.mcpExpandedLogs.add(name);
    renderMcpList(state.snapshot?.mcpStatuses || []);
    return;
  }
  const copyLogsBtn = e.target.closest('[data-mcp-copy-logs]');
  if (copyLogsBtn) {
    const name = copyLogsBtn.dataset.mcpCopyLogs;
    const srv = (state.snapshot?.mcpStatuses || []).find((s) => s.name === name);
    const text = (srv?.logs || []).join('\n') || 'No logs';
    try {
      await navigator.clipboard.writeText(text);
      showToast(`Copied redacted logs for ${name}`);
    } catch {
      showToast('Copy failed');
    }
    return;
  }
  const editBtn = e.target.closest('[data-mcp-edit]');
  if (editBtn) {
    const name = editBtn.dataset.mcpEdit;
    const srv = (state.snapshot?.mcpStatuses || []).find((s) => s.name === name);
    startEditMcpServer(srv);
    return;
  }
  const toggleBtn = e.target.closest('[data-mcp-toggle]');
  if (toggleBtn) {
    const res = await api('/api/mcp/toggle', {
      method: 'POST',
      body: JSON.stringify({
        name: toggleBtn.dataset.mcpToggle,
        enabled: toggleBtn.dataset.enabled === 'true',
      }),
    });
    if (state.snapshot) state.snapshot.mcpStatuses = res.servers;
    renderMcpList(res.servers);
    return;
  }
  const delBtn = e.target.closest('[data-mcp-del]');
  if (delBtn) {
    const delName = delBtn.dataset.mcpDel;
    const res = await api('/api/mcp/delete', {
      method: 'POST',
      body: JSON.stringify({ name: delName }),
    });
    state.mcpExpandedLogs.delete(delName);
    if (state.mcpEditingName === delName) resetMcpForm();
    if (state.snapshot) state.snapshot.mcpStatuses = res.servers;
    renderMcpList(res.servers);
    showToast('MCP server removed');
  }
});

$('mcpReloadBtn').addEventListener('click', async () => {
  const res = await api('/api/mcp/reload', { method: 'POST' });
  renderMcpList(res.servers);
  showToast('MCP servers reloaded');
});

// Skills list & create
$('skillsList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-use-skill]');
  if (!btn) return;
  closeModals();
  const input = $('promptInput');
  input.value = `/${btn.dataset.useSkill} `;
  input.focus();
  autoResizeInput();
  updateSendEnabled();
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
    renderSkillsList(state.snapshot?.skills || []);
  } catch (err) {
    $('skillError').textContent = err.message;
    $('skillError').classList.remove('hidden');
  }
});

$('skillsReloadBtn').addEventListener('click', async () => {
  const res = await api('/api/skills/reload', { method: 'POST' });
  showToast(`Reloaded ${res.count} skill(s)`);
});

// ---------- Voice Mode (STT + TTS + Hands-Free) ----------
const voiceState = {
  config: { sttProvider: 'auto', ttsProvider: 'auto', ttsVoice: 'alloy', autoSpeak: true, handsFree: false, language: 'en' },
  capabilities: null,
  recording: false,
  speaking: false,
  handsFree: false,
  pendingVoiceReply: false,
  mediaRecorder: null,
  mediaStream: null,
  audioChunks: [],
  recognition: null,
  activeAudio: null,
};

function setVoiceLiveBar(visible, text = '', mode = '') {
  const bar = $('voiceLiveBar');
  const dot = $('voiceLiveDot');
  const label = $('voiceLiveText');
  if (!bar) return;
  bar.classList.toggle('hidden', !visible);
  if (label) label.textContent = text;
  if (dot) {
    dot.classList.toggle('recording', mode === 'recording');
    dot.classList.toggle('speaking', mode === 'speaking');
  }
}

function syncVoiceKeyField() {
  const provider = $('voiceSttProvider')?.value || 'auto';
  const wrap = $('voiceApiKeyWrap');
  const label = $('voiceApiKeyLabel');
  if (!wrap || !label) return;
  if (provider === 'groq' || provider === 'openai' || provider === 'gemini') {
    wrap.classList.remove('hidden');
    const names = { groq: 'Groq', openai: 'OpenAI', gemini: 'Google Gemini' };
    label.textContent = `${names[provider]} API Key (optional if already saved)`;
  } else {
    wrap.classList.add('hidden');
  }
}

async function loadVoiceSettingsIntoModal() {
  try {
    const res = await api('/api/voice/config');
    voiceState.config = res.voice || voiceState.config;
    voiceState.capabilities = res.capabilities || null;
    if ($('voiceSttProvider')) $('voiceSttProvider').value = voiceState.config.sttProvider || 'auto';
    if ($('voiceTtsProvider')) $('voiceTtsProvider').value = voiceState.config.ttsProvider || 'auto';
    if ($('voiceTtsVoice')) $('voiceTtsVoice').value = voiceState.config.ttsVoice || 'alloy';
    if ($('voiceLanguage')) $('voiceLanguage').value = voiceState.config.language || 'en';
    if ($('voiceAutoSpeak')) $('voiceAutoSpeak').checked = voiceState.config.autoSpeak !== false;
    syncVoiceKeyField();
    if ($('voiceSttHint') && voiceState.capabilities) {
      $('voiceSttHint').textContent = `Ready: ${voiceState.capabilities.sttAvailable.join(', ')}`;
    }
  } catch {
    // ignore
  }
}

function stopVoicePlayback() {
  if (voiceState.activeAudio) {
    try { voiceState.activeAudio.pause(); } catch {}
    voiceState.activeAudio = null;
  }
  if ('speechSynthesis' in window) {
    try { window.speechSynthesis.cancel(); } catch {}
  }
  voiceState.speaking = false;
  if (!voiceState.recording && !voiceState.handsFree) {
    setVoiceLiveBar(false);
  }
}

async function speakVoiceReply(text) {
  if (!text || voiceState.config.ttsProvider === 'off' || voiceState.config.autoSpeak === false) {
    if (voiceState.handsFree) startBrowserSpeechRecognition(true);
    return;
  }
  stopVoicePlayback();
  voiceState.speaking = true;
  setVoiceLiveBar(true, 'Speaking reply… (click Stop to interrupt)', 'speaking');

  const finishSpeaking = () => {
    voiceState.speaking = false;
    if (voiceState.handsFree) {
      startBrowserSpeechRecognition(true);
    } else {
      setVoiceLiveBar(false);
    }
  };

  try {
    const res = await api('/api/voice/speak', {
      method: 'POST',
      body: JSON.stringify({ text, voice: voiceState.config.ttsVoice }),
    });
    if (res.audioBase64) {
      const audio = new Audio(`data:${res.mediaType || 'audio/mpeg'};base64,${res.audioBase64}`);
      voiceState.activeAudio = audio;
      audio.onended = finishSpeaking;
      audio.onerror = finishSpeaking;
      await audio.play();
      return;
    }
    const cleanText = res.cleanText || text;
    if (cleanText && 'speechSynthesis' in window) {
      const utter = new SpeechSynthesisUtterance(cleanText);
      utter.lang = voiceState.config.language || 'en-US';
      utter.onend = finishSpeaking;
      utter.onerror = finishSpeaking;
      window.speechSynthesis.speak(utter);
      return;
    }
  } catch {
    // fall through
  }
  finishSpeaking();
}

function getSpeechRecognitionCtor() {
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function startBrowserSpeechRecognition(autoSend = false) {
  const SR = getSpeechRecognitionCtor();
  if (!SR) return false;
  stopVoiceCapture();
  const input = $('promptInput');
  const baseText = input.value.trim();
  const rec = new SR();
  rec.lang = voiceState.config.language || 'en-US';
  rec.interimResults = true;
  rec.continuous = !autoSend;
  voiceState.recognition = rec;
  voiceState.recording = true;
  $('voiceMicBtn')?.classList.add('recording');
  setVoiceLiveBar(
    true,
    autoSend
      ? 'Hands-free live voice (Browser) — speak, pause to send'
      : 'Live dictation (Browser) — text streams as you speak · click mic or press Enter',
    'recording',
  );

  let finalTranscript = '';
  let sentViaAuto = false;
  const applyLiveText = (text) => {
    const combined = baseText ? `${baseText} ${text}`.trim() : text.trim();
    input.value = combined;
    autoResizeInput();
    updateSendEnabled();
  };

  rec.onresult = (event) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const t = event.results[i][0].transcript;
      if (event.results[i].isFinal) finalTranscript += t;
      else interim += t;
    }
    const live = (finalTranscript + interim).trim();
    if (live) {
      applyLiveText(live);
    }
  };
  rec.onerror = (e) => {
    voiceState.recording = false;
    $('voiceMicBtn')?.classList.remove('recording');
    if (e.error !== 'no-speech' && e.error !== 'aborted') {
      showToast(`Voice input error: ${e.error}`);
    }
    if (voiceState.handsFree && e.error === 'no-speech') {
      setTimeout(() => {
        if (voiceState.handsFree && !voiceState.speaking && !state.snapshot?.isRunning) {
          startBrowserSpeechRecognition(true);
        }
      }, 400);
    } else if (!voiceState.handsFree) {
      setVoiceLiveBar(false);
    }
  };
  rec.onend = () => {
    voiceState.recording = false;
    voiceState.recognition = null;
    $('voiceMicBtn')?.classList.remove('recording');
    const text = finalTranscript.trim();
    if (text && !sentViaAuto) {
      applyLiveText(text);
      if (autoSend || voiceState.handsFree) {
        sentViaAuto = true;
        voiceState.pendingVoiceReply = true;
        setVoiceLiveBar(true, 'Sending voice prompt…', '');
        void sendPrompt();
      } else {
        setVoiceLiveBar(false);
        input.focus();
      }
    } else if (voiceState.handsFree && !voiceState.speaking && !state.snapshot?.isRunning) {
      setTimeout(() => {
        if (voiceState.handsFree) startBrowserSpeechRecognition(true);
      }, 400);
    } else {
      setVoiceLiveBar(false);
    }
  };
  rec.start();
  return true;
}

async function startMediaRecorderCapture() {
  if (!navigator.mediaDevices?.getUserMedia) {
    showToast('Microphone API unavailable in this browser.');
    return;
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  voiceState.mediaStream = stream;
  voiceState.audioChunks = [];
  const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
    ? 'audio/webm;codecs=opus'
    : 'audio/webm';
  const recorder = new MediaRecorder(stream, { mimeType });
  voiceState.mediaRecorder = recorder;
  voiceState.recording = true;
  $('voiceMicBtn')?.classList.add('recording');
  setVoiceLiveBar(true, 'Recording… click mic again to transcribe', 'recording');

  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) voiceState.audioChunks.push(e.data);
  };
  recorder.onstop = async () => {
    voiceState.recording = false;
    $('voiceMicBtn')?.classList.remove('recording');
    voiceState.mediaStream?.getTracks().forEach((t) => t.stop());
    voiceState.mediaStream = null;
    const blob = new Blob(voiceState.audioChunks, { type: mimeType });
    voiceState.audioChunks = [];
    if (blob.size < 256) {
      setVoiceLiveBar(false);
      return;
    }
    setVoiceLiveBar(true, 'Transcribing audio…', '');
    try {
      const arr = await blob.arrayBuffer();
      let binary = '';
      const bytes = new Uint8Array(arr);
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      const res = await api('/api/voice/transcribe', {
        method: 'POST',
        body: JSON.stringify({
          dataBase64: btoa(binary),
          mediaType: mimeType.split(';')[0],
          language: voiceState.config.language,
        }),
      });
      const text = (res.text || '').trim();
      if (text) {
        const input = $('promptInput');
        input.value = input.value.trim() ? `${input.value.trim()} ${text}` : text;
        autoResizeInput();
        updateSendEnabled();
        if (voiceState.handsFree) {
          voiceState.pendingVoiceReply = true;
          void sendPrompt();
        } else {
          input.focus();
          setVoiceLiveBar(false);
        }
      } else {
        showToast('No speech detected.');
        setVoiceLiveBar(false);
      }
    } catch (err) {
      showToast(err.message);
      setVoiceLiveBar(false);
    }
  };
  recorder.start();
}

function stopVoiceCapture() {
  if (voiceState.recognition) {
    try { voiceState.recognition.stop(); } catch {}
    voiceState.recognition = null;
  }
  if (voiceState.mediaRecorder && voiceState.mediaRecorder.state !== 'inactive') {
    try { voiceState.mediaRecorder.stop(); } catch {}
  }
  voiceState.recording = false;
  $('voiceMicBtn')?.classList.remove('recording');
}

async function togglePushToTalk() {
  stopVoicePlayback();
  if (voiceState.recording) {
    stopVoiceCapture();
    return;
  }
  // Prefer instant real-time Browser Web Speech API in Web Studio for 'auto' or 'browser'
  const preferBrowser =
    voiceState.config.sttProvider === 'browser' ||
    voiceState.config.sttProvider === 'auto';
  if (preferBrowser && startBrowserSpeechRecognition(false)) {
    return;
  }
  try {
    await startMediaRecorderCapture();
  } catch (err) {
    if (!startBrowserSpeechRecognition(false)) {
      showToast(err.message || 'Microphone access denied');
    }
  }
}

function toggleHandsFreeVoiceMode() {
  voiceState.handsFree = !voiceState.handsFree;
  const btn = $('voiceModeBtn');
  if (btn) {
    btn.classList.toggle('active', voiceState.handsFree);
    btn.setAttribute('aria-pressed', String(voiceState.handsFree));
  }
  if (voiceState.handsFree) {
    showToast('Hands-free Voice Mode ON');
    if (!startBrowserSpeechRecognition(true)) {
      void togglePushToTalk();
    }
  } else {
    stopVoiceCapture();
    stopVoicePlayback();
    setVoiceLiveBar(false);
    showToast('Voice Mode OFF');
  }
}

$('voiceMicBtn')?.addEventListener('click', () => void togglePushToTalk());
$('voiceModeBtn')?.addEventListener('click', () => toggleHandsFreeVoiceMode());
$('voiceSettingsBtn')?.addEventListener('click', () => void openSettingsModal('voice'));
$('voiceStopSpeakBtn')?.addEventListener('click', () => {
  voiceState.handsFree = false;
  $('voiceModeBtn')?.classList.remove('active');
  stopVoiceCapture();
  stopVoicePlayback();
  setVoiceLiveBar(false);
});
$('voiceSttProvider')?.addEventListener('change', () => syncVoiceKeyField());

$('voiceConfigForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const sttProvider = $('voiceSttProvider').value;
    const apiKey = $('voiceApiKey')?.value.trim() || '';
    const apiKeyProvider =
      sttProvider === 'groq' || sttProvider === 'openai' || sttProvider === 'gemini'
        ? sttProvider
        : undefined;
    const res = await api('/api/voice/config', {
      method: 'POST',
      body: JSON.stringify({
        sttProvider,
        ttsProvider: $('voiceTtsProvider').value,
        ttsVoice: $('voiceTtsVoice').value,
        language: $('voiceLanguage').value.trim() || 'en',
        autoSpeak: $('voiceAutoSpeak').checked,
        ...(apiKey && apiKeyProvider ? { apiKey, apiKeyProvider } : {}),
      }),
    });
    if ($('voiceApiKey')) $('voiceApiKey').value = '';
    voiceState.config = res.voice;
    voiceState.capabilities = res.capabilities;
    if ($('voiceSttHint') && voiceState.capabilities) {
      $('voiceSttHint').textContent = `Ready: ${voiceState.capabilities.sttAvailable.join(', ')}`;
    }
    showToast(apiKey && apiKeyProvider ? `Voice settings & ${apiKeyProvider} key saved` : 'Voice settings saved');
  } catch (err) {
    showToast(err.message);
  }
});

// ---------- Boot ----------
async function boot() {
  initTheme();
  try {
    const snap = await api('/api/state');
    renderSnapshot(snap);
    connectEvents();
    void loadVoiceSettingsIntoModal();
  } catch (err) {
    showToast(err.message);
  }
}

void boot();
