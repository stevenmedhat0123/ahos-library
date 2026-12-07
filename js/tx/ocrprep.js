// Getting a photo of text ready for the reader (Tesseract). A phone photo is uneven (a shadow, a bright corner), a little tilted and not sharp; Tesseract
// reads a clean, level, evenly lit page far better than the raw photo. The functions work on plain arrays ({ w, h, gray: Uint8ClampedArray }) so they can be
// tested without a browser; `prepareImage` is the browser part (decode, resize, draw, encode).
export const clamp8 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

/** Grey values from RGBA pixels. */
export function grayOf(rgba, w, h) {
  const g = new Uint8ClampedArray(w * h);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = (rgba[i] * 299 + rgba[i + 1] * 587 + rgba[i + 2] * 114) / 1000;
  return g;
}
export const meanOf = (g) => { let s = 0; for (let i = 0; i < g.length; i += 7) s += g[i]; return s / Math.ceil(g.length / 7); };

/** Box blur by an integral image (fast at any radius). Returns Float32Array. */
export function boxBlur(src, w, h, r) {
  const W = w + 1, I = new Float64Array(W * (h + 1));
  for (let y = 0; y < h; y++) { let row = 0; for (let x = 0; x < w; x++) { row += src[y * w + x]; I[(y + 1) * W + x + 1] = I[y * W + x + 1] + row; } }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      out[y * w + x] = (I[y1 * W + x1] - I[y0 * W + x1] - I[y1 * W + x0] + I[y0 * W + x0]) / ((x1 - x0) * (y1 - y0));
    }
  }
  return out;
}

/** Light text on a dark page is turned round (dark text on light is what the reader knows). */
export function darkOnLight(g) { if (meanOf(g) >= 120) return g; const o = new Uint8ClampedArray(g.length); for (let i = 0; i < g.length; i++) o[i] = 255 - g[i]; return o; }

/** Evens out the lighting: every pixel is divided by the page's own local brightness (a big soft blur of the picture), so a shadow or a bright corner
 *  disappears and the paper is white everywhere while the ink stays dark. Then the contrast is stretched between the 1st and 99th percentile. */
export function flatten(g, w, h) {
  // blur a small copy (fast), the radius is about a twentieth of the page so letters (much smaller) are not part of the "background"
  const k = Math.max(1, Math.floor(Math.max(w, h) / 600));
  const sw = Math.max(1, Math.floor(w / k)), sh = Math.max(1, Math.floor(h / k));
  const small = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) small[y * sw + x] = g[Math.min(h - 1, y * k) * w + Math.min(w - 1, x * k)];
  const bg = boxBlur(small, sw, sh, Math.max(4, Math.round(Math.max(sw, sh) / 22)));
  const out = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(sh - 1, Math.floor(y / k));
    for (let x = 0; x < w; x++) {
      const b = Math.max(40, bg[sy * sw + Math.min(sw - 1, Math.floor(x / k))]);
      out[y * w + x] = clamp8((g[y * w + x] * 255) / b);
    }
  }
  const hist = new Uint32Array(256);
  for (let i = 0; i < out.length; i++) hist[out[i]]++;
  let acc = 0, lo = 0, hi = 255;
  const n = out.length;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.01) { lo = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.01) { hi = v; break; } }
  const span = Math.max(30, hi - lo);
  for (let i = 0; i < out.length; i++) out[i] = clamp8(((out[i] - lo) * 255) / span);
  return out;
}

/** Black and white by each pixel's own neighbourhood (Bradley's adaptive threshold): copes with what is left of uneven light and thin strokes. */
export function binarize(g, w, h, { frac = 0.14 } = {}) {
  const r = Math.max(8, Math.round(Math.min(w, h) / 24));
  const m = boxBlur(g, w, h, r);
  const out = new Uint8ClampedArray(w * h);
  for (let i = 0; i < out.length; i++) out[i] = g[i] < m[i] * (1 - frac) ? 0 : 255;
  return out;
}

/** The tilt of the lines of text in degrees (positive = the text runs downwards to the right), from -10 to +10: the angle at which the dark pixels pile up
 *  in the fewest, sharpest rows. 0 when there is too little to tell. */
