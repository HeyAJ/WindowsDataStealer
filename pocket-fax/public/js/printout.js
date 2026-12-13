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

const pad2 = (n) => String(n).padStart(2, '0');
export const clock = (d = new Date()) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const fmtNum = (n) => (n && n.length === 6 ? `${n.slice(0, 3)} ${n.slice(3)}` : n || '');

function perforation(x, y) {
  x.save();
  x.fillStyle = INK_CSS;
  for (let px = 0; px < DOTS; px += 12) x.fillRect(px, y, 6, 2);
  x.restore();
}

/**
 * The page as it prints: a header strip with the sender's fax number, then the first pages
 * of the PDF or the photo. No cover sheet. Files that can't be pictured (Word, zip, locked
 * PDF…) print just their name and size.
 * file: a File, or { name, size, type } when only the details are known.
 * Returns a canvas DOTS wide; transparent where the paper shows.
 */
export async function buildPrintout(file, { from = '', maxPages = 2 } = {}) {
  const kind = kindOf(file);
  let pages = [];
  let total = kind === 'pdf' ? 0 : 1;
  if (file instanceof Blob) {
    try {
      if (kind === 'pdf') ({ pages, total } = await renderPdf(file, maxPages));
      else if (kind === 'image') pages = [await renderImage(file)];
    } catch {
      pages = [];
    }
  }
  pages.forEach((p) => dither(p, kind === 'pdf'));
  if (document.fonts?.load) await document.fonts.load(FONT(22)).catch(() => {});

  const HEADER = 38;
  const GAP = 30;
  const SLIP = 74;
  let h = HEADER + (pages.length ? 6 : SLIP);
  pages.forEach((p, i) => { h += p.height + (i ? GAP : 0); });

  const c = canvas(DOTS, h);
  const x = c.getContext('2d');
  x.fillStyle = INK_CSS;
  x.textBaseline = 'alphabetic';
  x.textAlign = 'left';
  x.font = FONT(24);
  x.fillText(from ? `FROM ${fmtNum(from)}` : 'POCKET FAX', 0, 23);
  x.fillRect(0, 31, DOTS, 2);

  let y = HEADER;
  pages.forEach((p, i) => {
    if (i) { perforation(x, y + GAP / 2 - 1); y += GAP; }
    x.drawImage(p, 0, y);
    y += p.height;
  });
  if (!pages.length) {
    x.font = FONT(28);
    x.fillText(fit(x, file.name || 'untitled', DOTS), 0, y + 30);
    x.font = FONT(22);
    x.fillText(fmtSize(file.size), 0, y + 58);
  }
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

// ---------- the preview that travels to the other phone ----------
// Thermal paper is pure black/white, so the picture is sent as 1 bit per dot, deflated:
// "PF1" + version + width (u16) + height (u16) + deflate-raw(bits). That's 3–5× smaller than
// a PNG of the same canvas, which matters on a slow line. Browsers without CompressionStream
// send a PNG instead; the receiver accepts both.

const MAGIC = [0x50, 0x46, 0x31, 1];
const MAX_ROWS = 6000;
const canDeflate = () => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

export async function encodePreview(c) {
  if (!canDeflate() || c.width !== DOTS) return toPng(c);
  const { width: w, height: h } = c;
  const px = c.getContext('2d').getImageData(0, 0, w, h).data;
  const row = w >> 3;
  const bits = new Uint8Array(row * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) if (px[(y * w + x) * 4 + 3] > 127) bits[y * row + (x >> 3)] |= 0x80 >> (x & 7);
  }
  const packed = await new Response(new Blob([bits]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer();
  const head = new Uint8Array(8);
  head.set(MAGIC);
  new DataView(head.buffer).setUint16(4, w);
  new DataView(head.buffer).setUint16(6, h);
  return new Blob([head, packed], { type: 'application/x-pocket-fax-preview' });
}

async function inflateLimited(bytes, expected) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const out = new Uint8Array(expected);
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.byteLength > expected) { reader.cancel().catch(() => {}); return null; } // not what it claimed
    out.set(value, n);
    n += value.byteLength;
  }
  return n === expected ? out : null;
}

// Turn the preview the sender made back into a canvas. Anything odd → null.
export async function decodePreview(blob) {
  if (!blob || blob.size < 8) return null;
  try {
    const head = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
    if (MAGIC.every((b, i) => head[i] === b)) {
      if (!canDeflate()) return null;
      const d = new DataView(head.buffer);
      const w = d.getUint16(4);
      const h = d.getUint16(6);
      if (w !== DOTS || !h || h > MAX_ROWS) return null;
      const row = w >> 3;
      const bits = await inflateLimited(await blob.slice(8).arrayBuffer(), row * h);
      if (!bits) return null;
      const c = canvas(w, h);
      const x = c.getContext('2d');
      const img = x.createImageData(w, h);
      const px = img.data;
      for (let y = 0; y < h; y++) {
        for (let i = 0; i < w; i++) {
          if (!(bits[y * row + (i >> 3)] & (0x80 >> (i & 7)))) continue;
          const j = (y * w + i) * 4;
          px[j] = INK[0]; px[j + 1] = INK[1]; px[j + 2] = INK[2]; px[j + 3] = 255;
        }
      }
      x.putImageData(img, 0, 0);
      return c;
    }
    const img = await decodeImage(blob); // PNG from a browser without CompressionStream
    const w = img.width || img.naturalWidth;
    const h = img.height || img.naturalHeight;
    if (w !== DOTS || !h || h > MAX_ROWS) { img.close?.(); return null; }
    const c = canvas(w, h);
    c.getContext('2d').drawImage(img, 0, 0);
    img.close?.();
    return c;
  } catch {
    return null;
  }
}
