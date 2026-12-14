// Sentinel web app. Plain JavaScript, no build step, no third party code.
const $ = (sel) => document.querySelector(sel);
const state = {
  conversationId: Number(localStorage.getItem('sentinel.conv')) || null,
  busy: false,
  docs: [],
  token: localStorage.getItem('sentinel.token') || '',
  health: null,
};

// ---------- API ----------
async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.token) headers['x-sentinel-token'] = state.token;
  if (opts.json !== undefined) {
    headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(opts.json);
  }
  const res = await fetch(path, { ...opts, headers });
  if (res.status === 401) {
    await askToken();
    return api(path, opts);
  }
  return res;
}
const getJSON = async (path) => {
  const res = await api(path);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.json();
};
const fileUrl = (docId) => `/api/documents/${docId}/file${state.token ? `?token=${encodeURIComponent(state.token)}` : ''}`;

function askToken() {
  return new Promise((resolve) => {
    const dlg = $('#token-dialog');
    $('#token-form').onsubmit = () => {
      state.token = $('#token-input').value.trim();
      localStorage.setItem('sentinel.token', state.token);
      resolve();
    };
    if (!dlg.open) dlg.showModal();
  });
}

// ---------- Small helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const baseName = (p) => String(p).split('/').pop();
function toast(text, ms = 2600) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  document.body.append(el);
  setTimeout(() => el.remove(), ms);
}
function timeAgo(iso) {
  const d = new Date(iso.replace(' ', 'T') + 'Z');
  const s = (Date.now() - d) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
const bytes = (n) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

// Minimal, safe Markdown: escape first, then add a few formats. Citations [n] become buttons.
// ```mermaid blocks become diagrams (drawn locally by the bundled Mermaid library once the answer is complete).
function render(md) {
  const lines = esc(md).split('\n');
  let html = '';
  let list = null;
  let para = [];
  let code = null;
  let codeLang = '';
  const inline = (t) =>
    t
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
      .replace(/\[(\d{1,2})\]/g, '<button class="cite" data-n="$1">$1</button>');
  const flushPara = () => {
    if (para.length) html += `<p>${inline(para.join('<br>'))}</p>`;
    para = [];
  };
  const closeList = () => {
    if (list) html += `</${list}>`;
    list = null;
  };
  const isItem = (l) => /^\s*([-*•]|\d+[.)])\s+/.test(l || '');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.trim().match(/^```\s*([\w-]*)/);
    if (fence) {
      if (code === null) {
        flushPara();
        closeList();
        code = [];
        codeLang = fence[1].toLowerCase();
      } else {
        const body = code.join('\n');
        html += codeLang === 'mermaid' ? `<div class="diagram" data-src="${body}"><pre><code>${body}</code></pre></div>` : `<pre><code>${body}</code></pre>`;
        code = null;
      }
      continue;
    }
    if (code !== null) {
      code.push(line);
      continue;
    }
    const ul = line.match(/^\s*[-*•]\s+(.*)/);
    const ol = line.match(/^\s*(\d+)[.)]\s+(.*)/);
    const h = line.match(/^#{1,4}\s+(.*)/);
    if (ul || ol) {
      flushPara();
      const kind = ul ? 'ul' : 'ol';
      if (list !== kind) {
        closeList();
        const start = ol && Number(ol[1]) > 1 ? ` start="${Number(ol[1])}"` : '';
        html += `<${kind}${start}>`;
        list = kind;
      }
      html += `<li>${inline(ul ? ul[1] : ol[2])}</li>`;
    } else if (h) {
      flushPara();
      closeList();
      html += `<h3>${inline(h[1])}</h3>`;
    } else if (!line.trim()) {
      flushPara();
      // A blank line between list items keeps the list going (so numbering doesn't restart at 1).
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (!(list && isItem(lines[j]))) closeList();
    } else {
      closeList();
      para.push(line);
    }
  }
  if (code !== null) html += codeLang === 'mermaid' ? `<div class="diagram drawing"><span class="thinking">DRAWING THE DIAGRAM</span></div>` : `<pre><code>${code.join('\n')}</code></pre>`;
  flushPara();
  closeList();
  return html;
}

// Draws any finished diagrams inside an element. Mermaid is loaded from Sentinel itself, never the internet.
let mermaidReady = null;
function loadMermaid() {
  if (!mermaidReady)
    mermaidReady = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/vendor/mermaid.min.js';
      s.onload = () => {
        window.mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'strict', fontFamily: 'inherit', themeVariables: { primaryColor: '#101925', primaryBorderColor: '#38e1ff', primaryTextColor: '#dce9f5', lineColor: '#7d93a8' } });
        resolve(window.mermaid);
      };
      s.onerror = reject;
      document.head.append(s);
    });
  return mermaidReady;
}
let diagramCount = 0;
async function drawDiagrams(root) {
  const blocks = root.querySelectorAll('.diagram[data-src]');
  if (!blocks.length) return;
  const mermaid = await loadMermaid();
  for (const el of blocks) {
    const src = el.getAttribute('data-src'); // already unescaped by the browser
    el.removeAttribute('data-src');
    try {
      let { svg } = await mermaid.render(`dia${++diagramCount}`, src);
      // A long left to right chain squashes the text; draw it top to bottom instead.
      const vb = svg.match(/viewBox="[\d.\-]+ [\d.\-]+ ([\d.]+) ([\d.]+)"/);
      const flat = /^\s*(flowchart|graph)\s+(LR|RL)\b/m;
      if (vb && +vb[1] / +vb[2] > 3.5 && flat.test(src)) {
        try {
          ({ svg } = await mermaid.render(`dia${++diagramCount}`, src.replace(flat, '$1 TD')));
        } catch {}
      }
      el.innerHTML = svg;
      const s = el.querySelector('svg');
      const w = s?.viewBox?.baseVal?.width;
      if (s && w) s.style.cssText = `width:${Math.round(w)}px;max-width:100%;height:auto`;
      el.title = 'Click to see full size';
      el.addEventListener('click', () => el.classList.toggle('full'));
    } catch {
      el.insertAdjacentHTML('afterbegin', '<p class="notice">This diagram had a mistake in it, so here is its outline instead.</p>');
    }
  }
}

// ---------- Tabs and drawer ----------
document.querySelectorAll('.tab').forEach((tab) =>
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => {
      t.classList.toggle('active', t === tab);
      t.setAttribute('aria-selected', t === tab);
    });
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${tab.dataset.view}`));
    if (tab.dataset.view === 'docs') {
      loadDocs();
      loadFolders();
    }
    if (tab.dataset.view === 'overview') loadOverview();
    if (tab.dataset.view === 'skills') loadSkills();
    if (tab.dataset.view === 'reminders') loadReminders();
  }),
);
const drawer = $('#drawer');
$('#btn-history').onclick = () => {
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  loadConversations();
};
drawer.addEventListener('click', (e) => {
  if (e.target === drawer) closeDrawer();
});
function closeDrawer() {
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
}
$('#btn-new').onclick = () => {
  newConversation();
  closeDrawer();
};

