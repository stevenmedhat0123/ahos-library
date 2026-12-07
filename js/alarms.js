// The alarm engine: it checks the clock every second for the whole life of the app and rings an alarm, a timer or the end of a study session when its time comes.
// Honest limit: it runs inside the app, so it rings while the app is open or still alive in the background – a phone that has closed the app completely will not
// ring it (that needs the phone's own alarm service, which this build does not include).
import { h } from './util.js';
import { ic } from './icons.js';
import { t } from './i18n.js';
import { state, setSetting, getBlob } from './store.js';
import { sfx } from './sound.js';
import { loadCss } from './lazycss.js';

const DAY = 86400000;
export const getAlarms = () => (Array.isArray(state.settings.alarms) ? state.settings.alarms : []);
export const saveAlarms = (list) => setSetting('alarms', list);

/** The next moment an alarm rings (ms), or 0 when it will not (off, or a one-off whose time has passed today). `after` = now. */
export function nextRing(a, after = Date.now()) {
  if (!a || !a.on) return 0;
  const days = Array.isArray(a.days) && a.days.length ? a.days : null;
  for (let k = 0; k < 8; k++) {
    const d = new Date(after + k * DAY);
    d.setHours(a.h, a.m, 0, 0);
    if (d.getTime() <= after) continue;
    if (!days || days.includes(d.getDay())) return d.getTime();
  }
  return 0;
}
/** "in 6 h 20 min" style text for the next ring. */
export function untilText(ms, now = Date.now()) {
  const m = Math.max(0, Math.round((ms - now) / 60000));
  const d = Math.floor(m / 1440), hh = Math.floor((m % 1440) / 60), mm = m % 60;
  return (d ? t('al_d', { n: d }) + ' ' : '') + (hh ? t('al_h', { n: hh }) + ' ' : '') + t('al_m', { n: mm });
}

/* ---------- timer and study sessions: one of each, kept here so they go on counting when the page is left ---------- */
export const timer = { endAt: 0, total: 0, label: '' };
export const study = { phase: 'focus', endAt: 0, paused: 0, round: 0, done: 0, on: false };
export const studyCfg = () => ({ focus: Number(state.settings.stFocus) || 25, short: Number(state.settings.stShort) || 5, long: Number(state.settings.stLong) || 15 });
const listeners = new Set();
export const onTick = (f) => { listeners.add(f); return () => listeners.delete(f); };

let ringing = null, audio = null, loopT = 0;
const fired = new Map();                // alarm id -> the minute it last rang in

async function pickSound(a) {
  if (!a || !a.sound || a.sound === 'beep') return null;
  const audios = [...state.items.values()].filter((i) => i.kind === 'audio');
  const it = a.sound === 'random' ? audios[Math.floor(Math.random() * audios.length)] : state.items.get(a.sound);
  if (!it) return null;
  try { return await getBlob(it.id); } catch { return null; }
}
/** Rings now: a full-screen card with Stop and Snooze, the chosen sound (a song or voice from the library, random, or the soft beep) until it is stopped. */
export async function ring({ title, label = '', sound = 'beep', snooze = true, onSnooze } = {}) {
  if (ringing) return;
  ringing = true;                                       // (taken at once: a second ring must not start while the style loads)
  try { await loadCss('css/alarm.css'); } catch { /* the card still works, just plainer */ }
  const stop = () => { clearInterval(loopT); loopT = 0; if (audio) { try { audio.pause(); URL.revokeObjectURL(audio.src); } catch { /* gone */ } audio = null; } if (ringing && ringing.remove) ringing.remove(); ringing = null; };
  const card = h('div', { class: 'al-ring', role: 'alertdialog', 'aria-label': title, dataset: { ring: '1' } },
    h('div', { class: 'al-ring-ic', html: ic('alarm') }), h('b', { class: 'al-ring-t' }, title), label ? h('p', { class: 'al-ring-l', dir: 'auto' }, label) : null,
    h('div', { class: 'al-ring-b' },
      snooze ? h('button', { class: 'btn ghost lg', type: 'button', dataset: { act: 'snooze' }, onClick: () => { stop(); onSnooze && onSnooze(); } }, t('al_snooze')) : null,
      h('button', { class: 'btn primary lg', type: 'button', dataset: { act: 'stop' }, onClick: stop }, t('al_stop'))));
  ringing = card;
  document.body.append(card);
  try { navigator.vibrate && navigator.vibrate([400, 200, 400, 200, 400]); } catch { /* no vibration */ }
  try { if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) new Notification(title, { body: label }); } catch { /* none */ }
  const blob = await pickSound({ sound });
  if (blob && ringing === card) { const a = new Audio(URL.createObjectURL(blob)); a.loop = true; audio = a; a.play().catch(() => {}); }
  else { sfx('notify'); loopT = setInterval(() => sfx('notify'), 1800); }
}
export const isRinging = () => !!ringing;

function snoozeAlarm(a) {
  const at = new Date(Date.now() + 5 * 60000);
  const list = getAlarms().filter((x) => x.id !== a.id + '-z');
  list.push({ id: a.id + '-z', h: at.getHours(), m: at.getMinutes(), label: a.label, days: [], on: true, sound: a.sound, once: true });
  saveAlarms(list);
}
function ringAlarm(a) {
  ring({ title: t('al_alarm'), label: a.label || `${String(a.h).padStart(2, '0')}:${String(a.m).padStart(2, '0')}`, sound: a.sound, onSnooze: () => snoozeAlarm(a) });
  if (a.once || !(a.days && a.days.length)) saveAlarms(getAlarms().map((x) => (x.id === a.id ? { ...x, on: false } : x)).filter((x) => !(x.once && x.id === a.id)));    // a one-off alarm switches itself off
}

/** One look at the clock: rings what is due. Exposed for tests; the engine calls it every second. */
export function tick(now = Date.now()) {
  const d = new Date(now), key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}-${d.getMinutes()}`;
  for (const a of getAlarms()) {
    if (!a.on || a.h !== d.getHours() || a.m !== d.getMinutes() || (a.days && a.days.length && !a.days.includes(d.getDay()))) continue;
    if (fired.get(a.id) === key) continue;                     // each alarm rings once in its minute, however many looks at the clock there are
    fired.set(a.id, key);
    ringAlarm(a);
    break;
  }
  if (timer.endAt && now >= timer.endAt) { const lab = timer.label; timer.endAt = 0; ring({ title: t('al_timerDone'), label: lab, snooze: false }); }
  if (study.on && !study.paused && study.endAt && now >= study.endAt) nextPhase(true);
  listeners.forEach((f) => { try { f(now); } catch { /* a view that is gone */ } });
}
export function nextPhase(chime) {
  const c = studyCfg();
  if (study.phase === 'focus') { study.done++; study.round++; study.phase = study.round % 4 === 0 ? 'long' : 'short'; } else study.phase = 'focus';
  study.endAt = Date.now() + c[study.phase] * 60000;
  if (chime) { sfx('notify'); try { navigator.vibrate && navigator.vibrate([200, 100, 200]); } catch { /* none */ } }
}
let started = false;
export function startAlarmEngine() { if (started || typeof window === 'undefined') return; started = true; setInterval(() => tick(), 1000); }
