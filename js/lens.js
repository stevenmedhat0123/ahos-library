// The magnifier lens: a round glass the person drags over anything small or far away.
// What it shows is drawn again at full sharpness by whatever it floats over (the PDF is rendered again from its own vectors and images,
// the board redraws its own pieces) – it is never a blown-up screenshot.
//   openLens({ host, render(ctx, { x, y, D, mag, dpr, night }), night(), onClose }) -> { el, close(), refresh(), setMag(m) }
//   x, y = where the middle of the glass is on the screen (client pixels), D = its diameter in CSS pixels; render draws into ctx (D*dpr px square)
import { h, clamp } from './util.js';
import { ic } from './icons.js';
import { t } from './i18n.js';
import { loadCss } from './lazycss.js';

const KEY = 'ahos.lens';
export const MAGS = [1.5, 2, 3, 4, 6, 8];
export const SIZES = [132, 176, 228];                   // small, medium, large (CSS px)
const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || 'null') || {}; } catch { return {}; } };
const write = (p) => { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* the choice lasts until the screen closes */ } };
let lastCenter = null;                                  // (kept for the next time the lens is opened in this session)

export async function openLens({ host, render, night = () => false, onClose, at = null } = {}) {
  await loadCss('css/lens.css');
  const saved = read();
  const pref = { mag: MAGS.includes(saved.mag) ? saved.mag : 3, size: SIZES[saved.size] ? saved.size : 1 };
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  let alive = true, busy = false, again = false, dragging = null;
  let cx = 0, cy = 0;                                   // the middle of the glass, inside the host

  const cv = h('canvas', { class: 'lens-cv' });
  const off = document.createElement('canvas');          // drawn here first, then copied: no flicker while a new picture is being made
  const glass = h('div', { class: 'lens-glass' }, cv, h('i', { class: 'lens-shine' }));
  const grip = h('button', { class: 'lens-grip', type: 'button', 'aria-label': t('lens_move'), title: t('lens_move') }, h('i'), h('i'), h('i'));
  const magEl = h('b', { class: 'lens-mag', dir: 'ltr' });
  const btn = (cls, label, icon, fn) => h('button', { class: 'lens-b ' + cls, type: 'button', 'aria-label': label, title: label, onClick: fn, html: icon });
  const minus = btn('minus', t('lens_out'), ic('zoomOut'), () => setMag(-1));
  const plus = btn('plus', t('lens_in'), ic('zoomIn'), () => setMag(+1));
  const sizeB = btn('size', t('lens_size'), ic('lensSize'), () => { pref.size = (pref.size + 1) % SIZES.length; write(pref); fit(true); });
  const closeB = btn('close', t('lens_close'), ic('close'), () => close());
  const bar = h('div', { class: 'lens-bar', dir: 'ltr' }, minus, magEl, plus, sizeB, closeB);
  const el = h('div', { class: 'lens', role: 'group', 'aria-label': t('lens_title') }, glass, grip, bar);
  host.append(el);

  const D = () => SIZES[pref.size];
  function place() {
    const d = D(), r = host.getBoundingClientRect(), W = r.width, H = r.height;
    cx = clamp(cx, d / 2 + 4, Math.max(d / 2 + 4, W - d / 2 - 4)); cy = clamp(cy, d / 2 + 4, Math.max(d / 2 + 4, H - d / 2 - 78));      // (the control pill under the glass stays on the screen)
    el.style.transform = `translate3d(${(cx - d / 2).toFixed(1)}px,${(cy - d / 2).toFixed(1)}px,0)`;
  }
  function fit(redraw) {
    const d = D();
    el.style.setProperty('--lz', d + 'px');
    el.classList.toggle('small', d < 150);
    const px = Math.round(d * dpr);
    if (cv.width !== px) { cv.width = px; cv.height = px; off.width = px; off.height = px; }
    place();
    if (redraw) draw();
  }
  function paintMag() {
    magEl.textContent = (pref.mag % 1 ? pref.mag.toFixed(1) : pref.mag) + '×';
    minus.disabled = pref.mag <= MAGS[0]; plus.disabled = pref.mag >= MAGS[MAGS.length - 1];
  }
  function setMag(dir) {
    const i = clamp(MAGS.indexOf(pref.mag) + dir, 0, MAGS.length - 1);
    pref.mag = MAGS[i]; write(pref); paintMag(); draw();
  }

  /** One picture at a time; while it is being made, only the newest wish is remembered. */
  async function draw() {
    if (!alive) return;
    if (busy) { again = true; return; }
    busy = true;
    try {
      do {
        again = false;
        const r = glass.getBoundingClientRect();
        if (!r.width) break;
        const nt = !!night();
        el.classList.toggle('night', nt);
        const c = off.getContext('2d');
        c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, off.width, off.height);
        await render(c, { x: r.left + r.width / 2, y: r.top + r.height / 2, D: r.width, mag: pref.mag, dpr, night: nt });
        if (!alive) break;
        const v = cv.getContext('2d'); v.setTransform(1, 0, 0, 1, 0, 0); v.clearRect(0, 0, cv.width, cv.height); v.drawImage(off, 0, 0);
      } while (again && alive);
    } catch (e) { console.warn('lens', e); } finally { busy = false; }
  }

  /* ----- dragging: the glass or the handle; the finger never has to cover what is being looked at when the handle is used ----- */
  const down = (e) => {
    if (e.button > 0) return;
    e.preventDefault(); e.stopPropagation();
    const r = host.getBoundingClientRect();
    dragging = { id: e.pointerId, dx: e.clientX - r.left - cx, dy: e.clientY - r.top - cy, grip: e.currentTarget === grip };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    el.classList.add('drag');
  };
  const move = (e) => {
    if (!dragging || e.pointerId !== dragging.id) return;
    e.preventDefault();
    const r = host.getBoundingClientRect();
    cx = e.clientX - r.left - dragging.dx; cy = e.clientY - r.top - dragging.dy;
    place(); lastCenter = [cx / r.width, cy / r.height]; draw();
  };
  const up = (e) => { if (dragging && e.pointerId === dragging.id) { dragging = null; el.classList.remove('drag'); draw(); } };
  for (const n of [glass, grip]) { n.addEventListener('pointerdown', down); n.addEventListener('pointermove', move); n.addEventListener('pointerup', up); n.addEventListener('pointercancel', up); }
  for (const ev of ['pointerdown', 'touchstart', 'wheel', 'click']) bar.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
  for (const ev of ['touchstart', 'touchmove', 'wheel']) { glass.addEventListener(ev, (e) => { e.stopPropagation(); if (e.cancelable && ev !== 'touchstart') e.preventDefault(); }, { passive: false }); grip.addEventListener(ev, (e) => e.stopPropagation(), { passive: true }); }
  const onKey = (e) => { if (e.key === 'Escape' && alive) { e.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  const onSize = () => { if (alive) { place(); draw(); } };
  window.addEventListener('resize', onSize);

  function close() {
    if (!alive) return;
    alive = false;
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onSize);
    el.classList.add('out');
    setTimeout(() => el.remove(), 180);
    onClose && onClose();
  }

  const r0 = host.getBoundingClientRect();
  const start = at ? [at[0] / r0.width, at[1] / r0.height] : lastCenter || [0.5, 0.42];
  cx = start[0] * r0.width; cy = start[1] * r0.height;
  paintMag(); fit(false);
  requestAnimationFrame(() => draw());
  return { el, close, refresh: draw, setMag: (m) => { if (MAGS.includes(m)) { pref.mag = m; paintMag(); draw(); } }, get alive() { return alive; }, get center() { return [cx, cy]; } };
}