// ---------- Status ----------
async function refreshHealth() {
  try {
    const h = await getJSON('/api/health');
    state.health = h;
    const dot = $('#status-dot');
    const core = $('#core');
    const waiting = (h.documents.pending || 0) + (h.documents.indexing || 0);
    let text;
    let cls;
    if (!h.ollama.online) {
      text = 'Laptop offline';
      cls = 'warn';
    } else if (!h.ollama.chatModel.installed || !h.ollama.embedModel.installed) {
      text = 'Model missing';
      cls = 'bad';
    } else if (waiting) {
      text = `Indexing ${waiting}`;
      cls = 'warn';
    } else {
      text = 'Online';
      cls = 'good';
    }
    dot.className = `dot ${cls}`;
    $('#status-text').textContent = text;
    core.classList.toggle('off', !h.ollama.online);
    const total = Object.values(h.documents).reduce((a, b) => a + b, 0);
    $('#doc-count').textContent = total || '';
    $('#skill-count').textContent = h.pendingApprovals || '';
    $('#mic').hidden = !(h.voice?.configured && navigator.mediaDevices && window.MediaRecorder && window.isSecureContext);
    $('#btn-speak').hidden = !h.voice?.configured;
    if (h.dueReminders) pollDue();
  } catch {
    $('#status-dot').className = 'dot bad';
    $('#status-text').textContent = 'No connection';
    $('#core').classList.add('off');
  }
}
$('#status').onclick = async () => {
  await refreshHealth();
  const h = state.health;
  const rows = h
    ? [
        ['Laptop (Ollama)', h.ollama.online ? 'Online' : `Offline. ${h.ollama.error || ''}`],
        ['Chat model', `${h.ollama.chatModel.name}${h.ollama.online ? (h.ollama.chatModel.installed ? ' (installed)' : ' (NOT installed)') : ''}`],
        ['Embedding model', `${h.ollama.embedModel.name}${h.ollama.online ? (h.ollama.embedModel.installed ? ' (installed)' : ' (NOT installed)') : ''}`],
        ['Documents', Object.entries(h.documents).map(([k, v]) => `${v} ${k}`).join(', ') || 'None yet'],
        ['Passages indexed', h.passages],
        ['Now indexing', h.ingest.current || 'Nothing'],
        ['Vector search', h.vectorSearch],
        ['OCR', h.ocr ? 'On' : 'Off'],
        ['Web search', !h.web.enabled ? 'Off' : h.web.online ? `On (${h.web.provider === 'duckduckgo' ? 'DuckDuckGo' : 'SearXNG'})` : `Offline. ${h.web.error || ''}`],
        ['Folders read', `${h.folders} (vault included)`],
        ['Sorting documents', !h.analysis.enabled ? 'Off' : h.analysis.current ? `Reading ${baseName(h.analysis.current)}, ${h.analysis.pending} to go` : h.analysis.pending ? `${h.analysis.pending} waiting` : 'Up to date'],
        ['Voice', !h.voice.configured ? 'Not set up' : h.voice.online ? `Online (Whisper ${h.voice.whisper?.model || ''})` : `Offline. ${h.voice.error || ''}`],
        ['Telegram', h.telegram.enabled ? `On, ${h.telegram.allowedChats} allowed chat(s)` : 'Off'],
        ['Skill Forge', !h.forge.enabled ? 'Off' : h.forge.online ? `Toolbox online, network ${h.forge.network}` : `Toolbox offline. ${h.forge.error || ''}`],
        ['Version', h.version],
      ]
    : [['Connection', 'Sentinel is not reachable. Check Tailscale is on.']];
  $('#status-list').innerHTML = rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
  $('#status-dialog').showModal();
};
$('#status-close').onclick = () => $('#status-dialog').close();

// ---------- Chat ----------
const messagesEl = $('#messages');
const input = $('#input');

function scrollDown() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function sourceChips(sources) {
  if (!sources?.length) return '';
  return `<div class="sources">${sources
    .map((s) => `<button class="source ${s.kind === 'web' ? 'web' : ''}" data-n="${s.n}"><b>${s.n}</b><span>${esc(s.label)}</span></button>`)
    .join('')}</div>`;
}

