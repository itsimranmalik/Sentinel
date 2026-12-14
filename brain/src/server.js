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
import { syncAll, syncSource, startWatcher, watchSource, unwatchSource, enqueue, ingestState, vaultPath } from './rag/ingest.js';
import { listSources, addSource, removeSource, keyToAbs, isReadOnlyKey } from './sources.js';
import { startAnalyzer, analyzeState } from './analyze.js';
import { webStatus } from './skills/web.js';
import { answer } from './orchestrator.js';
import { transcribe, speak, voiceStatus, VoiceUnavailable } from './voice.js';
import { startTelegram } from './telegram.js';
import { listReminders, setReminderStatus, addReminder, parseReminder, startReminderLoop, onReminderDue } from './skills/reminders.js';
import { seedBuiltIns, listSkills, listRuns, listAudit, approveSkill, rejectSkill, disableSkill, toolboxStatus, describeResult } from './forge/index.js';
import { audit } from './db.js';
import { PDFDocument } from 'pdf-lib';
import { startFiler, recentFilings, undoFiling, inboxPath, FOLDER_FOR_TYPE } from './filer.js';
import { startDigest, sendDigest, buildDigest, latestDigest, identityDocs, digestEnabled } from './digest.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version;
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
    version: VERSION,
    ollama: await ollamaStatus(),
    documents: Object.fromEntries(counts.map((c) => [c.status, c.n])),
    passages,
    ingest: ingestState,
    vectorSearch: vecEnabled ? 'sqlite-vec' : 'javascript',
    authRequired: Boolean(config.accessToken),
    ocr: config.ocrEnabled,
    web: await webStatus(),
    analysis: { enabled: config.analyzeEnabled, ...analyzeState },
    folders: listSources().length,
    voice: await voiceStatus(),
    telegram: { enabled: Boolean(config.telegramToken), allowedChats: config.telegramAllowed.length },
    forge: await toolboxStatus(),
    pendingApprovals: db.prepare(`SELECT COUNT(*) n FROM forge_runs WHERE status = 'awaiting_approval'`).get().n,
    dueReminders: dueForApp.length,
  };
});

// ---------- Documents ----------
const docById = db.prepare('SELECT * FROM documents WHERE id = ?');

app.get('/api/documents', async () => ({
  documents: db
    .prepare('SELECT id, path, status, error, pages, chunks, size, updated_at, doc_type, summary, tags FROM documents ORDER BY path COLLATE NOCASE')
    .all()
    .map((d) => ({ ...d, tags: d.tags ? JSON.parse(d.tags) : [], readOnly: isReadOnlyKey(d.path) })),
}));

// ---------- Folders ----------
const countFor = db.prepare(`SELECT COUNT(*) n, SUM(status = 'ready') ready FROM documents WHERE path LIKE ? ESCAPE '\\'`);
const countVault = db.prepare(`SELECT COUNT(*) n, SUM(status = 'ready') ready FROM documents WHERE path NOT LIKE '@%'`);
app.get('/api/sources', async () => ({
  sources: listSources().map((s) => {
    const c = s.id === 0 ? countVault.get() : countFor.get(`@${s.name.replace(/[%_\\]/g, (x) => '\\' + x)}/%`);
    return { id: s.id, name: s.name, path: s.path, readOnly: s.readOnly, documents: c.n, ready: c.ready || 0 };
  }),
}));
app.post('/api/sources', async (req, reply) => {
  try {
    const source = addSource(req.body?.path, req.body?.name);
    watchSource(source);
    syncSource(source).then((n) => app.log.info(`Folder "${source.name}": ${n} supported files`));
    return reply.code(201).send({ source });
  } catch (err) {
    return reply.code(400).send({ error: err.message });
  }
});
app.delete('/api/sources/:id', async (req, reply) => {
  const id = Number(req.params.id);
  if (id === 0) return reply.code(400).send({ error: "The vault can't be removed" });
  try {
    await unwatchSource(id);
    return removeSource(id);
  } catch (err) {
    return reply.code(400).send({ error: err.message });
  }
});

