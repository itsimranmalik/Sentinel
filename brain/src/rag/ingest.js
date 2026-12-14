// Keeps the index in step with the vault and every added folder.
// New or changed file -> extract -> clean -> chunk -> embed -> store -> (analyse in the background).
// Unchanged files (same hash and embedding model) are skipped. Deleted files are removed.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import chokidar from 'chokidar';
import { config, SUPPORTED_EXT } from '../config.js';
import { db, toBlob } from '../db.js';
import { embed, status as ollamaStatus, OllamaUnavailable } from '../ollama.js';
import { extractText, clean } from './extract.js';
import { chunkPages } from './chunk.js';
import { VAULT, SKIP_DIRS, listSources, keyToAbs, makeKey } from '../sources.js';

fs.mkdirSync(config.vaultDir, { recursive: true });
fs.mkdirSync(path.join(config.vaultDir, config.inboxFolder), { recursive: true });

const MAX_FILE_BYTES = 200 * 1024 * 1024;

function skipDirName(name) {
  return name.startsWith('.') || name.startsWith('@') || name.startsWith('~') || SKIP_DIRS.has(name);
}

export function isSupportedIn(source, abs) {
  const base = path.basename(abs);
  if (base.startsWith('.') || base.startsWith('~$') || base.startsWith('@')) return false; // hidden, Office temp, NAS system files
  if (!SUPPORTED_EXT.has(path.extname(abs).toLowerCase())) return false;
  const parts = path.relative(source.path, abs).split(path.sep);
  if (parts.slice(0, -1).some(skipDirName)) return false;
  // Files the Skill Forge produced are copies, so they aren't indexed twice.
  if (source.id === 0 && parts[0] === config.forgeOutputFolder) return false;
  return true;
}

async function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

const q = {
  getDoc: db.prepare('SELECT * FROM documents WHERE path = ?'),
  upsertPending: db.prepare(`INSERT INTO documents (path, status, updated_at, created_at) VALUES (?, 'pending', datetime('now'), datetime('now'))
    ON CONFLICT(path) DO UPDATE SET status = CASE WHEN status = 'ready' THEN status ELSE 'pending' END`),
  setStatus: db.prepare(`UPDATE documents SET status = ?, error = ?, updated_at = datetime('now') WHERE path = ?`),
  delChunks: db.prepare('DELETE FROM chunks WHERE doc_id = ?'),
  insChunk: db.prepare('INSERT INTO chunks (doc_id, idx, page, text, embedding) VALUES (?, ?, ?, ?, ?)'),
  finish: db.prepare(`UPDATE documents SET status = ?, error = NULL, hash = ?, size = ?, pages = ?, chunks = ?, embed_model = ?,
    facts_at = NULL, updated_at = datetime('now') WHERE id = ?`),
  delDoc: db.prepare('DELETE FROM documents WHERE path = ?'),
  docsLike: db.prepare(`SELECT path FROM documents WHERE path LIKE ? ESCAPE '\\'`),
  vaultDocs: db.prepare(`SELECT path FROM documents WHERE path NOT LIKE '@%'`),
  pendingDocs: db.prepare(`SELECT path FROM documents WHERE status IN ('pending', 'indexing')`),
};

// One file at a time keeps memory and GPU use low on modest hardware.
const queue = new Set();
let running = false;
let waitingForOllama = false;
const afterIndex = new Set();
export const onIndexed = (fn) => afterIndex.add(fn);
export const ingestState = { current: null, queued: 0, waitingForOllama: false, lastError: null };

export function enqueue(key) {
  q.upsertPending.run(key);
  queue.add(key);
  ingestState.queued = queue.size;
  void pump();
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.size) {
      const key = queue.values().next().value;
      ingestState.current = key;
      try {
        const changed = await indexFile(key);
        queue.delete(key);
        waitingForOllama = false;
        if (changed) for (const fn of afterIndex) fn(key);
      } catch (err) {
        if (err instanceof OllamaUnavailable) {
          // Laptop asleep: leave the file pending and try again later.
          waitingForOllama = true;
          q.setStatus.run('pending', 'Waiting for the laptop (Ollama) to come online', key);
          break;
        }
        queue.delete(key);
        ingestState.lastError = `${key}: ${err.message}`;
        q.setStatus.run('error', err.message.slice(0, 500), key);
        console.error(`[ingest] ${key}:`, err.message);
      }
      ingestState.queued = queue.size;
    }
  } finally {
    ingestState.current = null;
    ingestState.waitingForOllama = waitingForOllama;
    running = false;
  }
}

