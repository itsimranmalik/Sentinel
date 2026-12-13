// Web search (your own SearXNG) and web page reading.
// Corpus separation: only the owner's question goes out. Vault text is never added to a web query,
// and web results are never written into the vault index.
import { parseHTML } from 'linkedom';
import { Readability } from '@mozilla/readability';
import { config } from '../config.js';

export class WebUnavailable extends Error {}

async function get(url, { timeoutMs = 15000, headers = {} } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: ctrl.signal, headers, redirect: 'follow' });
  } finally {
    clearTimeout(t);
  }
}

export async function webSearch(query, { n = config.webResults } = {}) {
  if (!config.webEnabled) throw new WebUnavailable('Web search is turned off (WEB_ENABLED=false).');
  if (config.webProvider === 'duckduckgo') return duckSearch(query, n);
  let res;
  try {
    res = await get(`${config.searxngUrl}/search?q=${encodeURIComponent(query)}&format=json&safesearch=1&language=en-GB`);
  } catch (err) {
    throw new WebUnavailable(`Can't reach SearXNG at ${config.searxngUrl} (${err.cause?.code || err.message}).`);
  }
  if (!res.ok) throw new WebUnavailable(`SearXNG returned ${res.status}. Check that JSON output is enabled in its settings.`);
  const json = await res.json();
  const seen = new Set();
  return (json.results || [])
    .filter((r) => r.url && !seen.has(r.url) && seen.add(r.url))
    .slice(0, n)
    .map((r) => ({ title: r.title || r.url, url: r.url, snippet: (r.content || '').slice(0, 500), engine: r.engine }));
}

// Blocks requests to private and local addresses, so a link can't be used to reach things on your network.
function isPublicHost(hostname) {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.ts.net') || !h.includes('.')) return false;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return false;
  }
  if (h.startsWith('[') || h.includes(':')) return false; // raw IPv6
  return true;
}

export async function webFetch(url) {
  if (!config.webEnabled) throw new WebUnavailable('Web access is turned off (WEB_ENABLED=false).');
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('That is not a valid link.');
  }
  if (!['http:', 'https:'].includes(u.protocol) || !isPublicHost(u.hostname)) throw new Error('Only public web pages can be read.');
  let res;
  try {
    res = await get(u.href, { headers: { 'user-agent': 'Mozilla/5.0 (Sentinel personal assistant)', accept: 'text/html,application/xhtml+xml,text/plain' } });
  } catch (err) {
    throw new WebUnavailable(`Couldn't open ${u.hostname} (${err.cause?.code || err.message}).`);
  }
  if (!res.ok) throw new Error(`${u.hostname} returned ${res.status}.`);
  const type = res.headers.get('content-type') || '';
  const body = (await res.text()).slice(0, 3_000_000);
  if (!type.includes('html')) return { title: u.hostname, url: res.url, text: body.slice(0, config.webFetchChars) };
  const { document } = parseHTML(body);
  const article = new Readability(document).parse();
  const text = (article?.textContent || document.body?.textContent || '').replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]+/g, ' ').trim();
  return { title: article?.title || document.title || u.hostname, url: res.url, text: text.slice(0, config.webFetchChars) };
}

export const findUrl = (text) => text.match(/https?:\/\/[^\s<>"')]+/i)?.[0] || null;

// ---------- DuckDuckGo (no setup; used in laptop mode) ----------
// Uses DuckDuckGo's plain HTML page. No account, no API key, no tracking cookies are kept.
export function parseDuckHtml(html, n = 5) {
  const { document } = parseHTML(html);
  const out = [];
  for (const r of document.querySelectorAll('.result')) {
    if (r.classList?.contains('result--ad') || r.querySelector('.badge--ad')) continue;
    const a = r.querySelector('a.result__a');
    if (!a) continue;
    let href = a.getAttribute('href') || '';
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg) href = decodeURIComponent(uddg[1]);
    if (href.startsWith('//')) href = 'https:' + href;
    if (!/^https?:\/\//.test(href) || /duckduckgo\.com\/y\.js/.test(href)) continue;
    const snippet = r.querySelector('.result__snippet')?.textContent?.trim() || '';
    out.push({ title: a.textContent.trim() || href, url: href, snippet: snippet.slice(0, 500), engine: 'duckduckgo' });
    if (out.length >= n) break;
  }
  return out;
}

async function duckSearch(query, n) {
  let res;
  try {
    res = await fetch('https://html.duckduckgo.com/html/', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Sentinel/3', accept: 'text/html' },
      body: new URLSearchParams({ q: query, kl: 'uk-en' }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    throw new WebUnavailable(`Can't reach DuckDuckGo (${err.cause?.code || err.message}). Check the internet connection.`);
  }
  if (!res.ok) throw new WebUnavailable(`DuckDuckGo returned ${res.status}. Try again in a minute.`);
  const results = parseDuckHtml(await res.text(), n);
  if (!results.length) throw new WebUnavailable('DuckDuckGo returned no results (it may be rate limiting). Try again in a minute.');
  return results;
}

export async function webStatus() {
  if (!config.webEnabled) return { enabled: false };
  if (config.webProvider === 'duckduckgo') return { enabled: true, online: true, provider: 'duckduckgo' };
  try {
    const res = await fetch(`${config.searxngUrl}/healthz`, { signal: AbortSignal.timeout(3000) });
    return { enabled: true, online: res.ok, provider: 'searxng' };
  } catch (err) {
    return { enabled: true, online: false, provider: 'searxng', error: err.cause?.code || err.message };
  }
}
