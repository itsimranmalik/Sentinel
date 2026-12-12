// Central configuration. Every value comes from the environment (.env via docker compose).
import path from 'node:path';

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
const bool = (v, d) => (v === undefined || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));

export const config = {
  port: num(process.env.PORT, 8080),
  host: process.env.HOST || '0.0.0.0',

  // Ollama runs on the laptop. Reached over Tailscale.
  ollamaUrl: (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, ''),
  chatModel: process.env.CHAT_MODEL || 'llama3.1:8b',
  embedModel: process.env.EMBED_MODEL || 'nomic-embed-text',
  ollamaTimeoutMs: num(process.env.OLLAMA_TIMEOUT_MS, 120000),
  numCtx: num(process.env.NUM_CTX, 8192),

  vaultDir: path.resolve(process.env.VAULT_DIR || './vault'),
  dataDir: path.resolve(process.env.DATA_DIR || './data'),

  // Retrieval
  chunkChars: num(process.env.CHUNK_CHARS, 3200), // about 800 tokens
  chunkOverlap: num(process.env.CHUNK_OVERLAP, 400), // about 100 tokens
  topK: num(process.env.TOP_K, 6),
  maxDistance: num(process.env.MAX_DISTANCE, 0.6), // cosine distance; higher = less related
  historyTurns: num(process.env.HISTORY_TURNS, 6),

  // Watching the vault. Polling is slower but works on every NAS and network share.
  watchPolling: bool(process.env.WATCH_POLLING, true),
  watchIntervalMs: num(process.env.WATCH_INTERVAL_MS, 5000),
  maxUploadMb: num(process.env.MAX_UPLOAD_MB, 100),

  // Optional shared secret. If set, the app asks for it once and stores it on the device.
  accessToken: process.env.ACCESS_TOKEN || '',

  logLevel: process.env.LOG_LEVEL || 'info',
};

export const SUPPORTED_EXT = new Set(['.pdf', '.docx', '.txt', '.md', '.markdown', '.csv', '.json', '.log']);
