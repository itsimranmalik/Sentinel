// question -> retrieve passages -> build prompt -> local model -> answer with citations.
import path from 'node:path';
import { config } from './config.js';
import { db } from './db.js';
import { retrieve } from './rag/retrieve.js';
import { chatStream, OllamaUnavailable } from './ollama.js';

const SYSTEM = `You are Sentinel, a private assistant that runs entirely on the owner's own hardware.
You answer questions about the owner's documents using the numbered passages provided.

Rules:
- Base answers on the passages. Cite every fact with its passage number in square brackets, like [1] or [2][3].
- If the passages don't contain the answer, say so plainly. Don't invent details, dates, amounts or names.
- You may answer general questions that need no documents, but say that the answer is not from their documents.
- Be concise and direct. Use short paragraphs or a short list. British English.
- Today's date is {{DATE}}.`;

const q = {
  newConv: db.prepare('INSERT INTO conversations (title) VALUES (?)'),
  touchConv: db.prepare(`UPDATE conversations SET updated_at = datetime('now') WHERE id = ?`),
  getConv: db.prepare('SELECT * FROM conversations WHERE id = ?'),
  history: db.prepare('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?'),
  addMsg: db.prepare('INSERT INTO messages (conversation_id, role, content, sources) VALUES (?, ?, ?, ?)'),
};

function label(p) {
  const name = path.basename(p.path);
  return p.page ? `${name}, page ${p.page}` : name;
}

function contextBlock(passages) {
  if (!passages.length) return 'No passages matched this question.';
  return passages.map((p) => `[${p.n}] Source: ${label(p)}\n${p.text}`).join('\n\n---\n\n');
}

// Short follow-ups ("and when does it end?") need the previous question to find the right passages.
function retrievalQuery(message, history) {
  const lastUser = [...history].reverse().find((m) => m.role === 'user');
  return message.length < 60 && lastUser ? `${lastUser.content}\n${message}` : message;
}

// emit(event, data) sends server-sent events to the app.
export async function answer({ conversationId, message }, emit, { signal } = {}) {
  let convId = conversationId && q.getConv.get(conversationId) ? conversationId : null;
  if (!convId) convId = q.newConv.run(message.slice(0, 80)).lastInsertRowid;
  const history = q.history.all(convId, config.historyTurns * 2).reverse();
  q.addMsg.run(convId, 'user', message, null);
  q.touchConv.run(convId);

  const { passages, mode } = await retrieve(retrievalQuery(message, history));
  const sources = passages.map((p) => ({ n: p.n, path: p.path, page: p.page, label: label(p), excerpt: p.text.slice(0, 600) }));
  emit('meta', { conversationId: Number(convId), sources, mode });

  if (mode === 'keyword') {
    // Laptop asleep: show the matching passages, but don't pretend to have reasoned about them.
    const text = passages.length
      ? `The laptop is offline, so I can't write an answer right now. These passages from your documents match your question:`
      : `The laptop is offline, so I can't write an answer right now, and no passages matched by keyword.`;
    emit('token', { text });
    q.addMsg.run(convId, 'assistant', text, JSON.stringify(sources));
    emit('done', { offline: true });
    return;
  }

  const messages = [
    { role: 'system', content: SYSTEM.replace('{{DATE}}', new Date().toISOString().slice(0, 10)) },
    ...history.map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: `Passages from my documents:\n\n${contextBlock(passages)}\n\nQuestion: ${message}` },
  ];

  try {
    const full = await chatStream(messages, (text) => emit('token', { text }), { signal });
    q.addMsg.run(convId, 'assistant', full, JSON.stringify(sources));
    emit('done', {});
  } catch (err) {
    if (err instanceof OllamaUnavailable) {
      const text = 'The laptop went offline before I could answer. Wake it up and ask again.';
      emit('token', { text });
      q.addMsg.run(convId, 'assistant', text, JSON.stringify(sources));
      emit('done', { offline: true });
      return;
    }
    throw err;
  }
}