// ---------- Skill Forge cards ----------
const fmtArgs = (step) => `${step.tool} ${step.args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`;
function skillCard(skill, { files = [], runStatus = null, outputs = [] } = {}) {
  const status = runStatus || skill.status;
  const pending = skill.status === 'pending';
  const refs = (skill.research || []).filter((r) => r.url);
  return `<div class="card ${pending ? 'pending' : ''}" data-skill="${skill.id}">
    <div class="card-top"><span class="card-title">${esc(skill.name)}</span><span class="badge ${esc(status)}">${esc(status.replace('_', ' '))}</span></div>
    <p class="card-desc">${esc(skill.description)}</p>
    ${files.length ? `<p class="card-desc">Files: ${files.map((f) => esc(baseName(f))).join(', ')}</p>` : ''}
    <div class="cmd">${skill.recipe.steps.map((st) => esc(fmtArgs(st))).join('\n')}</div>
    ${refs.length ? `<div class="refs">Researched: ${refs.slice(0, 3).map((r) => `<a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">${esc(new URL(r.url).hostname)}</a>`).join(', ')}</div>` : ''}
    <div class="card-actions">
      ${pending ? `<button class="primary" data-forge="approve" data-id="${skill.id}">Approve and run</button><button class="ghost" data-forge="reject" data-id="${skill.id}">Reject</button>` : ''}
      ${outputs.map((o) => `<a class="ghost" href="${vaultFileUrl(o)}">Download ${esc(baseName(o))}</a>`).join('')}
    </div>
  </div>`;
}
const vaultFileUrl = (p) => `/api/vault-file?path=${encodeURIComponent(p)}${state.token ? `&token=${encodeURIComponent(state.token)}` : ''}`;

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-forge]');
  if (!btn) return;
  const { forge: act, id } = btn.dataset;
  if (act === 'disable' && !confirm('Disable this skill? It will no longer be used.')) return;
  btn.disabled = true;
  if (act === 'approve') btn.textContent = 'Running in the sandbox';
  try {
    const res = await api(`/api/forge/skills/${id}/${act}`, { method: 'POST' });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error);
    if (act === 'approve') {
      const msgs = (out.results || []).map((r) => r.message.replace(/\*\*/g, ''));
      toast(msgs[0] || 'Approved', 6000);
      document.querySelectorAll(`[data-skill="${id}"]`).forEach((card) => {
        card.classList.remove('pending');
        card.querySelector('.badge').textContent = out.results?.[0]?.ok === false ? 'failed' : 'done';
        card.querySelector('.badge').className = `badge ${out.results?.[0]?.ok === false ? 'failed' : 'done'}`;
        card.querySelector('.card-actions').innerHTML = (out.results || []).flatMap((r) => r.outputs || []).map((o) => `<a class="ghost" href="${vaultFileUrl(o)}">Download ${esc(baseName(o))}</a>`).join('');
      });
    } else {
      toast(act === 'reject' ? 'Rejected. Nothing was run.' : 'Disabled');
      document.querySelectorAll(`[data-skill="${id}"] .card-actions`).forEach((el) => (el.innerHTML = ''));
    }
    refreshHealth();
    if ($('#view-skills').classList.contains('active')) loadSkills();
  } catch (err) {
    toast(err.message, 5000);
    btn.disabled = false;
  }
});

function addMessage(role, content, sources = []) {
  $('#empty')?.remove();
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;
  wrap._sources = sources;
  wrap.innerHTML = `<div class="bubble">${role === 'user' ? esc(content).replace(/\n/g, '<br>') : render(content)}</div>${role === 'assistant' ? sourceChips(sources) : ''}`;
  messagesEl.append(wrap);
  scrollDown();
  return wrap;
}

messagesEl.addEventListener('click', (e) => {
  const btn = e.target.closest('.cite, .source');
  if (btn) {
    const msg = btn.closest('.msg');
    const s = msg?._sources?.find((x) => String(x.n) === btn.dataset.n);
    if (s) showSource(s);
    return;
  }
  const sug = e.target.closest('.suggestions button');
  if (sug) {
    input.value = sug.textContent;
    send();
  }
});

function showSource(s) {
  $('#source-title').textContent = `[${s.n}] ${s.label}`;
  $('#source-text').textContent = s.excerpt + (s.excerpt.length >= 600 ? ' …' : '');
  const doc = state.docs.find((d) => d.path === s.path);
  const open = $('#source-open');
  if (s.kind === 'web' && s.url) {
    open.href = s.url;
    open.textContent = 'Open page';
    open.style.display = '';
  } else if (doc) {
    open.textContent = 'Open file';
    open.href = fileUrl(doc.id) + (s.page && doc.path.toLowerCase().endsWith('.pdf') ? `#page=${s.page}` : '');
    open.style.display = '';
  } else {
    open.style.display = 'none';
  }
  $('#source-dialog').showModal();
}
$('#source-close').onclick = () => $('#source-dialog').close();

function newConversation() {
  state.conversationId = null;
  localStorage.removeItem('sentinel.conv');
  messagesEl.innerHTML = '';
  location.hash = '';
  window.location.reload();
}