// Returns true when the document was (re)indexed.
async function indexFile(key) {
  const file = keyToAbs(key);
  let stat;
  try {
    if (!file) throw new Error('gone');
    stat = await fsp.stat(file);
  } catch {
    removeKey(key);
    return false;
  }
  if (stat.size > MAX_FILE_BYTES) throw new Error('File is larger than 200 MB, skipped');

  const hash = await sha256(file);
  const existing = q.getDoc.get(key);
  if (existing && existing.status === 'ready' && existing.hash === hash && existing.embed_model === config.embedModel) return false;

  q.setStatus.run('indexing', null, key);
  const pages = (await extractText(file)).map((p) => ({ page: p.page, text: clean(p.text) }));
  const chunks = chunkPages(pages);
  const doc = q.getDoc.get(key);

  if (!chunks.length) {
    db.transaction(() => {
      q.delChunks.run(doc.id);
      q.finish.run('empty', hash, stat.size, pages.length, 0, config.embedModel, doc.id);
    })();
    q.setStatus.run('empty', config.ocrEnabled ? 'No readable text found, even with OCR.' : 'No readable text found. Install Tesseract to read scanned files.', key);
    return false;
  }

  // Put the file name in front of each passage so questions that name the document match it.
  const title = path.basename(key, path.extname(key));
  const vectors = await embed(chunks.map((c) => `${title}\n${c.text}`), 'document');

  db.transaction(() => {
    q.delChunks.run(doc.id);
    chunks.forEach((c, i) => q.insChunk.run(doc.id, i, c.page, c.text, toBlob(vectors[i])));
    q.finish.run('ready', hash, stat.size, pages.filter((p) => p.page).length || null, chunks.length, config.embedModel, doc.id);
  })();
  console.log(`[ingest] indexed ${key} (${chunks.length} passages)`);
  return true;
}

function removeKey(key) {
  const info = q.delDoc.run(key); // chunks go with it (ON DELETE CASCADE + trigger)
  queue.delete(key);
  if (info.changes) console.log(`[ingest] removed ${key}`);
}

async function walk(source, dir, seen) {
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!skipDirName(e.name) && !(source.id === 0 && path.relative(source.path, p) === config.forgeOutputFolder)) await walk(source, p, seen);
    } else if (e.isFile() && isSupportedIn(source, p)) {
      seen.add(makeKey(source, p));
    }
  }
}

// Full pass over one folder (or all): index anything new or changed, drop anything that has gone.
export async function syncSource(source) {
  const seen = new Set();
  await walk(source, source.path, seen);
  const known = source.id === 0 ? q.vaultDocs.all() : q.docsLike.all(`@${source.name.replace(/[%_\\]/g, (c) => '\\' + c)}/%`);
  for (const { path: k } of known) if (!seen.has(k)) removeKey(k);
  for (const k of seen) enqueue(k);
  return seen.size;
}

export async function syncAll() {
  let n = 0;
  for (const s of listSources()) if (s.enabled) n += await syncSource(s);
  return n;
}

const watchers = new Map();
export function watchSource(source) {
  if (watchers.has(source.id)) return;
  const watcher = chokidar.watch(source.path, {
    ignoreInitial: true,
    usePolling: config.watchPolling,
    interval: config.watchIntervalMs,
    binaryInterval: config.watchIntervalMs,
    awaitWriteFinish: { stabilityThreshold: 3000, pollInterval: 500 },
    ignored: (p) => {
      const rel = path.relative(source.path, p);
      return rel && rel.split(path.sep).some((part, i, all) => (i < all.length - 1 || !path.extname(part) ? skipDirName(part) : false));
    },
  });
  const onFile = (p) => isSupportedIn(source, p) && enqueue(makeKey(source, p));
  watcher
    .on('add', onFile)
    .on('change', onFile)
    .on('unlink', (p) => isSupportedIn(source, p) && removeKey(makeKey(source, p)))
    .on('error', (err) => console.error(`[watch ${source.name}]`, err.message));
  watchers.set(source.id, watcher);
}

export async function unwatchSource(id) {
  const w = watchers.get(id);
  if (w) await w.close();
  watchers.delete(id);
}

export function startWatcher() {
  for (const s of listSources()) if (s.enabled) watchSource(s);
  // Retry pending files when the laptop wakes up, and do a full sync every 30 minutes as a safety net.
  setInterval(async () => {
    const pending = q.pendingDocs.all();
    if (!pending.length) return;
    const s = await ollamaStatus({ fresh: true });
    if (s.online) pending.forEach((d) => enqueue(d.path));
  }, 60000).unref();
  setInterval(() => syncAll().catch((e) => console.error('[sync]', e.message)), 30 * 60000).unref();
}

// Kept for older callers: the vault's own path helpers.
export const vaultPath = {
  rel: (abs) => makeKey(VAULT, abs),
  abs: (key) => keyToAbs(key),
};
