// Watches the vault folder and keeps the index in step with it.
// New or changed file -> extract -> clean -> chunk -> embed -> store.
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

fs.mkdirSync(config.vaultDir, { recursive: true });

const rel = (abs) => path.relative(config.vaultDir, abs).split(path.sep).join('/');
const abs = (relPath) => path.join(config.vaultDir, ...relPath.split('/'));

export function isSupported(file) {
  const base = path.basename(file);
  if (base.startsWith('.') || base.startsWith('~$') || base.startsWith('@')) return false; // hidden, Office temp, NAS system folders
  // Files the Skill Forge produced are copies of vault files, so they aren't indexed twice.
  const relPath = path.isAbsolute(file) ? rel(file) : file;
  if (relPath.split('/')[0] === config.forgeOutputFolder) return false;
  return SUPPORTED_EXT.has(path.extname(file).toLowerCase());
}

async function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

const q = {
  getDoc: db.prepare('SELECT * FROM documents WHERE path = ?'),
  upsertPending: db.prepare(`INSERT INTO documents (path, status, updated_at) VALUES (?, 'pending', datetime('now'))
    ON CONFLICT(path) DO UPDATE SET status = CASE WHEN status = 'ready' THEN status ELSE 'pending' END`),
  setStatus: db.prepare(`UPDATE documents SET status = ?, error = ?, updated_at = datetime('now') WHERE path = ?`),
  delChunks: db.prepare('DELETE FROM chunks WHERE doc_id = ?'),
  insChunk: db.prepare('INSERT INTO chunks (doc_id, idx, page, text, embedding) VALUES (?, ?, ?, ?, ?)'),
  finish: db.prepare(`UPDATE documents SET status = ?, error = NULL, hash = ?, size = ?, pages = ?, chunks = ?, embed_model = ?,
    updated_at = datetime('now') WHERE id = ?`),
  delDoc: db.prepare('DELETE FROM documents WHERE path = ?'),
  allDocs: db.prepare('SELECT path FROM documents'),
  pendingDocs: db.prepare(`SELECT path FROM documents WHERE status IN ('pending', 'indexing')`),
};

// One file at a time keeps memory and GPU use low on modest hardware.
const queue = new Set();
let running = false;
let waitingForOllama = false;
export const ingestState = { current: null, queued: 0, waitingForOllama: false, lastError: null };

export function enqueue(relPath) {
  q.upsertPending.run(relPath);
  queue.add(relPath);
  ingestState.queued = queue.size;
  void pump();
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.size) {
      const relPath = queue.values().next().value;
      ingestState.current = relPath;
      try {
        await indexFile(relPath);
        queue.delete(relPath);
        waitingForOllama = false;
      } catch (err) {
        if (err instanceof OllamaUnavailable) {
          // Laptop asleep: leave the file pending and try again later.
          waitingForOllama = true;
          q.setStatus.run('pending', 'Waiting for the laptop (Ollama) to come online', relPath);
          break;
        }
        queue.delete(relPath);
        ingestState.lastError = `${relPath}: ${err.message}`;
        q.setStatus.run('error', err.message.slice(0, 500), relPath);
        console.error(`[ingest] ${relPath}:`, err.message);
      }
      ingestState.queued = queue.size;
    }
  } finally {
    ingestState.current = null;
    ingestState.waitingForOllama = waitingForOllama;
    running = false;
  }
}

async function indexFile(relPath) {
  const file = abs(relPath);
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    removeFile(relPath);
    return;
  }
  if (stat.size > config.maxUploadMb * 1024 * 1024 * 2) throw new Error(`File is larger than ${config.maxUploadMb * 2} MB, skipped`);

  const hash = await sha256(file);
  const existing = q.getDoc.get(relPath);
  if (existing && existing.status === 'ready' && existing.hash === hash && existing.embed_model === config.embedModel) return;

  q.setStatus.run('indexing', null, relPath);
  const pages = (await extractText(file)).map((p) => ({ page: p.page, text: clean(p.text) }));
  const chunks = chunkPages(pages);
  const doc = q.getDoc.get(relPath);

  if (!chunks.length) {
    db.transaction(() => {
      q.delChunks.run(doc.id);
      q.finish.run('empty', hash, stat.size, pages.length, 0, config.embedModel, doc.id);
    })();
    q.setStatus.run('empty', config.ocrEnabled ? 'No readable text found, even with OCR.' : 'No readable text found. Turn on OCR_ENABLED to read scanned files.', relPath);
    return;
  }

  // Put the file name in front of each passage so questions that name the document match it.
  const title = path.basename(relPath, path.extname(relPath));
  const vectors = await embed(chunks.map((c) => `${title}\n${c.text}`), 'document');

  db.transaction(() => {
    q.delChunks.run(doc.id);
    chunks.forEach((c, i) => q.insChunk.run(doc.id, i, c.page, c.text, toBlob(vectors[i])));
    q.finish.run('ready', hash, stat.size, pages.filter((p) => p.page).length || null, chunks.length, config.embedModel, doc.id);
  })();
  console.log(`[ingest] indexed ${relPath} (${chunks.length} passages)`);
}

function removeFile(relPath) {
  const info = q.delDoc.run(relPath); // chunks go with it (ON DELETE CASCADE + trigger)
  queue.delete(relPath);
  if (info.changes) console.log(`[ingest] removed ${relPath}`);
}

// Full pass: index anything new or changed, drop anything that has gone.
export async function syncAll() {
  const seen = new Set();
  const walk = async (dir) => {
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith('.') && !e.name.startsWith('@') && e.name !== '#recycle' && rel(p) !== config.forgeOutputFolder) await walk(p);
      } else if (e.isFile() && isSupported(p)) {
        seen.add(rel(p));
      }
    }
  };
  await walk(config.vaultDir);
  for (const { path: p } of q.allDocs.all()) if (!seen.has(p)) removeFile(p);
  for (const p of seen) enqueue(p);
  return seen.size;
}

export function startWatcher() {
  const watcher = chokidar.watch(config.vaultDir, {
    ignoreInitial: true,
    usePolling: config.watchPolling,
    interval: config.watchIntervalMs,
    binaryInterval: config.watchIntervalMs,
    awaitWriteFinish: { stabilityThreshold: 3000, pollInterval: 500 },
    ignored: (p) => /(^|[\\/])(\.|@|#recycle|~\$)/.test(path.relative(config.vaultDir, p)),
  });
  watcher
    .on('add', (p) => isSupported(p) && enqueue(rel(p)))
    .on('change', (p) => isSupported(p) && enqueue(rel(p)))
    .on('unlink', (p) => isSupported(p) && removeFile(rel(p)))
    .on('error', (err) => console.error('[watch]', err.message));

  // Retry pending files when the laptop wakes up, and do a full sync every 30 minutes as a safety net.
  setInterval(async () => {
    const pending = q.pendingDocs.all();
    if (!pending.length) return;
    const s = await ollamaStatus({ fresh: true });
    if (s.online) pending.forEach((d) => enqueue(d.path));
  }, 60000).unref();
  setInterval(() => syncAll().catch((e) => console.error('[sync]', e.message)), 30 * 60000).unref();
  return watcher;
}

export const vaultPath = { rel, abs };