async function send() {
  const text = input.value.trim();
  if (!text || state.busy) return;
  state.busy = true;
  $('#send').disabled = true;
  $('#core').classList.add('busy');
  input.value = '';
  autosize();
  addMessage('user', text);
  const msg = addMessage('assistant', '');
  const bubble = msg.querySelector('.bubble');
  bubble.innerHTML = '<span class="thinking">SEARCHING YOUR DOCUMENTS</span>';
  let answer = '';
  let sources = [];
  let forgeData = null;

  try {
    const res = await api('/api/chat', { method: 'POST', json: { message: text, conversationId: state.conversationId } });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Error ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const event = block.match(/^event: (.*)$/m)?.[1];
        const data = JSON.parse(block.match(/^data: (.*)$/m)?.[1] || '{}');
        if (event === 'conversation') {
          state.conversationId = data.conversationId;
          localStorage.setItem('sentinel.conv', data.conversationId);
        } else if (event === 'route') {
          const label = { general: 'SEARCHING THE WEB', library: 'LOOKING THROUGH YOUR LIBRARY', focused: 'READING THE DOCUMENTS', web: 'SEARCHING THE WEB', webpage: 'READING THE PAGE', reminder: 'SETTING A REMINDER', due: 'CHECKING YOUR DATES', forge: 'PREPARING THE SANDBOX' }[data.route];
          if (label) bubble.innerHTML = `<span class="thinking">${label}</span>`;
        } else if (event === 'status') {
          if (!answer) bubble.innerHTML = `<span class="thinking">${esc(data.text)}</span>`;
        } else if (event === 'forge') {
          forgeData = data;
        } else if (event === 'meta') {
          sources = data.sources;
          msg._sources = sources;
          if (!answer) bubble.innerHTML = '<span class="thinking">THINKING</span>';
        } else if (event === 'token') {
          answer += data.text;
          bubble.innerHTML = render(answer);
          bubble.classList.add('cursor');
          scrollDown();
        } else if (event === 'done') {
          if (data.offline) msg.insertAdjacentHTML('beforeend', '<div class="notice">Laptop offline: showing keyword matches only.</div>');
        } else if (event === 'error') {
          throw new Error(data.message);
        }
      }
    }
    bubble.classList.remove('cursor');
    drawDiagrams(bubble);
    // Show only the sources the answer actually cites; if it cites none, show them all.
    const cited = new Set([...answer.matchAll(/\[(\d{1,2})\]/g)].map((m) => Number(m[1])));
    const shown = cited.size ? sources.filter((s) => cited.has(s.n)) : sources;
    msg.insertAdjacentHTML('beforeend', sourceChips(shown));
    if (forgeData) msg.insertAdjacentHTML('beforeend', skillCard(forgeData.skill, { files: forgeData.files, runStatus: forgeData.status, outputs: forgeData.outputs || [] }));
    if (forgeData?.status === 'awaiting_approval') refreshHealth();
    if (!answer) bubble.innerHTML = '<p class="error">No answer came back. Try again.</p>';
    else if (state.speak) speakText(answer);
  } catch (err) {
    bubble.classList.remove('cursor');
    bubble.innerHTML = `<p class="error">${esc(err.message || 'Something went wrong')}</p>`;
  } finally {
    state.busy = false;
    $('#send').disabled = false;
    $('#core').classList.remove('busy');
    scrollDown();
  }
}

$('#composer').addEventListener('submit', (e) => {
  e.preventDefault();
  send();
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !matchMedia('(pointer: coarse)').matches) {
    e.preventDefault();
    send();
  }
});
function autosize() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 160) + 'px';
}
input.addEventListener('input', autosize);

async function openConversation(id) {
  const { messages } = await getJSON(`/api/conversations/${id}`);
  state.conversationId = id;
  localStorage.setItem('sentinel.conv', id);
  messagesEl.innerHTML = '';
  for (const m of messages) {
    if (m.role === 'user') {
      addMessage('user', m.content);
    } else {
      const cited = new Set([...m.content.matchAll(/\[(\d{1,2})\]/g)].map((x) => Number(x[1])));
      const shown = cited.size ? m.sources.filter((s) => cited.has(s.n)) : m.sources;
      const el = addMessage('assistant', m.content, shown);
      el._sources = m.sources;
      drawDiagrams(el);
      const f = m.extra?.forge;
      if (f) el.insertAdjacentHTML('beforeend', skillCard(f.skill, { files: f.files, runStatus: f.status, outputs: f.outputs || [] }));
    }
  }
}

async function loadConversations() {
  const { conversations } = await getJSON('/api/conversations');
  const list = $('#conv-list');
  list.innerHTML = conversations.length
    ? conversations
        .map(
          (c) => `<li class="conv ${c.id === state.conversationId ? 'active' : ''}">
            <button class="open" data-id="${c.id}"><div>${esc(c.title || 'Untitled')}</div><small>${esc(timeAgo(c.updated_at))}</small></button>
            <button class="del" data-id="${c.id}" aria-label="Delete conversation"><svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg></button>
          </li>`,
        )
        .join('')
    : '<li class="hint">No conversations yet.</li>';
}
$('#conv-list').addEventListener('click', async (e) => {
  const open = e.target.closest('button.open');
  const del = e.target.closest('button.del');
  if (open) {
    await openConversation(Number(open.dataset.id));
    closeDrawer();
  } else if (del) {
    if (!confirm('Delete this conversation?')) return;
    await api(`/api/conversations/${del.dataset.id}`, { method: 'DELETE' });
    if (Number(del.dataset.id) === state.conversationId) {
      state.conversationId = null;
      localStorage.removeItem('sentinel.conv');
    }
    loadConversations();
  }
});

// ---------- Documents ----------
const STATUS_TEXT = { ready: 'Ready', pending: 'Waiting', indexing: 'Indexing', error: 'Error', empty: 'No text' };
async function loadDupes() {
  try {
    const { groups } = await getJSON('/api/duplicates');
    $('#dupes').hidden = !groups.length;
    $('#dupe-count').textContent = groups.length || '';
    $('#dupe-list').innerHTML = groups
      .map((g) => `<li class="card"><ul class="dupe-group">${g.docs
        .map((d) => `<li><span>${esc(d.path.startsWith('@') ? d.path.slice(1) : 'Vault/' + d.path)}</span>${d.readOnly ? '<span class="badge">your folder</span>' : `<button class="ghost small" data-dupe-delete="${d.id}" data-name="${esc(baseName(d.path))}">Delete this copy</button>`}</li>`)
        .join('')}</ul></li>`)
      .join('');
  } catch {}
}
$('#dupe-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-dupe-delete]');
  if (!btn || !confirm(`Delete this copy of "${btn.dataset.name}" from the vault? The other copy is kept.`)) return;
  const res = await api(`/api/documents/${btn.dataset.dupeDelete}`, { method: 'DELETE' });
  toast(res.ok ? 'Deleted' : (await res.json()).error, 4000);
  loadDocs();
});