export function estimateSkew(bin, w, h) {
  const pts = [];
  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 60000)));
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) if (bin[y * w + x] === 0) pts.push(x, y);
  const n = pts.length / 2;
  if (n < 200) return 0;
  const diag = Math.ceil(Math.hypot(w, h));
  const score = (deg) => {
    const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    const off = Math.ceil(diag / step) + 1, bins = new Float64Array(off * 2 + 2);          // bins as wide as the sampling step, so the grid of sampled points does not favour 0 degrees
    for (let i = 0; i < pts.length; i += 2) bins[Math.round((pts[i + 1] * c - pts[i] * s) / step) + off]++;
    let sc = 0;
    for (let i = 0; i < bins.length; i++) sc += bins[i] * bins[i];
    return sc;
  };
  let best = 0, bs = -1;
  for (let d = -10; d <= 10.001; d += 0.5) { const sc = score(d); if (sc > bs) { bs = sc; best = d; } }
  let fine = best, fs = bs;
  for (let d = best - 0.5; d <= best + 0.5001; d += 0.1) { const sc = score(d); if (sc > fs) { fs = sc; fine = d; } }
  if (score(0) >= fs * 0.995) return 0;                              // nothing gained by turning it
  return Math.round(fine * 10) / 10;
}

/** Mean confidence (0-100) of the words of a Tesseract result, weighting longer words more; falls back to the page confidence. */
export function confidenceOf(data) {
  let sum = 0, wt = 0;
  for (const b of (data && data.blocks) || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) for (const w of l.words || []) {
    const len = String(w.text || '').replace(/\s/g, '').length;
    if (len) { sum += (Number(w.confidence) || 0) * Math.min(len, 8); wt += Math.min(len, 8); }
  }
  return wt ? sum / wt : Number(data && data.confidence) || 0;
}

/** The text of a result from its blocks: paragraphs separated by a blank line, lines by a line break; a line that is only a few low-confidence marks
 *  (a smudge, a page edge, a staple) is left out. Without blocks the plain text is tidied. */
export function textOf(data) {
  const paras = [];
  for (const b of (data && data.blocks) || []) for (const p of b.paragraphs || []) {
    const lines = [];
    for (const l of p.lines || []) {
      const t = String(l.text || (l.words || []).map((w) => w.text).join(' ')).replace(/[ \t]+/g, ' ').trim();
      if (!t) continue;
      const conf = Number(l.confidence != null ? l.confidence : confidenceOf({ blocks: [{ paragraphs: [{ lines: [l] }] }] }));
      if (t.replace(/[\s\p{P}\p{S}]/gu, '').length <= 2 && conf < 60) continue;       // marks, not words
      if (conf < 25 && t.length < 6) continue;
      lines.push(t);
    }
    if (lines.length) paras.push(lines.join('\n'));
  }
  const text = paras.length ? paras.join('\n\n') : String((data && data.text) || '');
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/* ------------------------------------------------------------------ browser part */
/**
 * The photo in two forms ready for the reader: `soft` (levelled grey, lit evenly, straightened) and `hard` (the same in pure black and white).
 * Resolves { soft: Blob, hard: Blob, w, h, skew }. Throws when the picture cannot be decoded.
 */
export async function prepareImage(blob) {
  const bmp = await createImageBitmap(blob);                         // the browser applies the photo's own rotation (EXIF)
  const big = Math.max(bmp.width, bmp.height);
  const k = big < 2200 ? Math.min(3, 2400 / big) : big > 3600 ? 3600 / big : 1;           // letters should be big enough to read, the picture small enough for memory
  let w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const g = cv.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  g.drawImage(bmp, 0, 0, w, h);
  if (bmp.close) bmp.close();
  let gray = flatten(darkOnLight(grayOf(g.getImageData(0, 0, w, h).data, w, h)), w, h);
  const skew = estimateSkew(binarize(gray, w, h), w, h);
  if (Math.abs(skew) >= 0.3) {                                        // straighten: draw the levelled picture turned the other way on white paper
    const src = new ImageData(w, h);
    for (let i = 0, j = 0; j < gray.length; i += 4, j++) { src.data[i] = src.data[i + 1] = src.data[i + 2] = gray[j]; src.data[i + 3] = 255; }
    const tmp = document.createElement('canvas'); tmp.width = w; tmp.height = h; tmp.getContext('2d').putImageData(src, 0, 0);
    g.save(); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
    g.translate(w / 2, h / 2); g.rotate((-skew * Math.PI) / 180); g.drawImage(tmp, -w / 2, -h / 2);
    g.restore();
    gray = grayOf(g.getImageData(0, 0, w, h).data, w, h);
  }
  const put = (arr) => {
    const im = new ImageData(w, h);
    for (let i = 0, j = 0; j < arr.length; i += 4, j++) { im.data[i] = im.data[i + 1] = im.data[i + 2] = arr[j]; im.data[i + 3] = 255; }
    g.putImageData(im, 0, 0);
    return new Promise((res) => cv.toBlob((b) => res(b || blob), 'image/png'));
  };
  const soft = await put(gray);
  const hard = await put(binarize(gray, w, h));
  return { soft, hard, w, h, skew };
}