// ---------- Overview ----------
app.get('/api/overview', async () => {
  const upcoming = db
    .prepare(
      `SELECT dd.id, dd.label, dd.date, dd.kind, dd.reminder_id, d.id AS doc_id, d.path, d.doc_type
       FROM doc_dates dd JOIN documents d ON d.id = dd.doc_id
       WHERE dd.dismissed = 0 AND dd.date >= date('now', '-14 days') AND dd.date <= date('now', '+180 days')
         AND NOT (d.doc_type = 'identity' AND dd.kind = 'expiry')
       ORDER BY dd.date LIMIT 60`,
    )
    .all();
  const types = db.prepare(`SELECT COALESCE(doc_type, 'not yet sorted') AS type, COUNT(*) n FROM documents WHERE status = 'ready' GROUP BY 1 ORDER BY n DESC`).all();
  const recent = db
    .prepare(`SELECT id, path, doc_type, summary, updated_at FROM documents WHERE status = 'ready' ORDER BY updated_at DESC LIMIT 8`)
    .all();
  const totals = db.prepare(`SELECT COUNT(*) n, SUM(status = 'ready') ready, SUM(chunks) passages FROM documents`).get();
  const inbox = db.prepare(`SELECT COUNT(*) n FROM documents WHERE path LIKE ? ESCAPE '\\' AND facts_at IS NULL AND status IN ('pending', 'indexing', 'ready')`).get(config.inboxFolder.replace(/[%_\\]/g, (c) => '\\' + c) + '/%').n;
  return {
    upcoming, types, recent, totals,
    analysis: { enabled: config.analyzeEnabled, ...analyzeState },
    ids: identityDocs(),
    idWarnDays: config.idWarnDays,
    digest: { enabled: digestEnabled(), time: config.digestTime, telegram: Boolean(config.telegramToken && config.telegramAllowed.length), latest: latestDigest() },
    filing: { enabled: config.autoFile && config.analyzeEnabled, folder: config.inboxFolder, waiting: inbox, recent: recentFilings(8) },
    duplicates: duplicateGroups().length,
  };
});

const dateRow = db.prepare('SELECT dd.*, d.path, d.doc_type, d.title FROM doc_dates dd JOIN documents d ON d.id = dd.doc_id WHERE dd.id = ?');
app.post('/api/dates/:id/remind', async (req, reply) => {
  const d = dateRow.get(Number(req.params.id));
  if (!d) return reply.code(404).send({ error: 'Not found' });
  // IDs take months to renew, so their reminder comes much earlier.
  const lead = d.doc_type === 'identity' && d.kind === 'expiry' ? config.idWarnDays : ({ renewal: 14, expiry: 30, due: 3, appointment: 1 }[d.kind] ?? 7);
  const when = new Date(`${d.date}T09:00:00`);
  const target = new Date(when);
  target.setDate(target.getDate() - lead);
  const now = new Date();
  // Already inside the warning window: remind tomorrow morning (or within the hour if it's tomorrow).
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  let due = target > now ? target : when > now ? (tomorrow < when ? tomorrow : new Date(now.getTime() + 3600000)) : null;
  if (!due) return reply.code(400).send({ error: 'That date has already passed' });
  const fmt = new Date(`${d.date}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const r = addReminder({ text: `${d.label} on ${fmt} (${d.title || path.basename(d.path)})`, due }, 'app');
  db.prepare('UPDATE doc_dates SET reminder_id = ? WHERE id = ?').run(r.id, d.id);
  return r;
});
app.post('/api/dates/:id/dismiss', async (req) => {
  db.prepare('UPDATE doc_dates SET dismissed = 1 WHERE id = ?').run(Number(req.params.id));
  return { ok: true };
});
app.post('/api/documents/:id/reanalyze', async (req) => {
  db.prepare('UPDATE documents SET facts_at = NULL WHERE id = ?').run(Number(req.params.id));
  return { ok: true };
});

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
    // With auto filing on, uploads go through the Inbox and are filed by type.
    const dir = config.autoFile && config.analyzeEnabled ? inboxPath() : path.join(config.vaultDir, 'Uploads');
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
  const file = keyToAbs(doc.path);
  if (!file || !fs.existsSync(file)) return reply.code(404).send({ error: 'File missing' });
  const types = { '.html': 'text/plain; charset=utf-8', '.htm': 'text/plain; charset=utf-8', '.eml': 'text/plain; charset=utf-8', '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8', '.json': 'application/json', '.log': 'text/plain; charset=utf-8',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  reply.header('content-type', types[path.extname(file).toLowerCase()] || 'application/octet-stream');
  reply.header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`);
  reply.header('x-content-type-options', 'nosniff');
  return reply.send(fs.createReadStream(file));
});

