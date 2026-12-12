// Splits text into overlapping pieces of roughly chunkChars characters (about 800 tokens).
// Breaks on paragraph, then sentence, then word boundaries so passages read naturally.
import { config } from '../config.js';

function splitLong(text, size) {
  const out = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = rest.lastIndexOf('. ', size) + 1;
    if (cut < size * 0.5) cut = rest.lastIndexOf(' ', size);
    if (cut < size * 0.5) cut = size;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

// pages: [{ page, text }] -> [{ page, text }]
export function chunkPages(pages, size = config.chunkChars, overlap = config.chunkOverlap) {
  const chunks = [];
  for (const { page, text } of pages) {
    if (!text) continue;
    const paras = text.split(/\n{2,}/).flatMap((p) => (p.length > size ? splitLong(p, size) : [p]));
    let current = '';
    for (const para of paras) {
      if (current && current.length + para.length + 2 > size) {
        chunks.push({ page, text: current });
        // Carry the tail of the previous chunk forward so facts on a boundary aren't lost.
        const tail = current.slice(-overlap);
        const start = tail.indexOf(' ');
        current = (start >= 0 ? tail.slice(start + 1) : tail) + '\n\n' + para;
      } else {
        current = current ? current + '\n\n' + para : para;
      }
    }
    if (current.trim()) chunks.push({ page, text: current.trim() });
  }
  return chunks.filter((c) => c.text.replace(/\s/g, '').length >= 20);
}
