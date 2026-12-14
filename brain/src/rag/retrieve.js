// Finds the passages most relevant to a question.
// Hybrid search: meaning (vectors) + exact words (keyword index), merged by rank.
// When the laptop is asleep, keyword search still works on its own.
import { config } from '../config.js';
import { db, vecEnabled, fromBlob } from '../db.js';
import { embed, OllamaUnavailable } from '../ollama.js';

const details = db.prepare(`SELECT c.id, c.page, c.idx, c.text, d.path FROM chunks c JOIN documents d ON d.id = c.doc_id WHERE c.id = ?`);

function vectorSearch(qvec, k) {
  if (vecEnabled) {
    const blob = Buffer.from(new Float32Array(qvec).buffer);
    // Only compare passages made by the same embedding model (same length), e.g. while re-reading after a model change.
    return db
      .prepare('SELECT id, vec_distance_cosine(embedding, ?) AS dist FROM chunks WHERE length(embedding) = ? ORDER BY dist LIMIT ?')
      .all(blob, blob.length, k);
  }
  // Fallback: cosine distance in JavaScript.
  const q = Float32Array.from(qvec);
  let qn = 0;
  for (const x of q) qn += x * x;
  qn = Math.sqrt(qn) || 1;
  const scored = [];
  for (const row of db.prepare('SELECT id, embedding FROM chunks').iterate()) {
    const v = fromBlob(row.embedding);
    if (v.length !== q.length) continue;
    let dot = 0;
    let vn = 0;
    for (let i = 0; i < v.length; i++) {
      dot += v[i] * q[i];
      vn += v[i] * v[i];
    }
    scored.push({ id: row.id, dist: 1 - dot / (qn * (Math.sqrt(vn) || 1)) });
  }
  return scored.sort((a, b) => a.dist - b.dist).slice(0, k);
}

const STOP = new Set('a an and are as at be by can do does for from has have how i in is it its me my of on or our so that the their them there these this to was we what when where which who why will with you your'.split(' '));

function keywordSearch(question, k) {
  const words = (question.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || []).filter((w) => !STOP.has(w));
  if (!words.length) return [];
  const match = [...new Set(words)].map((w) => `"${w}"`).join(' OR ');
  try {
    return db.prepare('SELECT rowid AS id, bm25(chunks_fts) AS score FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY score LIMIT ?').all(match, k);
  } catch {
    return [];
  }
}

// Returns { passages: [{ n, id, path, page, text, dist }], mode: 'hybrid' | 'keyword' }
export async function retrieve(question, { k = config.topK } = {}) {
  let vec = [];
  let mode = 'hybrid';
  try {
    const [qvec] = await embed([question], 'query');
    vec = vectorSearch(qvec, k * 3).filter((r) => r.dist <= config.maxDistance);
  } catch (err) {
    if (!(err instanceof OllamaUnavailable)) throw err;
    mode = 'keyword';
  }
  const kw = keywordSearch(question, k * 3);

  // Reciprocal rank fusion: items ranked well by either method rise to the top.
  const score = new Map();
  const dist = new Map();
  vec.forEach((r, i) => {
    score.set(r.id, (score.get(r.id) || 0) + 1 / (60 + i));
    dist.set(r.id, r.dist);
  });
  kw.forEach((r, i) => score.set(r.id, (score.get(r.id) || 0) + 0.8 / (60 + i)));

  const ids = [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, k).map(([id]) => id);
  const passages = ids
    .map((id) => details.get(id))
    .filter(Boolean)
    .map((p, i) => ({ n: i + 1, id: p.id, path: p.path, page: p.page, text: p.text, dist: dist.get(p.id) ?? null }));
  return { passages, mode };
}
