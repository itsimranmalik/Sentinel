// Central configuration. Every value comes from the environment (.env via docker compose).
import fs from 'node:fs';
import path from 'node:path';

// Load settings from an .env file when not running under Docker (for example on a Windows laptop).
// Values already set in the environment win.
for (const file of [process.env.ENV_FILE, path.resolve('.env'), path.resolve('..', '.env')].filter(Boolean)) {
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  break;
}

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
  // Reads each new document once to note its type, a short summary and key dates (renewals, expiries).
  analyzeEnabled: bool(process.env.ANALYZE_ENABLED, true),
  // Web search: "searxng" (your own, used on the NAS) or "duckduckgo" (no setup, used on the laptop).
  webProvider: (process.env.WEB_PROVIDER || 'searxng').toLowerCase(),
  timezone: process.env.TZ || 'Europe/London',

  // OCR for scanned PDFs and photos of documents (tesseract, runs on the NAS).
  ocrEnabled: bool(process.env.OCR_ENABLED, true),
  ocrLang: process.env.OCR_LANG || 'eng',

  // Web search through your own SearXNG. Questions only, never document text, are sent out.
  webEnabled: bool(process.env.WEB_ENABLED, true),
  searxngUrl: (process.env.SEARXNG_URL || 'http://searxng:8080').replace(/\/+$/, ''),
  webResults: num(process.env.WEB_RESULTS, 5),
  webFetchChars: num(process.env.WEB_FETCH_CHARS, 12000),

  // Voice service on the laptop (Whisper + Piper).
  voiceUrl: (process.env.VOICE_URL || '').replace(/\/+$/, ''),

  // Telegram. Only chat IDs listed here are answered.
  telegramToken: process.env.TELEGRAM_BOT_TOKEN || '',
  telegramAllowed: (process.env.TELEGRAM_ALLOWED_CHAT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
  telegramVoiceReplies: bool(process.env.TELEGRAM_VOICE_REPLIES, false),

  // Skill Forge: sandboxed toolbox with no network access.
  forgeEnabled: bool(process.env.FORGE_ENABLED, true),
  forgeUrl: (process.env.FORGE_URL || 'http://toolbox:8090').replace(/\/+$/, ''),
  forgeJobsDir: path.resolve(process.env.FORGE_JOBS_DIR || './jobs'),
  forgeOutputFolder: process.env.FORGE_OUTPUT_FOLDER || 'Forge Outputs',

  // v4. Inbox: files dropped here (and app uploads and scans) are renamed and filed into folders by type.
  inboxFolder: process.env.INBOX_FOLDER || 'Inbox',
  autoFile: bool(process.env.AUTO_FILE, true),
  // Morning digest: what's due soon, sent at this time each day (HH:MM, local). "off" turns it off.
  digestTime: (process.env.DIGEST_TIME || '07:30').trim().toLowerCase(),
  // Identity documents (passport, OCI, visa, driving licence) are flagged this many days before expiry.
  idWarnDays: num(process.env.ID_WARN_DAYS, 180),
};

export const SUPPORTED_EXT = new Set([
  '.pdf', '.docx', '.txt', '.md', '.markdown', '.csv', '.json', '.log',
  '.xlsx', '.xlsm', '.pptx', '.odt', '.ods', '.odp', '.html', '.htm', '.eml', '.rtf', '.epub',
  '.png', '.jpg', '.jpeg', '.tif', '.tiff', '.webp',
]);
export const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.tif', '.tiff', '.webp']);
