// Reads each document once, in the background, to note:
//   its type (bill, insurance, payslip...), a two sentence summary, a few tags,
//   and dates that matter (renewals, expiries, payments due, appointments).
// These feed the Overview tab, "what documents do I have" questions, and one tap reminders.
// Everything runs on the local model; nothing leaves the network.
import path from 'node:path';
import { config } from './config.js';
import { db, kv } from './db.js';
import { chatJSON, background, Preempted, status as ollamaStatus, OllamaUnavailable } from './ollama.js';
import { ingestState } from './rag/ingest.js';

export const DOC_TYPES = [
  'bill', 'bank statement', 'insurance', 'contract', 'payslip', 'tax', 'pension', 'mortgage', 'medical', 'school',
  'letter', 'receipt', 'warranty', 'travel', 'vehicle', 'identity', 'property', 'manual', 'certificate', 'notes',
  'presentation', 'spreadsheet', 'email', 'book', 'other',
];

const PROMPT = `You catalogue a person's private documents. Read the start of one document and reply with JSON only:
{"type": one of ${JSON.stringify(DOC_TYPES)},
 "title": "a short filing name, 2 to 6 words, e.g. British Gas bill, Car insurance renewal, Imran passport, Council tax bill",
 "issued": "YYYY-MM-DD: the document's own date (statement, letter or issue date) if written in it, otherwise null",
 "summary": "at most two short sentences: what it is, who it's from, key amounts",
 "tags": ["up to 5 short lowercase tags, e.g. provider names, the car, the house"],
 "dates": [{"label": "what happens, e.g. Policy renews", "date": "YYYY-MM-DD", "kind": "renewal" | "expiry" | "due" | "appointment" | "other"}]}
Only include dates that are written in the text and that someone would want to act on (renewals, expiries, payment due dates, appointments, deadlines).
Do not include dates the document was issued or printed. Never invent dates. Use [] when there are none.
Passports, OCI cards, visas, residence permits and driving licences are type "identity": always include their expiry date as kind "expiry".`;

const q = {
  // Inbox files first, so they're filed quickly.
  next: db.prepare(`SELECT id, path FROM documents WHERE status = 'ready' AND facts_at IS NULL ORDER BY (path LIKE ? ESCAPE '\\') DESC, updated_at DESC LIMIT 1`),
  pending: db.prepare(`SELECT COUNT(*) n FROM documents WHERE status = 'ready' AND facts_at IS NULL`),
  chunks: db.prepare('SELECT text FROM chunks WHERE doc_id = ? ORDER BY idx LIMIT 4'),
  save: db.prepare(`UPDATE documents SET doc_type = ?, summary = ?, tags = ?, title = ?, issued = ?, facts_at = datetime('now') WHERE id = ?`),
  skip: db.prepare(`UPDATE documents SET facts_at = datetime('now') WHERE id = ?`),
  clearDates: db.prepare('DELETE FROM doc_dates WHERE doc_id = ? AND reminder_id IS NULL'),
  addDate: db.prepare('INSERT INTO doc_dates (doc_id, label, date, kind) VALUES (?, ?, ?, ?)'),
  hasDate: db.prepare('SELECT 1 FROM doc_dates WHERE doc_id = ? AND date = ? AND label = ?'),
};

export const analyzeState = { current: null, pending: 0, lastError: null };
const listeners = new Set();
export const onAnalyzed = (fn) => listeners.add(fn);

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

// A date only counts if the document really mentions it (guards against the model making one up).
function dateAppearsIn(iso, text) {
  const [y, m, d] = iso.split('-').map(Number);
  const t = text.toLowerCase();
  if (!t.includes(String(y)) && !t.includes(`/${String(y).slice(2)}`)) return false;
  const month = MONTHS[m - 1];
  const dd = String(d).padStart(2, '0');
  const mm = String(m).padStart(2, '0');
  return (
    t.includes(month) || t.includes(month.slice(0, 3)) || t.includes(`${dd}/${mm}`) || t.includes(`${d}/${m}/`) || t.includes(`${dd}.${mm}`) || t.includes(`${y}-${mm}`) || t.includes(`${dd}-${mm}`)
  );
}

