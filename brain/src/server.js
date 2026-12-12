// Sentinel brain: HTTP API + the web app. Listens only on your network (reach it over Tailscale).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import multipart from '@fastify/multipart';
import { config, SUPPORTED_EXT } from './config.js';
import { db, vecEnabled } from './db.js';
import { status as ollamaStatus } from './ollama.js';
import { syncAll, startWatcher, enqueue, ingestState, vaultPath, isSupported } from './rag/ingest.js';
import { answer } from './orchestrator.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = Fastify({ logger: { level: config.logLevel }, bodyLimit: 1024 * 1024 });

await app.register(multipart, { limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 20 } });
await app.register(fastifyStatic, { root: path.join(here, '..', 'public'), prefix: '/' });

// Optional access token, checked in constant time.
app.addHook('onRequest', async (req, reply) => {
  if (!config.accessToken || !req.url.startsWith('/api/')) return;
  const given = String(req.headers['x-sentinel-token'] || req.query?.token || '');
  const a = Buffer.from(given);
  const b = Buffer.from(config.accessToken);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return reply.code(401).send({ error: 'Access token required' });
  }
});

// ---------- Health ----------
app.get('/api/health', async () => {
  const counts = db.prepare(`SELECT status, COUNT(*) n FROM documents GROUP BY status`).all();
  const passages = db.prepare('SELECT COUNT(*) n FROM chunks').get().n;
  return {
    ok: true,
    version: '1.0.0',
    ollama: await ollamaStatus(),
    documents: Object.fromEntries(counts.map((c) => [c.status, c.n])),
    passages,
    ingest: ingestState,
    vectorSearch: vecEnabled ? 'sqlite-vec' : 'javascript',
    authRequired: Boolean(config.accessToken),
  };
});

// ---------- Documents ----------
const docById = db.prepare('SELECT * FROM documents WHERE id = ?');

app.get('/api/documents', async () => ({
  documents: db
    .prepare('SELECT id, path, status, error, pages, chunks, size, updated_at FROM documents ORDER BY path COLLATE NOCASE')
    .all(),
}));

function safeName(name) {
  const base = path.basename(String(name || 'upload')).replace(/[^\p{L}\p{N} ._()-]/gu, '_').replace(/^\.+/, '').slice(0, 150);
  return base || 'upload';
}

app.post('/api/documents', async (req, reply) => {
  const saved = [];
  const rejected = [];
  for await (const part of req.files()) {
    const name = safeName(part.filename);
    if (!SUPPORTED_EXT.has(path.extname(name).toLowerCase())) {
      part.file.resume();
      rejected.push({ name, reason: 'Unsupported file type' });
      continue;
    }
    const dir = path.join(config.vaultDir, 'Uploads');
    await fsp.mkdir(dir, { recursive: true });
    let target = path.join(dir, name);
    for (let i = 2; fs.existsSync(target); i++) {
      const ext = path.extname(name);
      target = path.join(dir, `${path.basename(name, ext)} (${i})${ext}`);
    }
    const tmp = target + '.part';
    await pipeline(part.file, fs.createWriteStream(tmp));
    if (part.file.truncated) {
      await fsp.rm(tmp, { force: true });
      rejected.push({ name, reason: `Larger than ${config.maxUploadMb} MB` });
      continue;
    }
    await fsp.rename(tmp, target);
    const relPath = vaultPath.rel(target);
    enqueue(relPath);
    saved.push(relPath);
  }
  return reply.code(saved.length ? 201 : 400).send({ saved, rejected });
});

