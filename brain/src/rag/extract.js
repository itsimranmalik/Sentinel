// Turns a file into plain text, keeping page numbers for PDFs so answers can cite them.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import mammoth from 'mammoth';
import JSZip from 'jszip';
import { parseHTML } from 'linkedom';
import { config, IMAGE_EXT } from '../config.js';
// Mozilla's PDF reader (the one inside Firefox), legacy build for Node.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

// Returns [{ page: number|null, text: string }]
export async function extractText(absPath) {
  const ext = path.extname(absPath).toLowerCase();
  const buf = await fs.readFile(absPath);

  if (ext === '.pdf') {
    const doc = await pdfjs.getDocument({
      data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      isEvalSupported: false,
      useSystemFonts: true,
      verbosity: 0,
    }).promise;
    const pages = [];
    try {
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const content = await page.getTextContent();
        const text = content.items.map((it) => (it.str || '') + (it.hasEOL ? '\n' : ' ')).join('');
        pages.push({ page: i, text });
        page.cleanup();
      }
    } finally {
      await doc.destroy();
    }
    // Scanned pages have no text layer: read them with OCR instead.
    if (config.ocrEnabled) {
      let done = 0;
      for (const p of pages) {
        if (p.text.replace(/\s/g, '').length >= 20 || done >= MAX_OCR_PAGES) continue;
        p.text = await ocrPdfPage(absPath, p.page);
        p.ocr = true;
        done++;
      }
    }
    return pages;
  }

  if (IMAGE_EXT.has(ext)) {
    if (!config.ocrEnabled) return [];
    return [{ page: null, text: await ocrImage(absPath), ocr: true }];
  }

  if (ext === '.docx') {
    const { value } = await mammoth.extractRawText({ buffer: buf });
    return [{ page: null, text: value }];
  }

  if (ext === '.pptx') return readPptx(buf);
  if (ext === '.xlsx' || ext === '.xlsm') return readXlsx(buf);
  if (ext === '.odt' || ext === '.ods' || ext === '.odp') return readOpenDocument(buf);
  if (ext === '.epub') return readEpub(buf);
  if (ext === '.html' || ext === '.htm') return [{ page: null, text: htmlToText(decode(buf)) }];
  if (ext === '.eml') return [{ page: null, text: readEmail(decode(buf)) }];
  if (ext === '.rtf') return [{ page: null, text: rtfToText(buf.toString('latin1')) }];

  // Text formats
  return [{ page: null, text: decode(buf) }];
}

