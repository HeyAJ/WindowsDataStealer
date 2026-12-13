// Builds the thermal "fax page" image that both machines animate.
// It is only a picture for the animation: the receiver always gets the original file, byte for byte.
//
// 384 px wide = the dot count of a real 58 mm thermal print head (203 dpi), shown at 2x on screen.
// Pages are turned to 1-bit black/white with Floyd–Steinberg dithering, like thermal paper.

export const DOTS = 384;
const INK = [43, 41, 38];
const INK_CSS = `rgb(${INK.join(',')})`;
const FONT = (px) => `${px}px VT323, ui-monospace, Menlo, monospace`;
const MAX_PAGE_H = DOTS * 3; // very tall pages are cut off on the preview

let pdfjs = null;
async function loadPdfJs() {
  if (!pdfjs) {
    pdfjs = import('../vendor/pdfjs/pdf.min.mjs').then((m) => {
      m.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
      return m;
    });
    pdfjs.catch(() => { pdfjs = null; });
  }
  return pdfjs;
}

export function kindOf({ name = '', type = '' }) {
  const t = type.toLowerCase();
  const n = name.toLowerCase();
  if (t === 'application/pdf' || n.endsWith('.pdf')) return 'pdf';
  if (t.startsWith('image/') || /\.(jpe?g|png|gif|webp|avif|bmp|heic|heif)$/.test(n)) return 'image';
  return 'other';
}

export function fmtSize(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = Math.max(1, Math.round(h));
  return c;
}

async function renderPdf(file, maxPages) {
  const lib = await loadPdfJs();
  const data = new Uint8Array(await file.arrayBuffer());
  const task = lib.getDocument({
    data,
    isEvalSupported: false,
    standardFontDataUrl: new URL('../vendor/pdfjs/standard_fonts/', import.meta.url).href,
  });
  try {
    const doc = await task.promise;
    const total = doc.numPages;
    const pages = [];
    for (let i = 1; i <= Math.min(total, maxPages); i++) {
      const page = await doc.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: DOTS / base.width });
      const c = canvas(DOTS, Math.min(viewport.height, MAX_PAGE_H));
      await page.render({ canvas: c, viewport }).promise;
      page.cleanup();
      pages.push(c);
    }
    return { pages, total };
  } finally {
    task.destroy().catch(() => {}); // frees the worker and memory (pdf.js ≥ 5: destroy lives on the task)
  }
}

async function decodeImage(blob) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(blob); } catch { /* fall back to <img> */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function renderImage(file) {
  const src = await decodeImage(file);
  const w = src.width || src.naturalWidth;
  const h = src.height || src.naturalHeight;
  if (!w || !h) throw new Error('empty image');
  const scale = Math.min(DOTS / w, (DOTS * 1.5) / h);
  const dw = Math.max(1, Math.round(w * scale));
  const dh = Math.max(1, Math.round(h * scale));
  const c = canvas(DOTS, dh);
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, c.width, c.height);
  x.imageSmoothingQuality = 'high';
  x.drawImage(src, Math.round((DOTS - dw) / 2), 0, dw, dh);
  src.close?.();
  return c;
}

// Floyd–Steinberg error diffusion, serpentine scan. Dark dots become ink, light dots
// become transparent so the paper colour shows through.
// Documents get a strong gamma so thin, anti-aliased text stays solid at 384 dots;
// photos get a gentle contrast lift instead.
function dither(c, doc = false) {
  const x = c.getContext('2d', { willReadFrequently: true });
  const { width: w, height: h } = c;
  const img = x.getImageData(0, 0, w, h);
  const d = img.data;
  const lum = new Float32Array(w * h);
  for (let i = 0, j = 0; i < lum.length; i++, j += 4) {
    const a = d[j + 3] / 255;
    const v = (0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2]) * a + 255 * (1 - a);
    lum[i] = doc ? 255 * (v / 255) ** 2.6 : (v - 128) * 1.12 + 140;
  }
  for (let y = 0; y < h; y++) {
    const ltr = (y & 1) === 0;
    const dir = ltr ? 1 : -1;
    for (let k = 0; k < w; k++) {
      const px = ltr ? k : w - 1 - k;
      const i = y * w + px;
      const dark = lum[i] < 128;
      const err = lum[i] - (dark ? 0 : 255);
      const j = i * 4;
      d[j] = INK[0]; d[j + 1] = INK[1]; d[j + 2] = INK[2];
      d[j + 3] = dark ? 255 : 0;
      const fx = px + dir;
      const bx = px - dir;
      if (fx >= 0 && fx < w) lum[i + dir] += err * 7 / 16;
      if (y + 1 < h) {
        if (bx >= 0 && bx < w) lum[i + w - dir] += err * 3 / 16;
        lum[i + w] += err * 5 / 16;
        if (fx >= 0 && fx < w) lum[i + w + dir] += err / 16;
      }
    }
  }
  x.putImageData(img, 0, 0);
}

function fit(x, text, width) {
  if (x.measureText(text).width <= width) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (x.measureText(`${text.slice(0, mid)}…`).width <= width) lo = mid; else hi = mid - 1;
  }
  return `${text.slice(0, lo)}…`;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const pad2 = (n) => String(n).padStart(2, '0');
export const clock = (d = new Date()) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const stamp = (d) => `${pad2(d.getDate())} ${MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(2)}  ${clock(d)}`;

