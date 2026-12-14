// SQLite storage: documents, chunks (with embeddings), keyword index, conversations.
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { config } from './config.js';

fs.mkdirSync(config.dataDir, { recursive: true });

export const db = new Database(path.join(config.dataDir, 'sentinel.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

// sqlite-vec gives fast vector distance inside SQLite. If it can't load on this CPU,
// Sentinel falls back to computing distances in JavaScript (slower, same results).
export let vecEnabled = false;
try {
  sqliteVec.load(db);
  db.prepare('select vec_version()').get();
  vecEnabled = true;
} catch (err) {
  console.warn('[db] sqlite-vec not available, using JavaScript vector search:', err.message);
}

db.exec(`
CREATE TABLE IF NOT EXISTS documents (
  id          INTEGER PRIMARY KEY,
  path        TEXT NOT NULL UNIQUE,       -- relative to the vault
  hash        TEXT,
  size        INTEGER,
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | indexing | ready | error | empty
  error       TEXT,
  pages       INTEGER,
  chunks      INTEGER DEFAULT 0,
  embed_model TEXT,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chunks (
  id        INTEGER PRIMARY KEY,
  doc_id    INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  idx       INTEGER NOT NULL,
  page      INTEGER,
  text      TEXT NOT NULL,
  embedding BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(doc_id);

-- Keyword index, used when the laptop is asleep and as a boost for exact terms.
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(text, content='chunks', content_rowid='id', tokenize='porter unicode61');
CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

CREATE TABLE IF NOT EXISTS conversations (
  id         INTEGER PRIMARY KEY,
  title      TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id              INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role            TEXT NOT NULL,   -- user | assistant
  content         TEXT NOT NULL,
  sources         TEXT,            -- JSON list of cited passages
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS messages_conv ON messages(conversation_id, id);
`);

// Phase 2+ tables
db.exec(`
CREATE TABLE IF NOT EXISTS reminders (
  id         INTEGER PRIMARY KEY,
  text       TEXT NOT NULL,
  due_at     TEXT NOT NULL,              -- ISO time, UTC
  source     TEXT,                       -- app | telegram
  status     TEXT NOT NULL DEFAULT 'pending', -- pending | sent | done | cancelled
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS reminders_due ON reminders(status, due_at);

CREATE TABLE IF NOT EXISTS forge_skills (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT NOT NULL,
  recipe      TEXT NOT NULL,             -- JSON: { output_ext, steps: [{ tool, args }] }
  research    TEXT,                      -- JSON: web pages used as reference
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected | disabled
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  approved_at TEXT
);

CREATE TABLE IF NOT EXISTS forge_runs (
  id          INTEGER PRIMARY KEY,
  skill_id    INTEGER NOT NULL REFERENCES forge_skills(id) ON DELETE CASCADE,
  request     TEXT,
  inputs      TEXT NOT NULL,             -- JSON list of vault paths
  status      TEXT NOT NULL DEFAULT 'awaiting_approval', -- awaiting_approval | running | done | failed | rejected
  outputs     TEXT,                      -- JSON list of vault paths
  log         TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  id      INTEGER PRIMARY KEY,
  at      TEXT NOT NULL DEFAULT (datetime('now')),
  actor   TEXT NOT NULL,                 -- owner | sentinel | sandbox
  action  TEXT NOT NULL,
  detail  TEXT
);
`);

// Columns added after v1. ALTER TABLE fails harmlessly if the column already exists.
db.exec(`
CREATE TABLE IF NOT EXISTS doc_dates (
  id          INTEGER PRIMARY KEY,
  doc_id      INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  label       TEXT NOT NULL,
  date        TEXT NOT NULL,             -- YYYY-MM-DD
  kind        TEXT,                      -- renewal | expiry | due | appointment | other
  reminder_id INTEGER,
  dismissed   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS doc_dates_date ON doc_dates(date);
`);
for (const sql of [
  'ALTER TABLE messages ADD COLUMN extra TEXT',
  'ALTER TABLE documents ADD COLUMN doc_type TEXT',
  'ALTER TABLE documents ADD COLUMN summary TEXT',
  'ALTER TABLE documents ADD COLUMN tags TEXT',
  'ALTER TABLE documents ADD COLUMN facts_at TEXT',
  'ALTER TABLE documents ADD COLUMN title TEXT',
  'ALTER TABLE documents ADD COLUMN issued TEXT',
  'ALTER TABLE documents ADD COLUMN created_at TEXT',
]) {
  try {
    db.exec(sql);
  } catch {}
}

// v4: small settings store, the Inbox filing log and the morning digests.
db.exec(`
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS filings (
  id        INTEGER PRIMARY KEY,
  doc_id    INTEGER,
  from_path TEXT NOT NULL,
  to_path   TEXT NOT NULL,
  at        TEXT NOT NULL DEFAULT (datetime('now')),
  undone    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS digests (
  id    INTEGER PRIMARY KEY,
  day   TEXT NOT NULL,
  text  TEXT NOT NULL,
  data  TEXT,
  at    TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
db.exec(`UPDATE documents SET created_at = updated_at WHERE created_at IS NULL`);
const kvGet = db.prepare('SELECT v FROM kv WHERE k = ?');
const kvSet = db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
export const kv = { get: (k) => kvGet.get(k)?.v ?? null, set: (k, v) => kvSet.run(k, String(v)) };

export function audit(actor, action, detail) {
  db.prepare('INSERT INTO audit_log (actor, action, detail) VALUES (?, ?, ?)').run(actor, action, detail == null ? null : typeof detail === 'string' ? detail : JSON.stringify(detail));
}

export const toBlob = (vec) => Buffer.from(new Float32Array(vec).buffer);
export const fromBlob = (buf) => new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
