// Morning digest: one short message a day with what needs attention.
//   Dates due in the next two weeks, identity documents that expire soon, today's reminders,
//   new documents since the last digest and what was filed from the Inbox.
// Sent to Telegram when it's set up, and always shown on the Overview tab. No AI is involved,
// so it's quick and works even when the laptop's model is busy or off.
import path from 'node:path';
import { config } from './config.js';
import { db, kv } from './db.js';
import { filingsSince } from './filer.js';
import { notifyOwners } from './telegram.js';

const TZ = config.timezone;
const DAY = 86400000;

// Today's date where the owner lives, as YYYY-MM-DD.
export function localDay(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function localTime(d = new Date()) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
}
function addDays(day, n) {
  return new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / DAY);
export const prettyDate = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

function inWords(days) {
  if (days < 0) return days === -1 ? 'yesterday' : `${-days} days ago`;
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days < 14) return `in ${days} days`;
  if (days < 60) return `in ${Math.round(days / 7)} weeks`;
  return `in ${Math.round(days / 30.4)} months`;
}

const docName = (r) => r.title || path.basename(r.path, path.extname(r.path));

const q = {
  due: db.prepare(`SELECT dd.id, dd.label, dd.date, dd.kind, dd.reminder_id, d.id doc_id, d.path, d.title, d.doc_type
    FROM doc_dates dd JOIN documents d ON d.id = dd.doc_id
    WHERE dd.dismissed = 0 AND dd.date >= ? AND dd.date <= ? AND NOT (d.doc_type = 'identity' AND dd.kind = 'expiry')
    ORDER BY dd.date LIMIT 20`),
  ids: db.prepare(`SELECT dd.id, dd.label, dd.date, dd.reminder_id, d.id doc_id, d.path, d.title
    FROM doc_dates dd JOIN documents d ON d.id = dd.doc_id
    WHERE d.doc_type = 'identity' AND dd.kind = 'expiry' AND dd.dismissed = 0 AND dd.date >= ? AND dd.date <= ?
    ORDER BY dd.date`),
  reminders: db.prepare(`SELECT id, text, due_at FROM reminders WHERE status = 'pending' AND due_at >= ? AND due_at < ? ORDER BY due_at`),
  newDocs: db.prepare(`SELECT id, path, title, doc_type FROM documents WHERE status = 'ready' AND created_at >= ? ORDER BY created_at DESC LIMIT 50`),
  save: db.prepare('INSERT INTO digests (day, text, data) VALUES (?, ?, ?)'),
  latest: db.prepare('SELECT * FROM digests ORDER BY id DESC LIMIT 1'),
};

// Every identity document with its expiry, for the Overview IDs panel.
export function identityDocs() {
  const today = localDay();
  return db
    .prepare(
      `SELECT d.id doc_id, d.path, d.title,
        (SELECT dd.date FROM doc_dates dd WHERE dd.doc_id = d.id AND dd.kind = 'expiry' AND dd.dismissed = 0 ORDER BY dd.date DESC LIMIT 1) AS expires,
        (SELECT dd.id FROM doc_dates dd WHERE dd.doc_id = d.id AND dd.kind = 'expiry' AND dd.dismissed = 0 ORDER BY dd.date DESC LIMIT 1) AS date_id,
        (SELECT dd.reminder_id FROM doc_dates dd WHERE dd.doc_id = d.id AND dd.kind = 'expiry' AND dd.dismissed = 0 ORDER BY dd.date DESC LIMIT 1) AS reminder_id
       FROM documents d WHERE d.doc_type = 'identity' AND d.status = 'ready' ORDER BY expires IS NULL, expires`,
    )
    .all()
    .map((r) => {
      const days = r.expires ? daysBetween(today, r.expires) : null;
      const state = days == null ? 'unknown' : days < 0 ? 'expired' : days <= config.idWarnDays ? 'renew' : 'ok';
      return { ...r, name: docName(r), days, state, when: r.expires ? inWords(days) : null };
    });
}