export function clean(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------- OCR (tesseract + poppler, both installed in the container) ----------
const run = promisify(execFile);
const MAX_OCR_PAGES = 200;

async function ocrImage(file) {
  try {
    const { stdout } = await run('tesseract', [file, 'stdout', '-l', config.ocrLang, '--psm', '3'], { timeout: 120000, maxBuffer: 20 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('OCR needs tesseract, which is not installed here');
    throw new Error(`OCR failed: ${String(err.stderr || err.message).slice(0, 200)}`);
  }
}

async function ocrPdfPage(file, page) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-'));
  try {
    await run('pdftoppm', ['-r', '200', '-gray', '-f', String(page), '-l', String(page), '-png', file, path.join(dir, 'p')], { timeout: 120000 });
    const img = (await fs.readdir(dir)).find((f) => f.endsWith('.png'));
    return img ? await ocrImage(path.join(dir, img)) : '';
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('OCR needs poppler-utils, which is not installed here');
    throw err;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ---------- More formats ----------
// Text files may be UTF-8, UTF-16 (common on Windows) or old Windows-1252.
function decode(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le').slice(1);
  if (buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf).swap16().toString('utf16le').slice(1);
  const text = buf.toString('utf8');
  return text.includes('\ufffd') ? buf.toString('latin1') : text.replace(/^\ufeff/, '');
}

const xmlText = (xml) =>
  xml
    .replace(/<(a:br|w:br|text:line-break|br)\b[^>]*\/?>/g, '\n')
    .replace(/<\/(a:p|text:p|text:h|p|div|li|tr|h[1-6])>/g, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ');

const byNumber = (a, b) => Number(a.match(/(\d+)\.xml$/)?.[1] || 0) - Number(b.match(/(\d+)\.xml$/)?.[1] || 0);

// PowerPoint: one "page" per slide, with speaker notes.
async function readPptx(buf) {
  const zip = await JSZip.loadAsync(buf);
  const slides = Object.keys(zip.files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f)).sort(byNumber);
  const out = [];
  for (const [i, f] of slides.entries()) {
    let text = xmlText(await zip.file(f).async('string'));
    const notes = zip.file(f.replace('slides/slide', 'notesSlides/notesSlide'));
    if (notes) text += '\nNotes: ' + xmlText(await notes.async('string'));
    out.push({ page: i + 1, text });
  }
  return out;
}

// Excel: each sheet as rows of tab separated cells (values, not formulas).
async function readXlsx(buf) {
  const zip = await JSZip.loadAsync(buf);
  const shared = [];
  const ss = zip.file('xl/sharedStrings.xml');
  if (ss) for (const m of (await ss.async('string')).matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(xmlText(m[1]).trim());
  const names = [];
  const wb = zip.file('xl/workbook.xml');
  if (wb) for (const m of (await wb.async('string')).matchAll(/<sheet [^>]*name="([^"]+)"/g)) names.push(m[1]);
  const sheets = Object.keys(zip.files).filter((f) => /^xl\/worksheets\/sheet\d+\.xml$/.test(f)).sort(byNumber);
  const out = [];
  for (const [i, f] of sheets.entries()) {
    const xml = await zip.file(f).async('string');
    const rows = [];
    for (const row of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const c of row[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1];
        const body = c[2] || '';
        const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        const inline = body.match(/<is>([\s\S]*?)<\/is>/)?.[1];
        let val = '';
        if (/t="s"/.test(attrs) && v !== undefined) val = shared[Number(v)] ?? '';
        else if (inline) val = xmlText(inline).trim();
        else if (v !== undefined) val = xmlText(v).trim();
        cells.push(val);
      }
      if (cells.some(Boolean)) rows.push(cells.join('\t').replace(/\t+$/, ''));
      if (rows.length >= 5000) break;
    }
    out.push({ page: null, text: `Sheet: ${names[i] || `Sheet ${i + 1}`}\n${rows.join('\n')}` });
  }
  return out;
}

async function readOpenDocument(buf) {
  const zip = await JSZip.loadAsync(buf);
  const content = zip.file('content.xml');
  return content ? [{ page: null, text: xmlText(await content.async('string')) }] : [];
}

async function readEpub(buf) {
  const zip = await JSZip.loadAsync(buf);
  const files = Object.keys(zip.files).filter((f) => /\.(x?html?)$/i.test(f)).sort();
  const out = [];
  for (const f of files) out.push({ page: null, text: htmlToText(await zip.file(f).async('string')) });
  return out;
}

export function htmlToText(html) {
  const { document } = parseHTML(html.includes('<html') ? html : `<html><body>${html}</body></html>`);
  for (const el of document.querySelectorAll('script, style, noscript, svg')) el.remove();
  for (const el of document.querySelectorAll('br')) el.replaceWith('\n');
  for (const el of document.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, h5, h6, section, article')) el.append('\n');
  const title = document.title ? document.title + '\n\n' : '';
  return title + (document.body?.textContent || '');
}

// Saved emails (.eml): the main headers and the readable body.
function readEmail(raw) {
  const split = raw.search(/\r?\n\r?\n/);
  const headerText = raw.slice(0, split).replace(/\r?\n[ \t]+/g, ' ');
  const header = (name) => headerText.match(new RegExp(`^${name}:\\s*(.*)$`, 'im'))?.[1]?.trim() || '';
  const parts = [];
  const walkPart = (text) => {
    const boundary = text.match(/boundary="?([^";\r\n]+)"?/i)?.[1];
    const sep = text.search(/\r?\n\r?\n/);
    const head = text.slice(0, sep);
    const body = text.slice(sep).trim();
    if (boundary && /multipart\//i.test(head)) {
      for (const p of body.split(`--${boundary}`)) if (p.trim() && !p.startsWith('--')) walkPart(p.trim());
      return;
    }
    if (/content-disposition:\s*attachment/i.test(head)) return;
    let content = body;
    if (/content-transfer-encoding:\s*base64/i.test(head)) content = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
    else if (/content-transfer-encoding:\s*quoted-printable/i.test(head))
      content = Buffer.from(body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
    if (/text\/html/i.test(head)) parts.push({ html: true, text: htmlToText(content) });
    else if (/text\/plain/i.test(head) || !/content-type/i.test(head)) parts.push({ html: false, text: content });
  };
  walkPart(raw);
  const body = (parts.find((p) => !p.html) || parts[0])?.text || '';
  return `From: ${header('From')}\nTo: ${header('To')}\nDate: ${header('Date')}\nSubject: ${header('Subject')}\n\n${body}`;
}

function rtfToText(rtf) {
  return rtf
    .replace(/\{\\(?:fonttbl|colortbl|stylesheet|info|pict)(?:[^{}]|\{[^{}]*\})*\}/g, '')
    .replace(/\\par[d]?/g, '\n')
    .replace(/\{\\\*[^{}]*\}/g, '')
    .replace(/\\'([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\u(-?\d+)\??/g, (_, n) => String.fromCharCode((Number(n) + 65536) % 65536))
    .replace(/\\[a-z]+-?\d* ?/gi, '')
    .replace(/[{}]/g, '');
}
