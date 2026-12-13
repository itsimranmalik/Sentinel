// Folders Sentinel reads. The vault is always there; you can add more folders from the app.
// Added folders are READ ONLY: Sentinel indexes them but never changes, moves or deletes their files.
//
// Every document has a key:
//   vault files:        "Bills/Council tax.pdf"           (relative to the vault)
//   added folder files: "@Documents/Bills/Council tax.pdf" ("@" + folder name + relative path)
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { db, audit } from './db.js';

db.exec(`
CREATE TABLE IF NOT EXISTS sources (
  id       INTEGER PRIMARY KEY,
  name     TEXT NOT NULL UNIQUE,
  path     TEXT NOT NULL UNIQUE,
  enabled  INTEGER NOT NULL DEFAULT 1,
  added_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

const q = {
  all: db.prepare('SELECT * FROM sources ORDER BY name COLLATE NOCASE'),
  byName: db.prepare('SELECT * FROM sources WHERE name = ?'),
  byPath: db.prepare('SELECT * FROM sources WHERE path = ?'),
  add: db.prepare('INSERT INTO sources (name, path) VALUES (?, ?)'),
  del: db.prepare('DELETE FROM sources WHERE id = ?'),
  byId: db.prepare('SELECT * FROM sources WHERE id = ?'),
};

export const VAULT = { id: 0, name: 'Vault', path: config.vaultDir, enabled: 1, readOnly: false };

// Folders that are never worth reading (system, code dependencies, recycle bins).
export const SKIP_DIRS = new Set(['node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information', '#recycle', '@eaDir', '__pycache__', '.venv', 'AppData', '.cache', '.Trash']);

export function listSources() {
  return [VAULT, ...q.all.all().map((s) => ({ ...s, readOnly: true }))];
}

export function sourceOfKey(key) {
  if (!key.startsWith('@')) return { source: VAULT, rel: key };
  const slash = key.indexOf('/');
  const name = key.slice(1, slash);
  const source = q.byName.get(name);
  return source ? { source: { ...source, readOnly: true }, rel: key.slice(slash + 1) } : { source: null, rel: key.slice(slash + 1) };
}

export function keyToAbs(key) {
  const { source, rel } = sourceOfKey(key);
  if (!source) return null;
  const abs = path.resolve(source.path, ...rel.split('/'));
  const root = path.resolve(source.path);
  return abs === root || abs.startsWith(root + path.sep) ? abs : null; // never outside its folder
}

export function makeKey(source, abs) {
  const rel = path.relative(source.path, abs).split(path.sep).join('/');
  return source.id === 0 ? rel : `@${source.name}/${rel}`;
}

export const isReadOnlyKey = (key) => key.startsWith('@');

function uniqueName(base) {
  let name = base.replace(/[@/\\]/g, ' ').trim().slice(0, 60) || 'Folder';
  if (name.toLowerCase() === 'vault') name = 'Vault folder';
  let candidate = name;
  for (let n = 2; q.byName.get(candidate); n++) candidate = `${name} ${n}`;
  return candidate;
}

export function addSource(folderPath, name) {
  const resolved = path.resolve(String(folderPath || '').trim().replace(/^"(.*)"$/, '$1'));
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`Folder not found: ${resolved}`);
  }
  if (!stat.isDirectory()) throw new Error('That path is a file, not a folder');
  const vault = path.resolve(config.vaultDir);
  if (resolved === vault || resolved.startsWith(vault + path.sep) || vault.startsWith(resolved + path.sep)) {
    throw new Error('That folder overlaps the vault, which is already read');
  }
  for (const s of q.all.all()) {
    const p = path.resolve(s.path);
    if (p === resolved) throw new Error(`Already added as "${s.name}"`);
    if (resolved.startsWith(p + path.sep) || p.startsWith(resolved + path.sep)) throw new Error(`That folder overlaps "${s.name}", which is already added`);
  }
  const id = Number(q.add.run(uniqueName(name || path.basename(resolved)), resolved).lastInsertRowid);
  audit('owner', 'added folder', resolved);
  return { ...q.byId.get(id), readOnly: true };
}

export function removeSource(id) {
  const s = q.byId.get(id);
  if (!s) throw new Error('Folder not found');
  // Forget its documents (the files themselves are not touched).
  const removed = db.prepare(`DELETE FROM documents WHERE path LIKE ? ESCAPE '\\'`).run(`@${s.name.replace(/[%_\\]/g, (c) => '\\' + c)}/%`).changes;
  q.del.run(id);
  audit('owner', 'removed folder', { path: s.path, documents: removed });
  return { removed };
}
