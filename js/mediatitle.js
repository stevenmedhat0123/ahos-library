// The title that is written inside a video or audio file (MP4 / MOV / M4A: the "©nam" or "titl" tag; MKV / WebM: the segment title). Many files have none, and a
// file the phone's picker hands over often has only a number for a name – when the title exists it is a far better name.
const dec = new TextDecoder('utf-8', { fatal: false });
const ascii = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const clean = (s) => String(s || '').replace(/\0/g, '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

/** Walks the boxes of an MP4 buffer looking for a title. */
function mp4Walk(b, start, end, depth) {
  let pos = start;
  while (pos + 8 <= end) {
    let len = u32(b, pos);
    const type = ascii(b, pos + 4);
    let hdr = 8;
    if (len === 1) { len = u32(b, pos + 12); hdr = 16; }           // (64-bit sizes: the low word is enough for a tag box)
    if (len === 0) len = end - pos;
    if (len < hdr || pos + len > end) break;
    const inner = pos + hdr;
    if (type === '\u00a9nam' || type === '©nam') {                 // iTunes-style tag: a "data" box inside
      for (let p = inner; p + 16 <= pos + len;) { const l2 = u32(b, p); if (ascii(b, p + 4) === 'data' && l2 >= 16) { const s = clean(dec.decode(b.subarray(p + 16, p + l2))); if (s) return s; } if (l2 < 8) break; p += l2; }
    } else if (type === 'titl') {                                  // 3GPP: version/flags(4) + language(2) + the text
      const s = clean(dec.decode(b.subarray(inner + 6, pos + len)));
      if (s) return s;
    } else if (depth < 6 && (type === 'moov' || type === 'udta' || type === 'ilst')) {
      const r = mp4Walk(b, inner, pos + len, depth + 1); if (r) return r;
    } else if (depth < 6 && type === 'meta') {                     // a full box: 4 bytes of version/flags first
      const r = mp4Walk(b, inner + 4, pos + len, depth + 1); if (r) return r;
    }
    pos += len;
  }
  return '';
}

async function mp4Title(blob) {
  let pos = 0;
  const size = blob.size;
  for (let guard = 0; pos + 8 <= size && guard < 64; guard++) {
    const h = new Uint8Array(await blob.slice(pos, pos + 16).arrayBuffer());
    let len = u32(h, 0), hdr = 8;
    const type = ascii(h, 4);
    if (len === 1) { len = u32(h, 12); hdr = 16; }
    if (len === 0) len = size - pos;
    if (len < hdr) break;
    if (type === 'moov') {
      const b = new Uint8Array(await blob.slice(pos, pos + Math.min(len, 6 * 1048576)).arrayBuffer());
      return mp4Walk(b, 0, b.length, 0);
    }
    pos += len;
  }
  return '';
}

async function mkvTitle(blob) {
  const b = new Uint8Array(await blob.slice(0, 131072).arrayBuffer());
  let info = -1;
  for (let i = 0; i + 4 < b.length; i++) if (b[i] === 0x15 && b[i + 1] === 0x49 && b[i + 2] === 0xa9 && b[i + 3] === 0x66) { info = i; break; }
  if (info < 0) return '';
  for (let i = info + 4; i + 3 < Math.min(b.length, info + 4096); i++) {
    if (b[i] === 0x7b && b[i + 1] === 0xa9) {
      const first = b[i + 2];
      let n = 1; while (n < 8 && !(first & (0x80 >> (n - 1)))) n++;
      let len = first & (0xff >> n);
      for (let k = 1; k < n; k++) len = len * 256 + b[i + 2 + k];
      const s = clean(dec.decode(b.subarray(i + 2 + n, i + 2 + n + Math.min(len, 400))));
      if (s) return s;
    }
  }
  return '';
}

/** The title inside a video / audio file, or '' (none, or a format that is not read). Never throws. */
export async function mediaTitle(blob) {
  try {
    const n = String((blob && blob.name) || '').toLowerCase(), mt = String((blob && blob.type) || '').toLowerCase();
    if (/\.(mkv|webm)$/.test(n) || /matroska|webm/.test(mt)) return await mkvTitle(blob);
    if (/\.(mp4|m4v|m4a|mov|3gp|3g2)$/.test(n) || /mp4|quicktime|3gpp|m4a/.test(mt) || !n) return await mp4Title(blob);
  } catch { /* unreadable: no title */ }
  return '';
}

/** A name that says nothing: only digits (the media-store number a picker gives), or a camera's default (IMG_1234, VID_2024…, PXL_…). */
export const looksNumeric = (name) => /^(?:\d{5,}|(?:img|vid|pxl|mov|dsc|video|screenrecord|screen_recording|record|rec)[ _-]?[\d_-]{4,})$/i.test(String(name || '').replace(/\.[^.]+$/, '').trim());
export const safeName = clean;