function perforation(x, y) {
  x.save();
  x.fillStyle = INK_CSS;
  for (let px = 0; px < DOTS; px += 12) x.fillRect(px, y, 6, 2);
  x.restore();
}

function barcode(x, y, h, seed) {
  let s = 0;
  for (const ch of seed) s = (Math.imul(s, 31) + ch.charCodeAt(0)) >>> 0;
  let px = 40;
  while (px < DOTS - 40) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    const w = 2 + ((s >>> 16) % 3) * 2;
    if ((s >>> 8) & 1) x.fillRect(px, y, w, h);
    px += w + 2;
  }
}

// Cover sheet for files without a picture preview (Word files, zips, locked PDFs…).
function drawCover(x, y, file, label, note) {
  x.textAlign = 'center';
  x.font = FONT(110);
  x.fillText('FAX', DOTS / 2, y + 112);
  x.font = FONT(26);
  x.fillText(note || 'DOCUMENT ENCLOSED', DOTS / 2, y + 150);
  x.textAlign = 'left';
  x.font = FONT(24);
  const rows = [['NAME', file.name || 'untitled'], ['TYPE', label], ['SIZE', fmtSize(file.size)]];
  rows.forEach(([k, v], i) => {
    const ry = y + 196 + i * 30;
    x.fillText(k, 0, ry);
    x.textAlign = 'right';
    x.fillText(fit(x, v, DOTS - 90), DOTS, ry);
    x.textAlign = 'left';
  });
  barcode(x, y + 290, 40, file.name || 'fax');
}

/**
 * file: a File, or { name, size, type } when only the details are known.
 * Returns a canvas DOTS wide; transparent where the paper shows.
 */
export async function buildPrintout(file, { from = '', when = new Date(), maxPages = 2 } = {}) {
  const kind = kindOf(file);
  let pages = [];
  let total = kind === 'pdf' ? 0 : 1;
  let note = '';
  if (file instanceof Blob) {
    try {
      if (kind === 'pdf') ({ pages, total } = await renderPdf(file, maxPages));
      else if (kind === 'image') pages = [await renderImage(file)];
    } catch (err) {
      pages = [];
      note = err?.name === 'PasswordException' ? 'LOCKED PDF' : 'NO PREVIEW';
    }
  }
  pages.forEach((p) => dither(p, kind === 'pdf'));
  if (document.fonts?.load) await document.fonts.load(FONT(22)).catch(() => {});

  const label = kind === 'pdf' ? 'PDF' : kind === 'image' ? 'PHOTO' : ((file.name || '').split('.').pop() || 'FILE').toUpperCase().slice(0, 8);
  const HEADER = 36;
  const GAP = 30;
  const FOOTER = 70;
  const cover = pages.length ? 0 : 340;
  const more = kind === 'pdf' && total > pages.length && pages.length ? 36 : 0;
  let h = HEADER + FOOTER + cover + more;
  pages.forEach((p, i) => { h += p.height + (i ? GAP : 0); });

  const c = canvas(DOTS, h);
  const x = c.getContext('2d');
  x.fillStyle = INK_CSS;
  x.textBaseline = 'alphabetic';
  x.font = FONT(22);

  // Header line, like the TTI strip a real fax prints at the top of every page.
  x.textAlign = 'left';
  const date = stamp(when);
  x.fillText(date, 0, 22);
  x.textAlign = 'right';
  const room = DOTS - x.measureText(date).width - 14;
  x.fillText(fit(x, from ? `FROM @${from.toUpperCase()}` : 'POCKET FAX', room), DOTS, 22);
  x.fillRect(0, 29, DOTS, 2);

  let y = HEADER;
  pages.forEach((p, i) => {
    if (i) { perforation(x, y + GAP / 2 - 1); y += GAP; }
    x.drawImage(p, 0, y);
    y += p.height;
  });
  if (more) {
    x.textAlign = 'center';
    const n = total - pages.length;
    x.fillText(`+ ${n} MORE PAGE${n === 1 ? '' : 'S'} IN THE FILE`, DOTS / 2, y + 26);
    y += more;
  }
  if (cover) { drawCover(x, y, file, label, note); y += cover; }

  x.fillRect(0, y + 8, DOTS, 2);
  x.textAlign = 'left';
  x.font = FONT(22);
  x.fillText(fit(x, file.name || 'untitled', DOTS), 0, y + 36);
  const pagesTxt = kind === 'pdf' && total ? `${total} PAGE${total === 1 ? '' : 'S'}` : label;
  x.fillText(`${pagesTxt}  ·  ${fmtSize(file.size)}`, 0, y + 62);
  return { canvas: c, pages: total, kind };
}

export function toPng(c) {
  return new Promise((resolve) => c.toBlob((b) => resolve(b), 'image/png'));
}

export function copyCanvas(src) {
  const c = canvas(src.width, src.height);
  c.getContext('2d').drawImage(src, 0, 0);
  return c;
}

// Turn the PNG preview the sender made back into a canvas. Anything odd → null.
export async function decodePreview(blob) {
  if (!blob || blob.size === 0) return null;
  try {
    const img = await decodeImage(blob);
    const w = img.width || img.naturalWidth;
    const h = img.height || img.naturalHeight;
    if (w !== DOTS || !h || h > 6000) { img.close?.(); return null; }
    const c = canvas(w, h);
    c.getContext('2d').drawImage(img, 0, 0);
    img.close?.();
    return c;
  } catch {
    return null;
  }
}
