// Inbox auto filing.
// A file that lands in the vault's Inbox folder (dropped in, uploaded in the app, or scanned with the camera)
// is read and sorted by the analyser, then renamed "YYYY-MM Title.ext" and moved into a folder for its type,
// e.g. Inbox/scan.pdf -> Bills/2026-12 British Gas bill.pdf.
// Only the vault's own Inbox is touched. Added folders are never changed. Every move is logged and can be undone.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { db, audit } from './db.js';
import { onAnalyzed } from './analyze.js';
import { VAULT, keyToAbs, makeKey } from './sources.js';

export const FOLDER_FOR_TYPE = {
  bill: 'Bills',
  'bank statement': 'Bank',
  insurance: 'Insurance',
  contract: 'Contracts',
  payslip: 'Payslips',
  tax: 'Tax',
  pension: 'Pension',
  mortgage: 'Home',
  property: 'Home',
  medical: 'Medical',
  school: 'School',
  letter: 'Letters',
  receipt: 'Receipts',
  warranty: 'Warranties',
  travel: 'Travel',
  vehicle: 'Car',
  identity: 'IDs',
  manual: 'Manuals',
  certificate: 'Certificates',
  notes: 'Notes',
  presentation: 'Documents',
  spreadsheet: 'Documents',
  email: 'Letters',
  book: 'Books',
  other: 'Other',
};

const q = {
  doc: db.prepare('SELECT * FROM documents WHERE id = ?'),
  byPath: db.prepare('SELECT id FROM documents WHERE path = ?'),
  move: db.prepare('UPDATE documents SET path = ? WHERE id = ?'),
  log: db.prepare('INSERT INTO filings (doc_id, from_path, to_path) VALUES (?, ?, ?)'),
  recent: db.prepare(`SELECT f.id, f.doc_id, f.from_path, f.to_path, f.at, f.undone, d.doc_type, d.title
    FROM filings f LEFT JOIN documents d ON d.id = f.doc_id ORDER BY f.id DESC LIMIT ?`),
  since: db.prepare(`SELECT f.to_path, d.title FROM filings f LEFT JOIN documents d ON d.id = f.doc_id
    WHERE f.undone = 0 AND f.at >= ? ORDER BY f.id`),
  get: db.prepare('SELECT * FROM filings WHERE id = ?'),
  markUndone: db.prepare('UPDATE filings SET undone = 1 WHERE id = ?'),
};

export const inInbox = (key) => key.startsWith(config.inboxFolder + '/') && !key.startsWith('@');

const cleanPart = (s) =>
  String(s || '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 60);

// "2026-12 British Gas bill.pdf" in the folder for the document's type.
export function filedKey(doc, abs) {
  const ext = path.extname(doc.path).toLowerCase();
  const folder = FOLDER_FOR_TYPE[doc.doc_type] || 'Other';
  let month = doc.issued ? doc.issued.slice(0, 7) : null;
  if (!month) {
    try {
      month = fs.statSync(abs).mtime.toISOString().slice(0, 7);
    } catch {
      month = new Date().toISOString().slice(0, 7);
    }
  }
  const title = cleanPart(doc.title) || cleanPart(path.basename(doc.path, ext)) || 'Document';
  const already = /^\d{4}-\d{2}\b/.test(title);
  return `${folder}/${already ? title : `${month} ${title}`}${ext}`;
}

function freeKey(key) {
  const ext = path.extname(key);
  const stem = key.slice(0, key.length - ext.length);
  let candidate = key;
  for (let i = 2; fs.existsSync(keyToAbs(candidate)) || q.byPath.get(candidate); i++) candidate = `${stem} (${i})${ext}`;
  return candidate;
}

// Move a vault document to a new key, keeping its index (no re-reading needed).
async function moveDoc(doc, toKey) {
  const from = keyToAbs(doc.path);
  const to = keyToAbs(toKey);
  if (!from || !to || doc.path.startsWith('@') || toKey.startsWith('@')) throw new Error('Only vault files can be moved');
  await fsp.mkdir(path.dirname(to), { recursive: true });
  // Point the index at the new name first, so the watcher sees an unchanged file rather than a new one.
  q.move.run(toKey, doc.id);
  try {
    await fsp.rename(from, to);
  } catch (err) {
    q.move.run(doc.path, doc.id);
    throw err;
  }
}

export async function fileDocument(doc) {
  if (!config.autoFile || !inInbox(doc.path)) return null;
  const fresh = q.doc.get(doc.id);
  if (!fresh || !inInbox(fresh.path)) return null;
  const abs = keyToAbs(fresh.path);
  if (!abs || !fs.existsSync(abs)) return null;
  const toKey = freeKey(filedKey(fresh, abs));
  await moveDoc(fresh, toKey);
  const info = q.log.run(fresh.id, fresh.path, toKey);
  audit('sentinel', 'filed from inbox', { from: fresh.path, to: toKey });
  console.log(`[filer] ${fresh.path} -> ${toKey}`);
  return { id: info.lastInsertRowid, from: fresh.path, to: toKey };
}

export async function undoFiling(id) {
  const f = q.get.get(id);
  if (!f) throw Object.assign(new Error('Not found'), { status: 404 });
  if (f.undone) throw Object.assign(new Error('Already undone'), { status: 400 });
  const doc = f.doc_id && q.doc.get(f.doc_id);
  if (!doc || doc.path !== f.to_path) throw Object.assign(new Error('That file has moved or gone since it was filed'), { status: 400 });
  // Back to the Inbox, but marked so it isn't filed again straight away.
  const back = freeKey(f.from_path);
  await moveDoc(doc, back);
  q.markUndone.run(id);
  db.prepare(`INSERT INTO kv (k, v) VALUES (?, '1') ON CONFLICT(k) DO UPDATE SET v = '1'`).run(`nofile:${doc.id}`);
  audit('owner', 'undid inbox filing', { from: f.to_path, to: back });
  return { path: back };
}

export const recentFilings = (n = 20) => q.recent.all(n);
export const filingsSince = (iso) => q.since.all(iso);

export function startFiler() {
  fs.mkdirSync(path.join(config.vaultDir, config.inboxFolder), { recursive: true });
  const kept = db.prepare('SELECT 1 FROM kv WHERE k = ?');
  onAnalyzed(async (doc) => {
    if (kept.get(`nofile:${doc.id}`)) return;
    await fileDocument(doc);
  });
}

export const inboxPath = () => path.join(config.vaultDir, config.inboxFolder);
export const inboxKey = (abs) => makeKey(VAULT, abs);
