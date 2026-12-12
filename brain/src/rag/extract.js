// Turns a file into plain text, keeping page numbers for PDFs so answers can cite them.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import mammoth from 'mammoth';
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

  // Text formats
  return [{ page: null, text: buf.toString('utf8') }];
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