async function loadDocs() {
  try {
    const { documents } = await getJSON('/api/documents');
    state.docs = documents;
    renderDocs();
    loadDupes();
  } catch (err) {
    $('#doc-list').innerHTML = `<li class="hint error">${esc(err.message)}</li>`;
  }
}
const folderOf = (p) => {
  const parts = p.split('/');
  if (p.startsWith('@')) return parts.length > 2 ? `${parts[0].slice(1)} / ${parts.slice(1, -1).join('/')}` : parts[0].slice(1);
  return parts.length > 1 ? `Vault / ${parts.slice(0, -1).join('/')}` : 'Vault';
};
function renderDocs() {
  const f = $('#doc-filter').value.trim().toLowerCase();
  const t = $('#type-filter').value;
  const types = [...new Set(state.docs.map((d) => d.doc_type).filter(Boolean))].sort();
  const sel = $('#type-filter');
  if (sel.options.length - 1 !== types.length) {
    sel.innerHTML = '<option value="">All types</option>' + types.map((x) => `<option value="${esc(x)}">${esc(x[0].toUpperCase() + x.slice(1))}</option>`).join('');
    sel.value = types.includes(t) ? t : '';
  }
  const docs = state.docs.filter(
    (d) => (!f || d.path.toLowerCase().includes(f) || (d.summary || '').toLowerCase().includes(f) || (d.tags || []).some((x) => x.includes(f))) && (!sel.value || d.doc_type === sel.value),
  );
  $('#doc-list').innerHTML = docs.length
    ? docs
        .map((d) => {
          const meta = d.status === 'ready'
            ? [folderOf(d.path), d.pages ? `${d.pages} pages` : '', `${d.chunks} passage${d.chunks === 1 ? "" : "s"}`, bytes(d.size)].filter(Boolean).join(' · ')
            : d.error || 'In the queue';
          return `<li class="doc">
            <div class="doc-main"><div class="doc-name" title="${esc(d.path)}">${d.doc_type ? `<span class="doc-type">${esc(d.doc_type)}</span>` : ''}${esc(baseName(d.path))}</div><div class="doc-meta">${esc(meta)}</div>${d.summary ? `<div class="doc-summary">${esc(d.summary)}</div>` : ''}</div>
            <span class="badge ${d.status}">${STATUS_TEXT[d.status] || d.status}</span>
            <div class="doc-actions">
              <a href="${fileUrl(d.id)}" target="_blank" rel="noopener" aria-label="Open"><svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/></svg></a>
              <button data-act="reindex" data-id="${d.id}" aria-label="Re-read"><svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/></svg></button>
              ${d.readOnly ? '' : `<button data-act="delete" data-id="${d.id}" aria-label="Delete"><svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg></button>`}
            </div>
          </li>`;
        })
        .join('')
    : `<li class="hint">${f ? 'No documents match.' : 'No documents yet. Add some above or copy them into the vault folder.'}</li>`;
}
$('#doc-filter').addEventListener('input', renderDocs);
$('#type-filter').addEventListener('change', renderDocs);

// ---------- Folders ----------
async function loadFolders() {
  const { sources } = await getJSON('/api/sources');
  $('#folder-count').textContent = sources.length;
  $('#folder-list').innerHTML = sources
    .map(
      (s) => `<li class="card"><div class="card-top"><span class="card-title">${esc(s.name)}${s.readOnly ? '<span class="ro">read only</span>' : ''}</span>
        ${s.id ? `<button class="ghost small" data-folder-remove="${s.id}">Remove</button>` : ''}</div>
        <p class="card-desc">${esc(s.path)}</p><p class="card-desc">${s.ready} of ${s.documents} documents ready</p></li>`,
    )
    .join('');
}
$('#folder-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const path = $('#folder-input').value.trim();
  if (!path) return;
  const res = await api('/api/sources', { method: 'POST', json: { path } });
  const out = await res.json();
  if (!res.ok) return toast(out.error, 5000);
  $('#folder-input').value = '';
  toast(`Reading "${out.source.name}". Large folders take a while; you can keep using Sentinel.`, 6000);
  loadFolders();
  setTimeout(loadDocs, 2000);
});
$('#folder-list').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-folder-remove]');
  if (!b) return;
  if (!confirm('Stop reading this folder? Its files stay where they are; Sentinel just forgets them.')) return;
  const res = await api(`/api/sources/${b.dataset.folderRemove}`, { method: 'DELETE' });
  const out = await res.json();
  toast(res.ok ? `Removed. ${out.removed} documents forgotten.` : out.error, 5000);
  loadFolders();
  loadDocs();
});

