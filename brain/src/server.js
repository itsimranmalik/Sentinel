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
import { syncAll, startWatcher, enqueue, ingestState, vaultPath } from './rag/ingest.js';
import { answer } from './orchestrator.js';
import { transcribe, speak, voiceStatus, VoiceUnavailable } from './voice.js';
import { startTelegram } from './telegram.js';
import { listReminders, setReminderStatus, addReminder, parseReminder, startReminderLoop, onReminderDue } from './skills/reminders.js';
import { seedBuiltIns, listSkills, listRuns, listAudit, approveSkill, rejectSkill, disableSkill, toolboxStatus, describeResult } from './forge/index.js';
import { audit } from './db.js';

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
    version: '2.0.0',
    ollama: await ollamaStatus(),
    documents: Object.fromEntries(counts.map((c) => [c.status, c.n])),
    passages,
    ingest: ingestState,
    vectorSearch: vecEnabled ? 'sqlite-vec' : 'javascript',
    authRequired: Boolean(config.accessToken),
    ocr: config.ocrEnabled,
    web: config.webEnabled ? await searxngStatus() : { enabled: false },
    voice: await voiceStatus(),
    telegram: { enabled: Boolean(config.telegramToken), allowedChats: config.telegramAllowed.length },
    forge: await toolboxStatus(),
    pendingApprovals: db.prepare(`SELECT COUNT(*) n FROM forge_runs WHERE status = 'awaiting_approval'`).get().n,
    dueReminders: dueForApp.length,
  };
});

async function searxngStatus() {
  try {
    const res = await fetch(`${config.searxngUrl}/healthz`, { signal: AbortSignal.timeout(3000) });
    return { enabled: true, online: res.ok };
  } catch (err) {
    return { enabled: true, online: false, error: err.cause?.code || err.message };
  }
}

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
    .prepare('SELECT id, role, content, sources, extra, created_at FROM messages WHERE conversation_id = ? ORDER BY id')
    .all(conv.id)
    .map((m) => ({ ...m, sources: m.sources ? JSON.parse(m.sources) : [], extra: m.extra ? JSON.parse(m.extra) : null }));
  return { conversation: conv, messages };
});

app.delete('/api/conversations/:id', async (req) => {
  db.prepare('DELETE FROM conversations WHERE id = ?').run(Number(req.params.id));
  return { ok: true };
});

// ---------- Voice ----------
app.post('/api/voice/stt', async (req, reply) => {
  const file = await req.file();
  if (!file) return reply.code(400).send({ error: 'No audio' });
  try {
    const buf = await file.toBuffer();
    return { text: await transcribe(buf, file.filename || 'audio.webm', file.mimetype) };
  } catch (err) {
    return reply.code(err instanceof VoiceUnavailable ? 503 : 500).send({ error: err.message });
  }
});

app.post('/api/voice/tts', async (req, reply) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return reply.code(400).send({ error: 'No text' });
  try {
    const wav = await speak(text);
    return reply.header('content-type', 'audio/wav').send(wav);
  } catch (err) {
    return reply.code(err instanceof VoiceUnavailable ? 503 : 500).send({ error: err.message });
  }
});

// ---------- Reminders ----------
// Reminders that fall due while the app is open are shown there too.
const dueForApp = [];
onReminderDue((r) => {
  dueForApp.push(r);
  if (dueForApp.length > 50) dueForApp.shift();
});
app.get('/api/reminders', async () => ({ reminders: listReminders() }));
app.get('/api/reminders/due', async () => ({ due: dueForApp.splice(0) }));
app.post('/api/reminders', async (req, reply) => {
  const parsed = parseReminder(String(req.body?.text || ''));
  if (!parsed) return reply.code(400).send({ error: "Couldn't find a future time in that" });
  return addReminder(parsed, 'app');
});
app.post('/api/reminders/:id/:action', async (req, reply) => {
  const status = { done: 'done', cancel: 'cancelled' }[req.params.action];
  if (!status) return reply.code(400).send({ error: 'Unknown action' });
  setReminderStatus(Number(req.params.id), status);
  return { ok: true };
});

// ---------- Skill Forge ----------
app.get('/api/forge/skills', async () => ({ skills: listSkills() }));
app.get('/api/forge/runs', async () => ({ runs: listRuns() }));
app.get('/api/forge/audit', async () => ({ audit: listAudit() }));
app.post('/api/forge/skills/:id/approve', async (req, reply) => {
  try {
    const results = await approveSkill(Number(req.params.id));
    return { ok: true, results: results.map((r) => ({ ...r, message: describeResult(r, r.skillName) })) };
  } catch (err) {
    return reply.code(400).send({ error: err.message });
  }
});
app.post('/api/forge/skills/:id/reject', async (req, reply) => {
  try {
    rejectSkill(Number(req.params.id));
    return { ok: true };
  } catch (err) {
    return reply.code(400).send({ error: err.message });
  }
});
app.post('/api/forge/skills/:id/disable', async (req, reply) => {
  try {
    disableSkill(Number(req.params.id));
    return { ok: true };
  } catch (err) {
    return reply.code(400).send({ error: err.message });
  }
});
app.get('/api/vault-file', async (req, reply) => {
  // Opens a file by its vault path (used for Forge outputs, which aren't indexed).
  const rel = String(req.query?.path || '');
  const file = vaultPath.abs(rel);
  if (!rel || !file.startsWith(config.vaultDir + path.sep) || !fs.existsSync(file)) return reply.code(404).send({ error: 'Not found' });
  reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`);
  reply.header('content-type', 'application/octet-stream');
  return reply.send(fs.createReadStream(file));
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
fs.mkdirSync(config.forgeJobsDir, { recursive: true });
seedBuiltIns();
startReminderLoop();
startTelegram(app.log);
audit('sentinel', 'started', { version: '2.0.0' });
syncAll().then((n) => app.log.info(`Vault scan found ${n} supported files`));