app.get('/api/documents/:id/file', async (req, reply) => {
  const doc = docById.get(Number(req.params.id));
  if (!doc) return reply.code(404).send({ error: 'Not found' });
  const file = vaultPath.abs(doc.path);
  if (!file.startsWith(config.vaultDir + path.sep) || !fs.existsSync(file)) return reply.code(404).send({ error: 'File missing' });
  const types = { '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8', '.json': 'application/json', '.log': 'text/plain; charset=utf-8',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  reply.header('content-type', types[path.extname(file).toLowerCase()] || 'application/octet-stream');
  reply.header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`);
  reply.header('x-content-type-options', 'nosniff');
  return reply.send(fs.createReadStream(file));
});

app.delete('/api/documents/:id', async (req, reply) => {
  const doc = docById.get(Number(req.params.id));
  if (!doc) return reply.code(404).send({ error: 'Not found' });
  const file = vaultPath.abs(doc.path);
  if (file.startsWith(config.vaultDir + path.sep)) await fsp.rm(file, { force: true });
  db.prepare('DELETE FROM documents WHERE id = ?').run(doc.id);
  return { deleted: doc.path };
});

app.post('/api/documents/:id/reindex', async (req, reply) => {
  const doc = docById.get(Number(req.params.id));
  if (!doc) return reply.code(404).send({ error: 'Not found' });
  db.prepare('UPDATE documents SET hash = NULL WHERE id = ?').run(doc.id);
  enqueue(doc.path);
  return { queued: doc.path };
});

app.post('/api/reindex', async (req) => {
  if (req.query?.force === '1') db.prepare('UPDATE documents SET hash = NULL').run();
  const files = await syncAll();
  return { files };
});

// ---------- Conversations ----------
app.get('/api/conversations', async () => ({
  conversations: db.prepare('SELECT id, title, updated_at FROM conversations ORDER BY updated_at DESC LIMIT 100').all(),
}));

app.get('/api/conversations/:id', async (req, reply) => {
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(Number(req.params.id));
  if (!conv) return reply.code(404).send({ error: 'Not found' });
  const messages = db
    .prepare('SELECT id, role, content, sources, created_at FROM messages WHERE conversation_id = ? ORDER BY id')
    .all(conv.id)
    .map((m) => ({ ...m, sources: m.sources ? JSON.parse(m.sources) : [] }));
  return { conversation: conv, messages };
});

app.delete('/api/conversations/:id', async (req) => {
  db.prepare('DELETE FROM conversations WHERE id = ?').run(Number(req.params.id));
  return { ok: true };
});

// ---------- Chat (streams with server-sent events) ----------
app.post('/api/chat', async (req, reply) => {
  const message = String(req.body?.message || '').trim();
  if (!message) return reply.code(400).send({ error: 'Message is empty' });
  if (message.length > 8000) return reply.code(400).send({ error: 'Message is too long' });

  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const ctrl = new AbortController();
  res.on('close', () => ctrl.abort());
  try {
    await answer({ conversationId: Number(req.body?.conversationId) || null, message }, emit, { signal: ctrl.signal });
  } catch (err) {
    if (!ctrl.signal.aborted) {
      req.log.error(err);
      emit('error', { message: err.message });
    }
  } finally {
    res.end();
  }
});

// ---------- Start ----------
const shutdown = async () => {
  await app.close().catch(() => {});
  db.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.port, host: config.host });
const s = await ollamaStatus({ fresh: true });
app.log.info(`Vault: ${config.vaultDir} | Data: ${config.dataDir} | Vector search: ${vecEnabled ? 'sqlite-vec' : 'javascript'}`);
app.log.info(s.online ? `Ollama online at ${config.ollamaUrl}` : `Ollama NOT reachable at ${config.ollamaUrl}: ${s.error}`);
if (s.online && !s.chatModel.installed) app.log.warn(`Chat model ${config.chatModel} is not installed. On the laptop run: ollama pull ${config.chatModel}`);
if (s.online && !s.embedModel.installed) app.log.warn(`Embedding model ${config.embedModel} is not installed. On the laptop run: ollama pull ${config.embedModel}`);
startWatcher();
syncAll().then((n) => app.log.info(`Vault scan found ${n} supported files`));
export { isSupported };