// ---------- Overview ----------
const dayDiff = (iso) => Math.round((new Date(iso + 'T12:00:00') - new Date(new Date().toDateString() + ' 12:00')) / 86400000);
const niceDate = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
async function loadOverview() {
  const o = await getJSON('/api/overview');
  const soon = o.upcoming.filter((u) => dayDiff(u.date) >= 0 && dayDiff(u.date) <= 30).length;
  $('#due-count').textContent = soon || '';
  $('#stats').innerHTML = [
    [o.totals.ready || 0, 'documents ready'],
    [o.upcoming.filter((u) => dayDiff(u.date) >= 0).length, 'dates coming up'],
    o.analysis.pending ? [o.analysis.pending, 'still being sorted'] : ['✓', 'all sorted'],
  ]
    .map(([n, l]) => `<div class="stat"><b>${n}</b><span>${esc(l)}</span></div>`)
    .join('');
  $('#upcoming-list').innerHTML = o.upcoming.length
    ? o.upcoming
        .map((u) => {
          const d = dayDiff(u.date);
          const when = d < 0 ? `${-d} days ago` : d === 0 ? 'today' : d === 1 ? 'tomorrow' : `in ${d} days`;
          return `<li class="card"><div class="card-top"><span class="date-big ${d < 0 ? 'past' : d <= 30 ? 'soon' : ''}">${esc(niceDate(u.date))}</span><span class="card-title">${esc(u.label)}</span></div>
          <p class="card-desc">${esc(when)} · ${esc(baseName(u.path))}</p>
          <div class="card-actions">${u.reminder_id ? '<span class="badge sent">reminder set</span>' : d >= 0 ? `<button class="ghost small" data-date-remind="${u.id}">Remind me</button>` : ''}
          <a class="ghost small" href="${fileUrl(u.doc_id)}" target="_blank" rel="noopener">Open</a>
          <button class="ghost small" data-date-dismiss="${u.id}">Dismiss</button></div></li>`;
        })
        .join('')
    : `<li class="hint">${o.analysis.pending ? 'Still reading your documents. Dates will appear here as they are found.' : 'No upcoming dates found in your documents.'}</li>`;
  renderDigest(o.digest);
  renderIds(o.ids || [], o.idWarnDays);
  renderFiled(o.filing);
  $('#type-chips').innerHTML = o.types.map((t) => `<button class="chip" data-type="${esc(t.type)}">${esc(t.type)}<b>${t.n}</b></button>`).join('') || '<span class="hint">Nothing yet.</span>';
  $('#recent-list').innerHTML = o.recent
    .map((r) => `<li class="card"><div class="card-top"><span class="card-title">${r.doc_type ? `<span class="doc-type">${esc(r.doc_type)}</span>` : ''}${esc(baseName(r.path))}</span></div>${r.summary ? `<p class="card-desc">${esc(r.summary)}</p>` : ''}</li>`)
    .join('');
}
// ---------- v4: digest, IDs, Inbox filing ----------
function renderDigest(d) {
  const box = $('#digest');
  if (!d) return (box.hidden = true);
  const latest = d.latest;
  box.hidden = false;
  $('#digest-text').textContent = latest ? latest.text : 'Your first digest arrives at ' + (d.enabled ? d.time : 'the time you set') + '. Tap "Send now" to see one now.';
  $('#digest-when').textContent = latest ? `${d.enabled ? `Every day at ${d.time}` : 'Digest is off'}${d.telegram ? ', also sent to Telegram' : ''}` : '';
  $('#digest-send').textContent = latest ? 'Update now' : 'Send now';
}
function renderIds(ids, warnDays) {
  $('#ids-wrap').hidden = !ids.length;
  if (!ids.length) return;
  const months = Math.round(warnDays / 30.4);
  $('#ids-hint').textContent = `Passports, OCI cards, visas and licences. Renewals take time, so Sentinel flags them ${months} months before they expire.`;
  const badge = { expired: ['past', 'expired'], renew: ['soon', 'renew soon'], ok: ['', 'valid'], unknown: ['', 'no expiry found'] };
  $('#ids-list').innerHTML = ids
    .map((i) => {
      const [cls, word] = badge[i.state];
      return `<li class="card"><div class="card-top">${i.expires ? `<span class="date-big ${cls}">${esc(niceDate(i.expires))}</span>` : ''}<span class="card-title">${esc(i.name)}</span><span class="badge id-${i.state}">${esc(word)}</span></div>
        <p class="card-desc">${i.expires ? `Expires ${esc(i.when)}` : 'Sentinel could not find an expiry date in this document.'}</p>
        <div class="card-actions">${i.reminder_id ? '<span class="badge sent">reminder set</span>' : i.date_id && i.state !== 'expired' ? `<button class="ghost small" data-date-remind="${i.date_id}">Remind me</button>` : ''}
        <a class="ghost small" href="${fileUrl(i.doc_id)}" target="_blank" rel="noopener">Open</a></div></li>`;
    })
    .join('');
}
function renderFiled(f) {
  const show = f && (f.enabled || f.recent.length);
  $('#filed-wrap').hidden = !show;
  if (!show) return;
  $('#filed-hint').textContent = f.enabled
    ? `Anything in the vault's ${f.folder} folder, uploads and scans are renamed and filed by type.${f.waiting ? ` ${f.waiting} waiting to be read.` : ''}`
    : 'Auto filing is off.';
  $('#filed-list').innerHTML = f.recent.length
    ? f.recent
        .map((r) => `<li class="card"><div class="card-top"><span class="card-title">${r.doc_type ? `<span class="doc-type">${esc(r.doc_type)}</span>` : ''}${esc(baseName(r.to_path))}</span>${r.undone ? '<span class="badge">undone</span>' : ''}</div>
          <p class="card-desc">${esc(r.from_path)} → ${esc(r.to_path)}</p>
          ${r.undone ? '' : `<div class="card-actions"><button class="ghost small" data-undo-filing="${r.id}">Undo</button></div>`}</li>`)
        .join('')
    : `<li class="hint">Nothing filed yet. Drop a file in ${esc(f.folder)}, upload one, or scan a letter.</li>`;
}
$('#digest-send').addEventListener('click', async () => {
  const res = await api('/api/digest/send', { method: 'POST' });
  const out = await res.json();
  toast(res.ok ? (out.telegram ? 'Digest sent to Telegram' : 'Digest updated') : out.error, 4000);
  loadOverview();
});

