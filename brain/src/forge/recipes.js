// The curated toolbox and the rules every recipe must pass.
// A recipe never runs shell code: each step is one allowlisted program with a list of arguments.
// The same rules are checked again inside the sandbox (toolbox/runner.py) before anything runs.

export const TOOLS = {
  gs: 'Ghostscript. Compress, repair or convert PDFs. Must include -dSAFER -dBATCH -dNOPAUSE and -sOutputFile={output}.',
  qpdf: 'qpdf. Merge, split, rotate or linearise PDFs. Merge: --empty --pages {inputs} -- {output}. Rotate: --rotate=+90 {input} {output}.',
  pdftoppm: 'Poppler. Render PDF pages to images: -png -r 150 {input} {outprefix}.',
  pdftotext: 'Poppler. Extract the text of a PDF: -layout {input} {output}.',
  convert: 'ImageMagick. Resize, compress or convert images, or join images into one PDF: {inputs} {output}.',
  pandoc: 'pandoc. Convert between Markdown, Word (.docx), HTML and plain text: {input} -o {output}.',
  ffmpeg: 'FFmpeg. Convert or compress audio and video: -y -i {input} ... {output}.',
  soffice: 'LibreOffice, headless. Convert Word, Excel or PowerPoint files to PDF: --headless --convert-to pdf --outdir {outdir} {input}.',
  tesseract: 'Tesseract OCR. Image to text: {input} {outbase}. Image to searchable PDF: {input} {outbase} pdf.',
};

export const TOKENS = ['{input}', '{inputs}', '{output}', '{outdir}', '{outprefix}', '{outbase}'];

const BAD_CHARS = /[`;|&\n\r]|\$\(|\.\.|~/;
const BAD_PREFIX = /^(msl|ephemeral|url|http|https|ftp|file|text|label|caption|inline|vid|pango|mvg|@)/i;

// Returns a list of problems. An empty list means the recipe is allowed.
export function checkRecipe(recipe) {
  const problems = [];
  if (!recipe || typeof recipe !== 'object') return ['Recipe is missing'];
  if (!/^[a-z0-9]{1,8}$/i.test(String(recipe.output_ext || ''))) problems.push('output_ext must be a short file extension like pdf');
  if (recipe.input_ext !== undefined && (!Array.isArray(recipe.input_ext) || !recipe.input_ext.every((e) => /^[a-z0-9]{1,8}$/i.test(String(e))))) problems.push('input_ext must be a list of file extensions');
  const steps = Array.isArray(recipe.steps) ? recipe.steps : [];
  if (!steps.length || steps.length > 6) problems.push('A recipe needs 1 to 6 steps');
  steps.forEach((step, i) => {
    const where = `Step ${i + 1}`;
    if (!TOOLS[step?.tool]) {
      problems.push(`${where}: "${step?.tool}" is not in the toolbox`);
      return;
    }
    const args = step.args;
    if (!Array.isArray(args) || !args.length || args.length > 60) {
      problems.push(`${where}: arguments must be a list of 1 to 60 items`);
      return;
    }
    for (const a of args) {
      if (typeof a !== 'string' || a.length > 300) problems.push(`${where}: every argument must be short text`);
      else if (a.startsWith('/') || BAD_CHARS.test(a)) problems.push(`${where}: argument "${a}" is not allowed (paths come only from {input} and {output})`);
      else if (/:\/\//.test(a)) problems.push(`${where}: network addresses are not allowed`);
      else if (step.tool === 'convert' && BAD_PREFIX.test(a)) problems.push(`${where}: ImageMagick argument "${a}" is not allowed`);
      else if (/\{[a-z]+\}/.test(a) && !TOKENS.some((t) => a.includes(t))) problems.push(`${where}: unknown placeholder in "${a}"`);
    }
    const joined = args.join(' ');
    if (step.tool === 'gs') {
      if (!args.includes('-dSAFER')) problems.push(`${where}: Ghostscript must run with -dSAFER`);
      if (/NOSAFER|DELAYSAFER|%pipe|%handle|%os/i.test(joined)) problems.push(`${where}: unsafe Ghostscript option`);
    }
    if (i === 0 && !/\{inputs?\}/.test(joined)) problems.push('The first step must use {input} or {inputs}');
    if (!/\{(output|outdir|outprefix|outbase)\}/.test(joined)) problems.push(`${where}: must write to {output}`);
  });
  return problems;
}

// Vetted recipes that ship with Sentinel. They count as approved.
export const BUILT_IN = [
  {
    name: 'Compress PDF',
    description: 'Make a PDF smaller for email or upload, keeping it readable (150 dpi images).',
    recipe: { input_ext: ['pdf'], output_ext: 'pdf', steps: [{ tool: 'gs', args: ['-dSAFER', '-dBATCH', '-dNOPAUSE', '-dQUIET', '-sDEVICE=pdfwrite', '-dCompatibilityLevel=1.5', '-dPDFSETTINGS=/ebook', '-sOutputFile={output}', '{input}'] }] },
  },
  {
    name: 'Merge PDFs',
    description: 'Join several PDFs into one, in the order given.',
    recipe: { input_ext: ['pdf'], output_ext: 'pdf', steps: [{ tool: 'qpdf', args: ['--empty', '--pages', '{inputs}', '--', '{output}'] }] },
  },
  {
    name: 'Office file to PDF',
    description: 'Convert a Word, Excel or PowerPoint file to PDF.',
    recipe: { input_ext: ['docx', 'doc', 'odt', 'rtf', 'xlsx', 'xls', 'ods', 'pptx', 'ppt', 'odp'], output_ext: 'pdf', steps: [{ tool: 'soffice', args: ['--headless', '--convert-to', 'pdf', '--outdir', '{outdir}', '{input}'] }] },
  },
  {
    name: 'Images to PDF',
    description: 'Put one or more photos or scans into a single PDF.',
    recipe: { input_ext: ['png', 'jpg', 'jpeg', 'tif', 'tiff', 'webp', 'heic'], output_ext: 'pdf', steps: [{ tool: 'convert', args: ['{inputs}', '-auto-orient', '-resize', '2480x3508>', '-quality', '85', '{output}'] }] },
  },
  {
    name: 'Rotate PDF',
    description: 'Turn every page of a PDF a quarter turn clockwise.',
    recipe: { input_ext: ['pdf'], output_ext: 'pdf', steps: [{ tool: 'qpdf', args: ['--rotate=+90', '{input}', '{output}'] }] },
  },
];
