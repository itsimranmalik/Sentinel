// Client for Ollama on the laptop. Nothing here talks to any other service.
import { config } from './config.js';

export class OllamaUnavailable extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'OllamaUnavailable';
  }
}

export class Preempted extends Error {
  constructor() {
    super('Background work paused for a foreground request');
    this.name = 'Preempted';
  }
}

// Background work (sorting documents) gives way at once to anything the owner is waiting for.
let bg = null;
export async function background(fn) {
  const ctrl = new AbortController();
  bg = ctrl;
  try {
    return await fn(ctrl.signal);
  } finally {
    if (bg === ctrl) bg = null;
  }
}
function preempt() {
  if (bg) {
    bg.abort(new Preempted());
    bg = null;
  }
}

// Qwen3 and similar models "think out loud" first; Sentinel wants the answer only.
const thinks = () => /qwen3|deepseek-r1|gpt-oss|magistral/i.test(config.chatModel);

async function call(pathname, body, { timeoutMs = config.ollamaTimeoutMs, signal } = {}) {
  if (body && pathname === '/api/chat' && thinks()) body = { ...body, think: false };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
  const onAbort = () => ctrl.abort(signal.reason);
  signal?.addEventListener('abort', onAbort);
  try {
    const res = await fetch(config.ollamaUrl + pathname, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Ollama ${pathname} returned ${res.status}: ${text.slice(0, 300)}`);
    }
    return res;
  } catch (err) {
    if (signal?.aborted && signal.reason instanceof Preempted) throw signal.reason;
    if (err.name === 'AbortError' || err.cause?.code || /fetch failed|timeout|ECONN|EHOSTUNREACH/i.test(String(err.message))) {
      throw new OllamaUnavailable(`Can't reach Ollama at ${config.ollamaUrl} (${err.cause?.code || err.message})`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// Status check used by /api/health and before indexing.
let last = { at: 0, value: null };
export async function status({ fresh = false } = {}) {
  if (!fresh && Date.now() - last.at < 10000 && last.value) return last.value;
  let value;
  try {
    const res = await call('/api/tags', null, { timeoutMs: 4000 });
    const tags = await res.json();
    const names = (tags.models || []).map((m) => m.name);
    const has = (want) => names.some((n) => n === want || n === `${want}:latest` || n.split(':')[0] === want);
    value = {
      online: true,
      models: names,
      chatModel: { name: config.chatModel, installed: has(config.chatModel) },
      embedModel: { name: config.embedModel, installed: has(config.embedModel) },
    };
  } catch (err) {
    value = { online: false, error: err.message, chatModel: { name: config.chatModel }, embedModel: { name: config.embedModel } };
  }
  last = { at: Date.now(), value };
  return value;
}

// nomic-embed-text works best with task prefixes. Other models ignore them harmlessly.
const isNomic = () => config.embedModel.startsWith('nomic-embed');
const prefix = (kind, text) => (isNomic() ? `${kind === 'query' ? 'search_query' : 'search_document'}: ${text}` : text);

export async function embed(texts, kind = 'document') {
  preempt();
  const out = [];
  const batchSize = 16;
  for (let i = 0; i < texts.length; i += batchSize) {
    const input = texts.slice(i, i + batchSize).map((t) => prefix(kind, t));
    const res = await call('/api/embed', { model: config.embedModel, input, truncate: true });
    const json = await res.json();
    if (!Array.isArray(json.embeddings) || json.embeddings.length !== input.length) {
      throw new Error('Ollama returned an unexpected embedding response');
    }
    out.push(...json.embeddings);
  }
  return out;
}

// Streams the answer token by token. onToken is called for each piece of text.
export async function chatStream(messages, onToken, { signal } = {}) {
  preempt();
  const res = await call(
    '/api/chat',
    { model: config.chatModel, messages, stream: true, options: { temperature: 0.2, num_ctx: config.numCtx } },
    { signal, timeoutMs: config.ollamaTimeoutMs * 5 },
  );
  const decoder = new TextDecoder();
  let buf = '';
  let full = '';
  let inThink = false;
  for await (const part of res.body) {
    buf += decoder.decode(part, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.error) throw new Error(`Ollama: ${msg.error}`);
      let piece = msg.message?.content || '';
      // Older Ollama versions ignore think:false and send <think>...</think> first: drop it.
      if (inThink || piece.includes('<think>')) {
        const combined = (inThink ? '<think>' : '') + piece;
        const end = combined.indexOf('</think>');
        if (end === -1) {
          inThink = true;
          continue;
        }
        inThink = false;
        piece = combined.slice(end + 8);
      }
      if (!full) piece = piece.replace(/^\s+/, ''); // no blank lines before the answer
      if (piece) {
        full += piece;
        onToken(piece);
      }
    }
  }
  return full;
}

// One shot JSON answer, used for routing and for drafting forge recipes.
export async function chatJSON(messages, { timeoutMs = 60000, signal, numCtx = config.numCtx } = {}) {
  if (!signal) preempt();
  const res = await call('/api/chat', { model: config.chatModel, messages, stream: false, format: 'json', options: { temperature: 0, num_ctx: numCtx } }, { timeoutMs, signal });
  const json = await res.json();
  const text = (json.message?.content || '{}').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error('Model did not return valid JSON');
  }
}
