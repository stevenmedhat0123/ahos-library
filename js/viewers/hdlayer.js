// A sharp layer over the part of a page that is on the screen.
// A page is first drawn as a whole at a modest size (quick, and good for reading it as it is framed). When the picture is enlarged, only what can be
// seen (plus a margin, so a small move keeps showing sharp pixels) is drawn again from the PDF at exactly the sharpness the screen can show, and
// laid over the page. The closer the person looks, the sharper it gets – with no limit set by the size of the whole page.
import { clamp } from '../util.js';

const MAX_PX = 7e6;                                         // the most pixels one such picture may have
const dpr = () => Math.min(window.devicePixelRatio || 1, 3);

/**
 * createHd({ getRegion(n, { u0, v0, u1, v1 }, fullW) -> Promise<canvas>, rtl() })
 *   getRegion draws that part of page n (u, v = 0..1 across the page) as it would look if the whole page were fullW pixels wide.
 */
export function createHd({ getRegion, rtl = () => false }) {
  const layers = new Map();                                 // page element -> { cv, box, full, n }
  const tok = new Map();                                    // page element -> number of the newest request
  const covers = (b, v) => b[0] <= v[0] + 0.002 && b[1] <= v[1] + 0.002 && b[2] >= v[2] - 0.002 && b[3] >= v[3] - 0.002;

  function clear(el) {
    tok.set(el, (tok.get(el) || 0) + 1);                    // whatever is still being drawn for it is no longer wanted
    const L = layers.get(el);
    if (L) { L.cv.remove(); layers.delete(el); }
  }
  function clearAll() { for (const el of new Set([...layers.keys(), ...tok.keys()])) clear(el); }

  /** pageEl: the page's box on the screen; frame: the part of the screen that shows pages (a DOMRect). Draws again only when needed. */
  async function update(el, n, frame, { night = false } = {}) {
    if (!el.isConnected) return false;
    const r = el.getBoundingClientRect();
    const ix0 = Math.max(r.left, frame.left), ix1 = Math.min(r.right, frame.right), iy0 = Math.max(r.top, frame.top), iy1 = Math.min(r.bottom, frame.bottom);
    if (r.width < 8 || r.height < 8 || ix1 - ix0 < 6 || iy1 - iy0 < 6) { clear(el); return false; }
    const want = r.width * dpr();                           // device pixels across the whole page
    const vis = [(ix0 - r.left) / r.width, (iy0 - r.top) / r.height, (ix1 - r.left) / r.width, (iy1 - r.top) / r.height];
    const cur = layers.get(el);
    if (cur && cur.cv.isConnected && cur.n === n && cur.night === night && cur.full >= want * 0.92 && cur.full <= want * 1.9 && covers(cur.box, vis)) return true;     // nothing to redo
    const mx = (vis[2] - vis[0]) * 0.3, my = (vis[3] - vis[1]) * 0.3;
    const box = [clamp(vis[0] - mx, 0, 1), clamp(vis[1] - my, 0, 1), clamp(vis[2] + mx, 0, 1), clamp(vis[3] + my, 0, 1)];
    let full = want;
    const area = (box[2] - box[0]) * full * (box[3] - box[1]) * full * (r.height / r.width);
    if (area > MAX_PX) full *= Math.sqrt(MAX_PX / area);
    const mine = (tok.get(el) || 0) + 1; tok.set(el, mine);
    let cv;
    try { cv = await getRegion(n, { u0: box[0], v0: box[1], u1: box[2], v1: box[3] }, full); } catch (e) { console.warn('hd', e); return false; }
    if (!cv || tok.get(el) !== mine || !el.isConnected) return false;       // a newer request (or a page turn) came while it was being drawn
    const flip = !!rtl();
    cv.className = 'hd-cv';
    cv.style.cssText = `left:${(flip ? 1 - box[2] : box[0]) * 100}%;top:${box[1] * 100}%;width:${(box[2] - box[0]) * 100}%;height:${(box[3] - box[1]) * 100}%${flip ? ';transform:scaleX(-1)' : ''}`;
    const base = el.querySelector(':scope > canvas:not(.hd-cv)');
    if (base) base.after(cv); else el.append(cv);
    if (cur) cur.cv.remove();                                             // the old one stays until the new one is in place: no flicker
    layers.set(el, { cv, box, full, n, night });
    return true;
  }
  return { update, clear, clearAll, has: (el) => layers.has(el) };
}
