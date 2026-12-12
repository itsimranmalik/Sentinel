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
function render(md) {
  const lines = esc(md).split('\n');
  let html = '';
  let list = null;
  let para = [];
  let code = null;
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
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      if (code === null) {
        flushPara();
        closeList();
        code = [];
      } else {
        html += `<pre><code>${code.join('\n')}</code></pre>`;
        code = null;
      }
      continue;
    }
    if (code !== null) {
      code.push(line);
      continue;
    }
    const ul = line.match(/^\s*[-*•]\s+(.*)/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)/);
    const h = line.match(/^#{1,4}\s+(.*)/);
    if (ul || ol) {
      flushPara();
      const kind = ul ? 'ul' : 'ol';
      if (list !== kind) {
        closeList();
        html += `<${kind}>`;
        list = kind;
      }
      html += `<li>${inline((ul || ol)[1])}</li>`;
    } else if (h) {
      flushPara();
      closeList();
      html += `<h3>${inline(h[1])}</h3>`;
    } else if (!line.trim()) {
      flushPara();
      closeList();
    } else {
      closeList();
      para.push(line);
    }
  }
  if (code !== null) html += `<pre><code>${code.join('\n')}</code></pre>`;
  flushPara();
  closeList();
  return html;
}

// ---------- Tabs and drawer ----------
document.querySelectorAll('.tab').forEach((tab) =>
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => {
      t.classList.toggle('active', t === tab);
      t.setAttribute('aria-selected', t === tab);
    });
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${tab.dataset.view}`));
    if (tab.dataset.view === 'docs') loadDocs();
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
    .map((s) => `<button class="source" data-n="${s.n}"><b>${s.n}</b><span>${esc(s.label)}</span></button>`)
    .join('')}</div>`;
}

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
  if (doc) {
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
        if (event === 'meta') {
          state.conversationId = data.conversationId;
          localStorage.setItem('sentinel.conv', data.conversationId);
          sources = data.sources;
          msg._sources = sources;
          bubble.innerHTML = '<span class="thinking">THINKING</span>';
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
    // Show only the sources the answer actually cites; if it cites none, show them all.
    const cited = new Set([...answer.matchAll(/\[(\d{1,2})\]/g)].map((m) => Number(m[1])));
    const shown = cited.size ? sources.filter((s) => cited.has(s.n)) : sources;
    msg.insertAdjacentHTML('beforeend', sourceChips(shown));
    if (!answer) bubble.innerHTML = '<p class="error">No answer came back. Try again.</p>';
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
async function loadDocs() {
  try {
    const { documents } = await getJSON('/api/documents');
    state.docs = documents;
    renderDocs();
  } catch (err) {
    $('#doc-list').innerHTML = `<li class="hint error">${esc(err.message)}</li>`;
  }
}
function renderDocs() {
  const f = $('#doc-filter').value.trim().toLowerCase();
  const docs = state.docs.filter((d) => !f || d.path.toLowerCase().includes(f));
  $('#doc-list').innerHTML = docs.length
    ? docs
        .map((d) => {
          const meta = d.status === 'ready'
            ? [d.path.includes('/') ? d.path.slice(0, d.path.lastIndexOf('/')) : 'Vault', d.pages ? `${d.pages} pages` : '', `${d.chunks} passage${d.chunks === 1 ? "" : "s"}`, bytes(d.size)].filter(Boolean).join(' · ')
            : d.error || 'In the queue';
          return `<li class="doc">
            <div class="doc-main"><div class="doc-name" title="${esc(d.path)}">${esc(baseName(d.path))}</div><div class="doc-meta">${esc(meta)}</div></div>
            <span class="badge ${d.status}">${STATUS_TEXT[d.status] || d.status}</span>
            <div class="doc-actions">
              <a href="${fileUrl(d.id)}" target="_blank" rel="noopener" aria-label="Open"><svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/></svg></a>
              <button data-act="reindex" data-id="${d.id}" aria-label="Re-read"><svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/></svg></button>
              <button data-act="delete" data-id="${d.id}" aria-label="Delete"><svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg></button>
            </div>
          </li>`;
        })
        .join('')
    : `<li class="hint">${f ? 'No documents match.' : 'No documents yet. Add some above or copy them into the vault folder.'}</li>`;
}
$('#doc-filter').addEventListener('input', renderDocs);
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
    if (out.saved?.length) toast(`Added ${out.saved.length}. Indexing now.`);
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

// ---------- Start ----------
(async () => {
  await refreshHealth();
  setInterval(() => {
    refreshHealth();
    if ($('#view-docs').classList.contains('active')) loadDocs();
  }, 15000);
  loadDocs();
  if (state.conversationId) openConversation(state.conversationId).catch(() => localStorage.removeItem('sentinel.conv'));
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();