export async function analyzeOne(doc, signal) {
  const text = q.chunks.all(doc.id).map((c) => c.text).join('\n\n').slice(0, 4500);
  if (!text.trim()) {
    q.skip.run(doc.id);
    return;
  }
  const out = await chatJSON(
    [
      { role: 'system', content: PROMPT },
      { role: 'user', content: `File name: ${path.basename(doc.path)}\nToday: ${new Date().toISOString().slice(0, 10)}\n\n<document>\n${text}\n</document>` },
    ],
    // A smaller context keeps the model on a 6 GB graphics card, which is several times faster.
    { timeoutMs: 300000, signal, numCtx: 4096 },
  );
  const type = DOC_TYPES.includes(String(out.type).toLowerCase()) ? String(out.type).toLowerCase() : 'other';
  const summary = String(out.summary || '').replace(/\s+/g, ' ').slice(0, 400);
  const tags = (Array.isArray(out.tags) ? out.tags : []).map((t) => String(t).toLowerCase().trim().slice(0, 30)).filter(Boolean).slice(0, 5);
  const dates = (Array.isArray(out.dates) ? out.dates : [])
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d?.date)) && !Number.isNaN(Date.parse(d.date)))
    .filter((d) => {
      const y = Number(d.date.slice(0, 4));
      return y >= 2000 && y <= 2100 && dateAppearsIn(d.date, text);
    })
    .slice(0, 8);
  const title = String(out.title || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || null;
  const issued = /^\d{4}-\d{2}-\d{2}$/.test(String(out.issued)) && !Number.isNaN(Date.parse(out.issued)) && dateAppearsIn(out.issued, text) ? out.issued : null;
  db.transaction(() => {
    q.save.run(type, summary, JSON.stringify(tags), title, issued, doc.id);
    q.clearDates.run(doc.id);
    for (const d of dates) {
      const label = String(d.label || 'Date').slice(0, 80);
      if (!q.hasDate.get(doc.id, d.date, label)) q.addDate.run(doc.id, label, d.date, ['renewal', 'expiry', 'due', 'appointment'].includes(d.kind) ? d.kind : 'other');
    }
  })();
  for (const fn of listeners) {
    try {
      await fn({ ...doc, doc_type: type, title, issued });
    } catch (err) {
      console.error('[analyze] after hook:', err.message);
    }
  }
}

export function startAnalyzer() {
  if (!config.analyzeEnabled) return;
  // v4 asks for ID expiry dates and filing titles: re-read identity documents sorted by an older version, once.
  if (!kv.get('v4_ids_reread')) {
    db.prepare(
      `UPDATE documents SET facts_at = NULL WHERE facts_at IS NOT NULL AND title IS NULL AND (doc_type = 'identity'
        OR lower(summary) LIKE '%passport%' OR lower(summary) LIKE '%oci%' OR lower(summary) LIKE '%visa%'
        OR lower(summary) LIKE '%driving licence%' OR lower(summary) LIKE '%residence permit%')`,
    ).run();
    kv.set('v4_ids_reread', '1');
  }
  let busy = false;
  const tick = async () => {
    analyzeState.pending = q.pending.get().n;
    // Indexing comes first; analysis fills in quiet moments.
    if (busy || ingestState.current || ingestState.queued || !analyzeState.pending) return;
    if (!(await ollamaStatus()).online) return;
    busy = true;
    try {
      for (let i = 0; i < 20; i++) {
        if (ingestState.current || ingestState.queued) break;
        const doc = q.next.get(config.inboxFolder.replace(/[%_\\]/g, (c) => '\\' + c) + '/%');
        if (!doc) break;
        analyzeState.current = doc.path;
        try {
          await background((signal) => analyzeOne(doc, signal));
        } catch (err) {
          if (err instanceof Preempted || err instanceof OllamaUnavailable) break; // try again in a quiet moment
          analyzeState.lastError = `${doc.path}: ${err.message}`;
          q.skip.run(doc.id); // don't retry forever on a document the model can't handle
        }
      }
    } finally {
      analyzeState.current = null;
      analyzeState.pending = q.pending.get().n;
      busy = false;
    }
  };
  setInterval(tick, 15000).unref();
  setTimeout(tick, 5000);
}