app.delete('/api/documents/:id', async (req, reply) => {
  const doc = docById.get(Number(req.params.id));
  if (!doc) return reply.code(404).send({ error: 'Not found' });
  if (isReadOnlyKey(doc.path)) return reply.code(400).send({ error: 'Sentinel never deletes files in your added folders. Delete it there yourself, or remove the whole folder from Sentinel.' });
  const file = keyToAbs(doc.path);
  if (file) await fsp.rm(file, { force: true });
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

// ---------- v4: Inbox filing, digest, duplicates, camera scans ----------
app.get('/api/filings', async () => ({ filings: recentFilings(50), folders: FOLDER_FOR_TYPE }));
app.post('/api/filings/:id/undo', async (req, reply) => {
  try {
    return await undoFiling(Number(req.params.id));
  } catch (err) {
    return reply.code(err.status || 500).send({ error: err.message });
  }
});

app.get('/api/digest', async (req) => (req.query?.preview === '1' ? buildDigest() : { latest: latestDigest() }));
app.post('/api/digest/send', async () => {
  const d = await sendDigest({ reason: 'manual' });
  return { text: d.text, telegram: d.telegram };
});

function duplicateGroups() {
  return db
    .prepare(
      `SELECT hash, json_group_array(json_object('id', id, 'path', path, 'size', size)) AS docs
       FROM documents WHERE hash IS NOT NULL AND status IN ('ready', 'empty') GROUP BY hash HAVING COUNT(*) > 1 ORDER BY MAX(size) DESC`,
    )
    .all()
    .map((g) => ({ hash: g.hash, docs: JSON.parse(g.docs).map((d) => ({ ...d, readOnly: isReadOnlyKey(d.path) })) }));
}
app.get('/api/duplicates', async () => ({ groups: duplicateGroups() }));

// Photos of a letter, taken in the app, become one PDF in the Inbox. OCR reads it and it's filed like any other.
const SCAN_TYPES = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png' };
app.post('/api/scan', async (req, reply) => {
  const pdf = await PDFDocument.create();
  let pages = 0;
  for await (const part of req.files()) {
    const kind = SCAN_TYPES[part.mimetype];
    let buf;
    try {
      buf = await part.toBuffer();
    } catch {
      continue; // too large
    }
    if (!kind) continue;
    try {
      const img = kind === 'png' ? await pdf.embedPng(buf) : await pdf.embedJpg(buf);
      // A4 width, keeping the photo's shape.
      const w = 595;
      const h = Math.round((img.height / img.width) * w);
      pdf.addPage([w, h]).drawImage(img, { x: 0, y: 0, width: w, height: h });
      pages++;
    } catch {}
  }
  if (!pages) return reply.code(400).send({ error: 'No photos received. Use JPEG or PNG.' });
  pdf.setTitle('Scan');
  pdf.setProducer('Sentinel');
  const dir = inboxPath();
  await fsp.mkdir(dir, { recursive: true });
  const stamp = new Date().toLocaleString('sv-SE', { timeZone: config.timezone }).slice(0, 16).replace(' ', ' at ').replace(':', '.');
  let target = path.join(dir, `Scan ${stamp}.pdf`);
  for (let i = 2; fs.existsSync(target); i++) target = path.join(dir, `Scan ${stamp} (${i}).pdf`);
  await fsp.writeFile(target + '.part', await pdf.save());
  await fsp.rename(target + '.part', target);
  const key = vaultPath.rel(target);
  enqueue(key);
  audit('owner', 'camera scan', { path: key, pages });
  return reply.code(201).send({ saved: key, pages, ocr: config.ocrEnabled });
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
  const file = rel ? keyToAbs(rel) : null;
  if (!file || !fs.existsSync(file)) return reply.code(404).send({ error: 'Not found' });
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
  try {
    fs.rmSync(path.join(config.dataDir, 'sentinel.pid'), { force: true });
  } catch {}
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
// Note which process is running and when it started, so Start-Sentinel can restart it after an update.
try {
  fs.writeFileSync(path.join(config.dataDir, 'sentinel.pid'), String(process.pid));
} catch {}
startWatcher();
startAnalyzer();
fs.mkdirSync(config.forgeJobsDir, { recursive: true });
seedBuiltIns();
startReminderLoop();
startTelegram(app.log);
startFiler();
startDigest();
audit('sentinel', 'started', { version: VERSION });
syncAll().then((n) => app.log.info(`Vault scan found ${n} supported files`));
