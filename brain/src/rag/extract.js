// Turns a file into plain text, keeping page numbers for PDFs so answers can cite them.
import fs from 'node:fs/promises';
import path from 'node:path';
import mammoth from 'mammoth';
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
    return pages;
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
