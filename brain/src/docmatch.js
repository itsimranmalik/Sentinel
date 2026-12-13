// Finds documents the owner names in a message ("summarise the Admiral policy", "compare boiler.docx and the gas cert").
import path from 'node:path';
import { db } from './db.js';

const norm = (s) =>
  String(s)
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,5}$/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const STOP = new Set('a an and the of to for my me in on is it this that these those with from about please can could you summarise summarize compare explain document documents file files pdf doc docx what whats tell'.split(' '));

// Returns [{ key, score }] best first. score 100 = exact name, ~50 = name contained, lower = word overlap.
export function matchDocuments(names, message = '', { limit = 5, minScore = 15 } = {}) {
  const docs = db.prepare(`SELECT path FROM documents WHERE status = 'ready' ORDER BY updated_at DESC`).all().map((d) => d.path);
  const raw = (names && names.length ? names : [message]).map((x) => String(x).toLowerCase());
  const found = new Map();
  for (const piece of raw) {
    const w = norm(piece);
    if (!w) continue;
    const words = w.split(' ').filter((x) => x.length > 2 && !STOP.has(x));
    let best = null;
    for (const key of docs) {
      const base = norm(path.basename(key));
      if (!base) continue;
      let score = 0;
      const full = path.basename(key).toLowerCase();
      if (piece.includes(full)) score = 110; // the exact file name, extension included
      else if (base === w) score = 100;
      else if (w.includes(base) && base.length > 3) score = 50 + Math.min(base.length, 40);
      else if (base.includes(w) && w.length > 3) score = 40 + Math.min(w.length, 40);
      else if (words.length) {
        const hits = words.filter((x) => base.includes(x)).length;
        if (hits) score = (hits / words.length) * 30 + hits * 3;
      }
      if (score >= minScore && (!best || score > best.score)) best = { key, score };
    }
    if (best && (!found.has(best.key) || found.get(best.key) < best.score)) found.set(best.key, best.score);
  }
  return [...found.entries()].map(([key, score]) => ({ key, score })).sort((a, b) => b.score - a.score).slice(0, limit);
}

// Several named files in one message, e.g. "compare A.pdf and B.pdf": split on "and", "with", "vs", commas.
export function namedDocuments(message, opts) {
  const body = message.replace(/^\s*\/\w+\s*/, '');
  const pieces = body.split(/\s*(?:,|\band\b|\bwith\b|\bvs\.?\b|\bversus\b|\bagainst\b|\bto\b)\s*/i).filter((p) => p.trim().length > 2);
  const viaPieces = pieces.length > 1 ? matchDocuments(pieces, '', opts) : [];
  const whole = matchDocuments([body], '', opts);
  const merged = new Map();
  for (const m of [...viaPieces, ...whole]) if (!merged.has(m.key) || merged.get(m.key) < m.score) merged.set(m.key, m.score);
  return [...merged.entries()].map(([key, score]) => ({ key, score })).sort((a, b) => b.score - a.score);
}