export function buildDigest(now = new Date()) {
  const today = localDay(now);
  const since = kv.get('digest_since') || new Date(now.getTime() - DAY).toISOString().replace('T', ' ').slice(0, 19);
  const due = q.due.all(today, addDays(today, 14)).map((r) => ({ ...r, name: docName(r), when: inWords(daysBetween(today, r.date)) }));
  const ids = q.ids
    .all(addDays(today, -60), addDays(today, config.idWarnDays))
    .map((r) => ({ ...r, name: docName(r), days: daysBetween(today, r.date), when: inWords(daysBetween(today, r.date)) }));
  // "Today" in local time, as a UTC range for the reminders table.
  const offset = Math.round((Date.parse(`${today}T${localTime(now)}:00Z`) - now.getTime()) / 900000) * 900000;
  const startLocal = new Date(Date.parse(`${today}T00:00:00Z`) - offset);
  const reminders = q.reminders.all(startLocal.toISOString(), new Date(startLocal.getTime() + DAY).toISOString());
  const filed = filingsSince(since);
  const filedPaths = new Set(filed.map((f) => f.to_path));
  const fresh = q.newDocs.all(since).filter((d) => !filedPaths.has(d.path));

  const lines = [];
  const weekday = new Date(`${today}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  lines.push(`Good morning. Sentinel for ${weekday}.`);
  if (due.length) {
    lines.push('', 'Due in the next two weeks');
    for (const d of due) lines.push(`• ${d.label}, ${prettyDate(d.date)} (${d.when}). ${d.name}`);
  }
  if (ids.length) {
    lines.push('', 'IDs to renew');
    for (const d of ids) lines.push(`• ${d.name} ${d.days < 0 ? 'expired' : 'expires'} ${prettyDate(d.date)} (${d.when})`);
  }
  if (reminders.length) {
    lines.push('', 'Reminders today');
    for (const r of reminders) lines.push(`• ${localTime(new Date(r.due_at))} ${r.text}`);
  }
  if (filed.length) {
    lines.push('', 'Filed from your Inbox');
    for (const f of filed.slice(0, 10)) lines.push(`• ${f.to_path}`);
    if (filed.length > 10) lines.push(`• and ${filed.length - 10} more`);
  }
  if (fresh.length) {
    lines.push('', fresh.length === 1 ? 'New document' : `${fresh.length} new documents`);
    for (const d of fresh.slice(0, 8)) lines.push(`• ${docName(d)}`);
    if (fresh.length > 8) lines.push(`• and ${fresh.length - 8} more`);
  }
  if (lines.length === 1) lines.push('', 'Nothing is due in the next two weeks, and nothing new came in.');
  return { day: today, text: lines.join('\n'), data: { due, ids, reminders, filed, fresh: fresh.map((d) => ({ id: d.id, path: d.path, name: docName(d) })) } };
}

export async function sendDigest({ now = new Date(), reason = 'scheduled' } = {}) {
  const d = buildDigest(now);
  q.save.run(d.day, d.text, JSON.stringify(d.data));
  kv.set('digest_since', now.toISOString().replace('T', ' ').slice(0, 19));
  if (reason === 'scheduled') kv.set('digest_day', d.day);
  let telegram = false;
  try {
    telegram = await notifyOwners(d.text);
  } catch (err) {
    console.error('[digest] telegram:', err.message);
  }
  console.log(`[digest] ${reason} digest for ${d.day}${telegram ? ' (sent to Telegram)' : ''}`);
  return { ...d, telegram };
}

export function latestDigest() {
  const r = q.latest.get();
  return r ? { ...r, data: JSON.parse(r.data || '{}') } : null;
}

export const digestEnabled = () => /^\d{1,2}:\d{2}$/.test(config.digestTime);

export function startDigest() {
  if (!digestEnabled()) return;
  const [h, m] = config.digestTime.split(':').map(Number);
  const at = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  const tick = () => {
    const now = new Date();
    // Sends once a day at the set time, or when Sentinel starts later that day (laptop was off).
    if (localTime(now) >= at && kv.get('digest_day') !== localDay(now)) sendDigest({ now }).catch((e) => console.error('[digest]', e.message));
  };
  setInterval(tick, 60000).unref();
  setTimeout(tick, 20000).unref();
}
