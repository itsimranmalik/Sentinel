// Reminders: "remind me to renew the car tax on Friday at 9am".
// Dates are read with chrono (no AI needed), in the NAS time zone (TZ in .env).
import * as chrono from 'chrono-node';
import { db } from '../db.js';

const q = {
  add: db.prepare('INSERT INTO reminders (text, due_at, source) VALUES (?, ?, ?)'),
  due: db.prepare(`SELECT * FROM reminders WHERE status = 'pending' AND due_at <= ? ORDER BY due_at`),
  mark: db.prepare('UPDATE reminders SET status = ? WHERE id = ?'),
  list: db.prepare(`SELECT * FROM reminders WHERE status IN ('pending', 'sent') ORDER BY due_at LIMIT 200`),
};

export const looksLikeReminder = (text) => /^\s*(\/remind\b|remind me\b|set (a )?reminder\b|reminder:)/i.test(text);

// Returns { text, due } or null when no time could be found.
export function parseReminder(message, now = new Date()) {
  const body = message.replace(/^\s*(\/remind|remind me|set (a )?reminder( for me)?|reminder:)\s*/i, '');
  const results = chrono.en.GB.parse(body, now, { forwardDate: true });
  if (!results.length) return null;
  const r = results[0];
  const due = r.start.date();
  if (!r.start.isCertain('hour')) due.setHours(9, 0, 0, 0); // a date with no time means 9am
  if (due <= now) return null;
  const text = (body.slice(0, r.index) + body.slice(r.index + r.text.length))
    .replace(/\s{2,}/g, ' ')
    .replace(/^\s*(?:for\s+)?(?:(?:to|that|about)\s+)?/i, '')
    .replace(/\s+(on|at|in|by)\s*$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/[.,]$/, '');
  return { text: text || 'Reminder', due };
}

export function addReminder({ text, due }, source = 'app') {
  const id = q.add.run(text, due.toISOString(), source).lastInsertRowid;
  return { id: Number(id), text, due_at: due.toISOString() };
}

export const listReminders = () => q.list.all();
export const setReminderStatus = (id, status) => q.mark.run(status, id);

export const formatWhen = (iso) =>
  new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

// Checks every 30 seconds and hands due reminders to every listener (Telegram, the app).
const listeners = new Set();
export const onReminderDue = (fn) => listeners.add(fn);
export function startReminderLoop() {
  const tick = async () => {
    for (const r of q.due.all(new Date().toISOString())) {
      q.mark.run('sent', r.id);
      for (const fn of listeners) {
        try {
          await fn(r);
        } catch (err) {
          console.error('[reminders]', err.message);
        }
      }
    }
  };
  setInterval(tick, 30000).unref();
  tick();
}
