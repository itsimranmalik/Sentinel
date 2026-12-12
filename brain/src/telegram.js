// Telegram bot. Text and voice notes in, answers out, and reminders delivered here.
// Only chats listed in TELEGRAM_ALLOWED_CHAT_IDS are answered; everyone else is told their chat ID and nothing more.
// Note: Telegram messages pass through Telegram's servers. Use the app for anything private.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from './config.js';
import { db, audit } from './db.js';
import { answerText } from './orchestrator.js';
import { transcribe, speak, VoiceUnavailable } from './voice.js';
import { onReminderDue } from './skills/reminders.js';

const run = promisify(execFile);
const BASE = (process.env.TELEGRAM_API_URL || 'https://api.telegram.org').replace(/\/+$/, '');
const API = () => `${BASE}/bot${config.telegramToken}`;
const convByChat = new Map(); // chat id -> conversation id (one running conversation per chat)
db.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
const kv = {
  get: db.prepare('SELECT v FROM kv WHERE k = ?'),
  set: db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'),
};

async function tg(method, body, { form = false, timeoutMs = 60000 } = {}) {
  const res = await fetch(`${API()}/${method}`, {
    method: 'POST',
    headers: form ? undefined : { 'content-type': 'application/json' },
    body: form ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(`Telegram ${method}: ${json.description}`);
  return json.result;
}

// Telegram's "MarkdownV2" is strict; plain text with light cleanup is more reliable.
const plain = (t) => t.replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');

async function sendText(chatId, text) {
  for (let i = 0; i < text.length; i += 4000) await tg('sendMessage', { chat_id: chatId, text: text.slice(i, i + 4000), disable_web_page_preview: true });
}

function formatAnswer({ text, sources, forge }) {
  let out = plain(text);
  const cited = new Set([...text.matchAll(/\[(\d{1,2})\]/g)].map((m) => Number(m[1])));
  const shown = (sources || []).filter((s) => !cited.size || cited.has(s.n));
  if (shown.length) out += '\n\nSources:\n' + shown.map((s) => `[${s.n}] ${s.url ? s.url : s.label}`).join('\n');
  if (forge?.status === 'awaiting_approval') out += '\n\nOpen the Sentinel app, Skills tab, to review and approve it.';
  return out;
}

async function sendVoiceReply(chatId, text) {
  const wav = await speak(text);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-'));
  try {
    await fs.writeFile(path.join(dir, 'a.wav'), wav);
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', path.join(dir, 'a.wav'), '-c:a', 'libopus', '-b:a', '32k', path.join(dir, 'a.ogg')], { timeout: 60000 });
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('voice', new Blob([await fs.readFile(path.join(dir, 'a.ogg'))], { type: 'audio/ogg' }), 'reply.ogg');
    await tg('sendVoice', form, { form: true });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function handle(msg) {
  const chatId = String(msg.chat.id);
  const allowed = config.telegramAllowed.includes(chatId);
  const text = msg.text?.trim();

  if (text === '/start' || text === '/id' || !allowed) {
    if (!allowed) audit('sentinel', 'telegram message from unlisted chat', { chat: chatId });
    await sendText(
      chatId,
      allowed
        ? 'Sentinel is listening. Ask about your documents, say "remind me to ...", or send a voice note. /new starts a fresh conversation.'
        : `This Sentinel only answers its owner. Your chat ID is ${chatId}. If this is your Sentinel, add it to TELEGRAM_ALLOWED_CHAT_IDS in .env and restart.`,
    );
    return;
  }
  if (text === '/new') {
    convByChat.delete(chatId);
    await sendText(chatId, 'Started a new conversation.');
    return;
  }

  let question = text;
  let fromVoice = false;
  if (!question && (msg.voice || msg.audio)) {
    const file = await tg('getFile', { file_id: (msg.voice || msg.audio).file_id });
    const res = await fetch(`${BASE}/file/bot${config.telegramToken}/${file.file_path}`, { signal: AbortSignal.timeout(60000) });
    try {
      question = await transcribe(Buffer.from(await res.arrayBuffer()), path.basename(file.file_path), 'audio/ogg');
    } catch (err) {
      await sendText(chatId, err instanceof VoiceUnavailable ? `I can't listen right now: ${err.message}` : `I couldn't understand the voice note (${err.message}).`);
      return;
    }
    if (!question) {
      await sendText(chatId, "I didn't catch anything in that voice note.");
      return;
    }
    fromVoice = true;
    await sendText(chatId, `You said: "${question}"`);
  }
  if (!question) return;

  await tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  const typing = setInterval(() => tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {}), 4500);
  try {
    const out = await answerText({ conversationId: convByChat.get(chatId) || null, message: question, channel: 'telegram' });
    convByChat.set(chatId, out.conversationId);
    await sendText(chatId, formatAnswer(out));
    if (fromVoice && config.telegramVoiceReplies && !out.offline) await sendVoiceReply(chatId, out.text).catch((e) => console.error('[telegram] voice reply', e.message));
  } finally {
    clearInterval(typing);
  }
}

export function startTelegram(log = console) {
  if (!config.telegramToken) return false;
  if (!config.telegramAllowed.length) log.warn('[telegram] TELEGRAM_ALLOWED_CHAT_IDS is empty: the bot will only reply with chat IDs until you add yours.');

  onReminderDue(async (r) => {
    for (const chatId of config.telegramAllowed) await sendText(chatId, `⏰ Reminder: ${r.text}`);
  });

  let offset = Number(kv.get.get('tg_offset')?.v || 0);
  const loop = async () => {
    for (;;) {
      try {
        const updates = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message'] }, { timeoutMs: 65000 });
        for (const u of updates) {
          offset = u.update_id + 1;
          kv.set.run('tg_offset', String(offset));
          if (u.message) handle(u.message).catch((err) => log.error(`[telegram] ${err.message}`));
        }
      } catch (err) {
        log.error(`[telegram] ${err.message}`);
        await new Promise((r) => setTimeout(r, 10000));
      }
    }
  };
  loop();
  log.info('[telegram] bot started');
  return true;
}
