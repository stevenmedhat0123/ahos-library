// The on-screen controller: a pad with up / down / left / right, OK and Back that moves a bright focus ring between the buttons and lists of whatever screen is open,
// like a game controller. Touch always keeps working next to it. It hides itself where a controller would only get in the way (the board and the note pages).
// Settings → Control: on / off, and its size.
import { h } from './util.js';
import { ic } from './icons.js';
import { t } from './i18n.js';
import { state } from './store.js';
import { handleBack } from './ui.js';

const FOCUSABLE = 'button, a[href], input, select, textarea, [role=button], [role=tab], [role=radio], [role=checkbox], [role=switch], [role=option], [tabindex]:not([tabindex="-1"]), .nt-row, .tb-row, .hub-tile';
const HIDE_ON = '.bdv, .tnv, .bdv *, .tnv *';
let pad = null, joyActive = null;

const visible = (el) => { const r = el.getBoundingClientRect(); if (r.width < 6 || r.height < 6) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none' && !el.disabled && el.getAttribute('aria-hidden') !== 'true' && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth; };
/** The part of the screen the pad moves in: the top sheet / dialog when there is one, else the open screen. */
const scope = () => { const layers = [...document.querySelectorAll('.layer.in, .layer')]; return layers.length ? layers[layers.length - 1] : document.getElementById('app') || document.body; };
const inPad = (el) => pad && pad.contains(el);

/** The element to move to from `from` in direction (dx, dy): the nearest one lying that way, with a sideways slip counting double. null when there is none. */
export function pickNext(from, list, dx, dy) {
  const a = from.getBoundingClientRect(), ax = a.left + a.width / 2, ay = a.top + a.height / 2;
  let best = null, bs = Infinity;
  for (const el of list) {
    if (el === from) continue;
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    const along = (x - ax) * dx + (y - ay) * dy;
    if (along <= 2) continue;                                   // not that way
    const across = Math.abs(dx ? y - ay : x - ax);
    if (across > along * 2.5 + 40) continue;                    // too far to the side to count as "that way"
    const s = along + across * 2;
    if (s < bs) { bs = s; best = el; }
  }
  return best;
}

function move(dx, dy) {
  const root = scope();
  const list = [...root.querySelectorAll(FOCUSABLE)].filter((el) => !inPad(el) && visible(el));
  if (!list.length) return;
  let cur = joyActive && joyActive.isConnected && visible(joyActive) ? joyActive : (document.activeElement && root.contains(document.activeElement) && document.activeElement !== document.body ? document.activeElement : null);
  if (!cur) { cur = list[0]; }
  else {
    const nx = pickNext(cur, list, dx, dy);
    if (nx) cur = nx;
    else if (dy) { const sc = nearestScroller(cur); if (sc) sc.scrollBy({ top: dy * 160, behavior: 'smooth' }); }      // nothing further that way: scroll a little
  }
  setFocus(cur);
}
function nearestScroller(el) { for (let p = el.parentElement; p; p = p.parentElement) if (p.scrollHeight > p.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(p).overflowY)) return p; return document.scrollingElement; }
function setFocus(el) {
  if (joyActive) joyActive.classList.remove('joy-focus');
  joyActive = el;
  el.classList.add('joy-focus');
  try { el.focus({ preventScroll: true }); } catch { /* not focusable */ }
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
}
function press() {
  const el = joyActive && joyActive.isConnected ? joyActive : document.activeElement;
  if (!el || el === document.body) { move(0, 1); return; }
  if (el.matches('input:not([type=checkbox]):not([type=radio]):not([type=range]), textarea')) { el.focus(); return; }          // a text box: the keyboard opens
  el.click();
}

export function joyEnabled() { return !!state.settings.joy; }
export function applyJoystick() {
  if (typeof document === 'undefined') return;
  const on = joyEnabled();
  if (!pad) {
    const b = (cls, icon, label, fn) => h('button', { class: 'joy-b ' + cls, type: 'button', 'aria-label': label, title: label, dataset: { joy: cls }, html: ic(icon), onPointerDown: (e) => { e.preventDefault(); }, onClick: fn });
    pad = h('div', { class: 'joy', role: 'group', 'aria-label': t('joy_title'), dir: 'ltr' },
      b('up', 'arrowUp', t('joy_up'), () => move(0, -1)), b('left', 'arrowLeft', t('joy_left'), () => move(-1, 0)), b('ok', 'check', t('joy_ok'), () => press()), b('right', 'arrowRight', t('joy_right'), () => move(1, 0)), b('down', 'arrowDown', t('joy_down'), () => move(0, 1)),
      b('back', 'back', t('joy_back'), () => handleBack()));
    document.body.append(pad);
    // it hides on the board and note pages (and comes back when they close)
    new MutationObserver(() => syncHide()).observe(document.body, { childList: true, subtree: true });
  }
  pad.hidden = !on;
  pad.dataset.size = state.settings.joySize || 'm';
  document.documentElement.classList.toggle('joy-on', on);
  if (!on && joyActive) { joyActive.classList.remove('joy-focus'); joyActive = null; }
  syncHide();
}
function syncHide() { if (!pad) return; const busy = !!document.querySelector('.bdv, .tnv'); pad.classList.toggle('away', busy); }