$('#view-overview').addEventListener('click', async (e) => {
  const undo = e.target.closest('[data-undo-filing]');
  if (undo) {
    const res = await api(`/api/filings/${undo.dataset.undoFiling}/undo`, { method: 'POST' });
    const out = await res.json();
    toast(res.ok ? `Moved back to ${out.path}. It won't be filed again.` : out.error, 5000);
    return loadOverview();
  }
  const remind = e.target.closest('[data-date-remind]');
  const dismiss = e.target.closest('[data-date-dismiss]');
  const chip = e.target.closest('[data-type]');
  if (remind) {
    const res = await api(`/api/dates/${remind.dataset.dateRemind}/remind`, { method: 'POST' });
    const out = await res.json();
    toast(res.ok ? `Reminder set for ${whenText(out.due_at)}` : out.error, 5000);
    loadOverview();
  } else if (dismiss) {
    await api(`/api/dates/${dismiss.dataset.dateDismiss}/dismiss`, { method: 'POST' });
    loadOverview();
  } else if (chip) {
    document.querySelector('.tab[data-view=docs]').click();
    await loadDocs();
    $('#type-filter').value = chip.dataset.type === 'not yet sorted' ? '' : chip.dataset.type;
    renderDocs();
  }
});
$('#doc-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const doc = state.docs.find((d) => d.id === Number(btn.dataset.id));
  if (btn.dataset.act === 'delete') {
    if (!confirm(`Delete "${baseName(doc.path)}" from the vault? The file is removed from the NAS.`)) return;
    await api(`/api/documents/${doc.id}`, { method: 'DELETE' });
    toast('Deleted');
  } else {
    await api(`/api/documents/${doc.id}/reindex`, { method: 'POST' });
    toast('Re-reading the document');
  }
  loadDocs();
  refreshHealth();
});
$('#file-input').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  if (!files.length) return;
  const form = new FormData();
  files.forEach((f) => form.append('files', f, f.name));
  toast(`Uploading ${files.length} file${files.length > 1 ? 's' : ''}`);
  try {
    const res = await api('/api/documents', { method: 'POST', body: form });
    const out = await res.json();
    if (out.saved?.length) toast(out.saved[0].startsWith('Inbox/') ? `Added ${out.saved.length}. Sentinel will read and file ${out.saved.length > 1 ? 'them' : 'it'}.` : `Added ${out.saved.length}. Indexing now.`, 4000);
    if (out.rejected?.length) toast(out.rejected.map((r) => `${r.name}: ${r.reason}`).join('; '), 5000);
  } catch (err) {
    toast(`Upload failed: ${err.message}`, 5000);
  }
  e.target.value = '';
  loadDocs();
  refreshHealth();
});
$('#btn-rescan').onclick = async () => {
  await api('/api/reindex', { method: 'POST' });
  toast('Scanning the vault');
  setTimeout(loadDocs, 1500);
};

// ---------- Skills tab ----------
async function loadSkills() {
  const [{ skills }, { runs }, { audit }] = await Promise.all([getJSON('/api/forge/skills'), getJSON('/api/forge/runs'), getJSON('/api/forge/audit')]);
  const h = state.health?.forge;
  $('#sandbox-status').innerHTML = !h?.enabled
    ? '<span class="dot bad"></span> Skill Forge is turned off'
    : h.online
      ? `<span class="dot ${h.network === 'isolated' ? 'good' : 'bad'}"></span> Sandbox online, network ${esc(h.network)}`
      : '<span class="dot warn"></span> Sandbox offline';
  const order = { pending: 0, approved: 1, disabled: 2, rejected: 3 };
  skills.sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name));
  $('#skill-list').innerHTML = skills.length
    ? skills
        .map((sk) => skillCard(sk).replace('<div class="card-actions">', `<div class="card-actions">${sk.status === 'approved' ? `<button class="ghost small danger" data-forge="disable" data-id="${sk.id}">Disable</button>` : ''}`))
        .map((c) => `<li>${c}</li>`)
        .join('')
    : '<li class="hint">No skills yet.</li>';
  $('#run-list').innerHTML = runs.length
    ? runs
        .map(
          (r) => `<li class="card"><div class="card-top"><span class="card-title">${esc(r.skill_name)}</span><span class="badge ${esc(r.status)}">${esc(r.status.replace('_', ' '))}</span></div>
          <p class="card-desc">${esc(r.inputs.map(baseName).join(', '))} · ${esc(timeAgo(r.created_at))}</p>
          ${r.outputs.length ? `<div class="card-actions">${r.outputs.map((o) => `<a class="ghost small" href="${vaultFileUrl(o)}">Download ${esc(baseName(o))}</a>`).join('')}</div>` : ''}
          ${r.status === 'failed' && r.log ? `<div class="cmd">${esc(r.log.split('\n').slice(-6).join('\n'))}</div>` : ''}</li>`,
        )
        .join('')
    : '<li class="hint">Nothing has run yet.</li>';
  $('#audit-list').innerHTML = audit
    .map((a) => `<li><time>${esc(a.at.slice(5, 16))}</time><b>${esc(a.actor)}</b> ${esc(a.action)}${a.detail ? ` <span>${esc(a.detail.slice(0, 300))}</span>` : ''}</li>`)
    .join('');
}

// ---------- Reminders ----------
const whenText = (iso) => new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
async function loadReminders() {
  const { reminders } = await getJSON('/api/reminders');
  $('#reminder-list').innerHTML = reminders.length
    ? reminders
        .map(
          (r) => `<li class="card"><div class="card-top"><span class="card-title">${esc(r.text)}</span><span class="badge ${r.status}">${r.status === 'sent' ? 'due' : 'set'}</span></div>
          <p class="card-desc">${esc(whenText(r.due_at))}</p>
          <div class="card-actions"><button class="ghost small" data-rem="done" data-id="${r.id}">Done</button><button class="ghost small" data-rem="cancel" data-id="${r.id}">Delete</button></div></li>`,
        )
        .join('')
    : '<li class="hint">No reminders.</li>';
}
$('#reminder-list').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-rem]');
  if (!b) return;
  await api(`/api/reminders/${b.dataset.id}/${b.dataset.rem}`, { method: 'POST' });
  loadReminders();
});
$('#reminder-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('#reminder-input').value.trim();
  if (!text) return;
  const res = await api('/api/reminders', { method: 'POST', json: { text } });
  const out = await res.json();
  if (!res.ok) return toast(out.error, 4000);
  $('#reminder-input').value = '';
  toast(`Set for ${whenText(out.due_at)}`);
  loadReminders();
});
async function pollDue() {
  try {
    const { due } = await getJSON('/api/reminders/due');
    for (const r of due) {
      toast(`Reminder: ${r.text}`, 10000);
      if ('Notification' in window && Notification.permission === 'granted') new Notification('Sentinel reminder', { body: r.text, icon: '/icon-192.png' });
    }
    if (due.length && $('#view-reminders').classList.contains('active')) loadReminders();
  } catch {}
}
$('#reminder-input').addEventListener('focus', () => {
  if ('Notification' in window && Notification.permission === 'default' && window.isSecureContext) Notification.requestPermission();
});

// ---------- Voice ----------
state.speak = localStorage.getItem('sentinel.speak') === '1';
$('#btn-speak').setAttribute('aria-pressed', state.speak);
$('#btn-speak').onclick = () => {
  state.speak = !state.speak;
  localStorage.setItem('sentinel.speak', state.speak ? '1' : '0');
  $('#btn-speak').setAttribute('aria-pressed', state.speak);
  toast(state.speak ? 'Answers will be read aloud' : 'Reading aloud is off');
};
let audioEl = null;
async function speakText(text) {
  try {
    const res = await api('/api/voice/tts', { method: 'POST', json: { text } });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Voice unavailable');
    const url = URL.createObjectURL(await res.blob());
    audioEl?.pause();
    audioEl = new Audio(url);
    audioEl.onended = () => URL.revokeObjectURL(url);
    await audioEl.play();
  } catch (err) {
    toast(`Can't speak: ${err.message}`, 4000);
  }
}

const mic = $('#mic');
let recorder = null;
let chunks = [];
let pressStart = 0;
async function startRecording() {
  if (recorder) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
    recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    chunks = [];
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    recorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      recorder = null;
      mic.classList.remove('recording');
      if (blob.size < 2000) return;
      mic.classList.add('busy');
      try {
        const form = new FormData();
        form.append('file', blob, blob.type.includes('mp4') ? 'speech.m4a' : blob.type.includes('ogg') ? 'speech.ogg' : 'speech.webm');
        const res = await api('/api/voice/stt', { method: 'POST', body: form });
        const out = await res.json();
        if (!res.ok) throw new Error(out.error);
        if (!out.text) return toast("Didn't catch that");
        input.value = out.text;
        autosize();
        send();
      } catch (err) {
        toast(`Voice: ${err.message}`, 5000);
      } finally {
        mic.classList.remove('busy');
      }
    };
    recorder.start();
    pressStart = Date.now();
    mic.classList.add('recording');
  } catch (err) {
    toast(`Microphone: ${err.message}`, 5000);
  }
}
const stopRecording = () => recorder?.state === 'recording' && recorder.stop();
// Tap to start and tap to stop, or hold to talk and release.
mic.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  if (recorder) stopRecording();
  else startRecording();
});
mic.addEventListener('pointerup', () => {
  if (recorder && Date.now() - pressStart > 600) stopRecording();
});

// ---------- Start ----------
(async () => {
  await refreshHealth();
  setInterval(pollDue, 30000);
  setInterval(() => {
    refreshHealth();
    if ($('#view-docs').classList.contains('active')) loadDocs();
  }, 15000);
  loadDocs();
  loadOverview().catch(() => {});
  if (state.conversationId) openConversation(state.conversationId).catch(() => localStorage.removeItem('sentinel.conv'));
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();


// ---------- v4: camera scan ----------
// Photos are shrunk on the phone (to about 2000 pixels) so a multi page letter uploads quickly,
// then the brain turns them into one PDF in the Inbox, reads it with OCR and files it.
const scan = { pages: [] };
async function shrink(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null);
  if (!bmp) return null;
  const k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
}
function renderScan() {
  $('#scan-tray').hidden = !scan.pages.length;
  $('#scan-pages').innerHTML = scan.pages
    .map((p, i) => `<figure><img src="${p.url}" alt="Page ${i + 1}"><figcaption>Page ${i + 1} <button class="ghost small" data-scan-remove="${i}" aria-label="Remove page ${i + 1}">✕</button></figcaption></figure>`)
    .join('');
  $('#scan-save').textContent = `Save scan (${scan.pages.length} page${scan.pages.length === 1 ? '' : 's'})`;
}
async function addScanPages(e) {
  for (const f of [...e.target.files]) {
    const blob = await shrink(f);
    if (blob) scan.pages.push({ blob, url: URL.createObjectURL(blob) });
    else toast(`Couldn't read ${f.name}`, 4000);
  }
  e.target.value = '';
  renderScan();
}
function clearScan() {
  scan.pages.forEach((p) => URL.revokeObjectURL(p.url));
  scan.pages = [];
  renderScan();
}
$('#scan-input').addEventListener('change', addScanPages);
$('#scan-more').addEventListener('change', addScanPages);
$('#scan-cancel').addEventListener('click', clearScan);
$('#scan-pages').addEventListener('click', (e) => {
  const b = e.target.closest('[data-scan-remove]');
  if (!b) return;
  const [p] = scan.pages.splice(Number(b.dataset.scanRemove), 1);
  URL.revokeObjectURL(p.url);
  renderScan();
});
$('#scan-save').addEventListener('click', async () => {
  if (!scan.pages.length) return;
  const form = new FormData();
  scan.pages.forEach((p, i) => form.append('pages', p.blob, `page${i + 1}.jpg`));
  $('#scan-save').disabled = true;
  try {
    const res = await api('/api/scan', { method: 'POST', body: form });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error);
    toast(`Saved ${out.pages} page${out.pages === 1 ? '' : 's'}. ${out.ocr ? 'Sentinel will read it and file it.' : 'Install Tesseract so Sentinel can read scans.'}`, 5000);
    clearScan();
    loadDocs();
  } catch (err) {
    toast(`Scan failed: ${err.message}`, 5000);
  } finally {
    $('#scan-save').disabled = false;
  }
});
