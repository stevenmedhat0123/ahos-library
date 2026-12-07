// The Alarm section: alarms, a world clock, a stopwatch, a timer and study sessions (Pomodoro). The clock itself lives in alarms.js (it keeps running when this page is left).
import { h } from '../util.js';
import { ic } from '../icons.js';
import { t } from '../i18n.js';
import { state, setSetting } from '../store.js';
import { toast, openSheet, confirmDialog } from '../ui.js';
import { loadCss } from '../lazycss.js';
import { getAlarms, saveAlarms, nextRing, untilText, timer, study, studyCfg, nextPhase, onTick, ring } from '../alarms.js';

const pad = (n) => String(n).padStart(2, '0');
const hms = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`; };
const ZONES = ['Africa/Cairo', 'Asia/Riyadh', 'Asia/Dubai', 'Asia/Baghdad', 'Asia/Kuwait', 'Asia/Qatar', 'Asia/Amman', 'Asia/Beirut', 'Africa/Casablanca', 'Africa/Tunis', 'Africa/Algiers', 'Africa/Khartoum', 'Africa/Lagos', 'Africa/Johannesburg', 'Europe/Istanbul', 'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Europe/Madrid', 'Europe/Rome', 'Europe/Moscow', 'Asia/Tehran', 'Asia/Karachi', 'Asia/Kolkata', 'Asia/Dhaka', 'Asia/Bangkok', 'Asia/Shanghai', 'Asia/Singapore', 'Asia/Tokyo', 'Asia/Seoul', 'Australia/Sydney', 'Pacific/Auckland', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Toronto', 'America/Sao_Paulo', 'America/Mexico_City', 'UTC'];
const cityOf = (z) => z.split('/').pop().replace(/_/g, ' ');
const fmtTime = (ms, zone) => new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', timeZone: zone }).format(ms);
const dayName = (i) => new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(new Date(2024, 0, 7 + i));
const zoneOffsetMin = (zone, ms) => { const f = (z) => new Date(new Date(ms).toLocaleString('en-US', { timeZone: z })).getTime(); return Math.round((f(zone) - f(Intl.DateTimeFormat().resolvedOptions().timeZone)) / 60000); };

export async function renderAlarm() {
  await loadCss('css/alarm.css');
  let tab = 'alarm';
  const root = h('div', { class: 'al' });
  root.refresh = () => {};
  const tabs = h('div', { class: 'al-tabs', role: 'tablist' });
  const pane = h('div', { class: 'al-pane' });
  root.append(tabs, pane);
  let offTick = () => {};
  const TABS = [['alarm', 'alarm'], ['world', 'globe'], ['stopwatch', 'timer'], ['timer', 'hourglass'], ['study', 'book']];

  function paintTabs() {
    tabs.replaceChildren(...TABS.map(([id, icon]) => h('button', { class: 'al-tab' + (tab === id ? ' on' : ''), type: 'button', role: 'tab', 'aria-selected': String(tab === id), dataset: { tab: id }, onClick: () => { tab = id; show(); } }, h('span', { html: ic(icon) }), h('small', null, t('al_t_' + id)))));
  }
  function show() { offTick(); paintTabs(); pane.replaceChildren(); ({ alarm: alarmTab, world: worldTab, stopwatch: stopwatchTab, timer: timerTab, study: studyTab })[tab](); }

  /* ---------------- alarms ---------------- */
  function alarmTab() {
    const list = h('div', { class: 'al-list' });
    const draw = () => {
      const a = getAlarms().filter((x) => !x.once).sort((p, q) => p.h * 60 + p.m - (q.h * 60 + q.m));
      const next = getAlarms().map((x) => nextRing(x)).filter(Boolean).sort((p, q) => p - q)[0];
      head.textContent = next ? t('al_nextIn', { when: untilText(next) }) : t('al_none');
      list.replaceChildren(...a.map((x) => h('div', { class: 'al-card' + (x.on ? '' : ' off'), dataset: { id: x.id } },
        h('button', { class: 'al-main', type: 'button', onClick: () => edit(x) }, h('b', { class: 'al-time' }, `${pad(x.h)}:${pad(x.m)}`),
          h('small', { dir: 'auto' }, (x.label ? x.label + ' · ' : '') + (x.days && x.days.length ? (x.days.length === 7 ? t('al_everyDay') : x.days.map(dayName).join(' ')) : t('al_once')))),
        h('button', { class: 'al-sw' + (x.on ? ' on' : ''), type: 'button', role: 'switch', 'aria-checked': String(!!x.on), 'aria-label': t('al_onOff'), dataset: { sw: x.id }, onClick: () => { saveAlarms(getAlarms().map((y) => (y.id === x.id ? { ...y, on: !y.on } : y))); draw(); } }, h('i')))));
    };
    const head = h('p', { class: 'al-head' });
    pane.append(head, list, h('button', { class: 'al-fab', type: 'button', 'aria-label': t('al_new'), title: t('al_new'), dataset: { act: 'new' }, html: ic('plus'), onClick: () => edit(null) }));
    draw();
    function edit(x) {
      const cur = x || { id: 'a' + Date.now().toString(36), h: 7, m: 0, label: '', days: [], on: true, sound: 'beep' };
      const S = openSheet({ title: x ? t('al_edit') : t('al_new'), className: 'al-sheet' });
      const time = h('input', { class: 'al-timein', type: 'time', value: `${pad(cur.h)}:${pad(cur.m)}`, 'aria-label': t('al_time'), dataset: { f: 'time' } });
      const label = h('input', { class: 'al-in', type: 'text', value: cur.label || '', placeholder: t('al_label'), dir: 'auto', 'aria-label': t('al_label'), dataset: { f: 'label' } });
      const days = new Set(cur.days || []);
      const dayRow = h('div', { class: 'al-days', role: 'group', 'aria-label': t('al_repeat') }, [0, 1, 2, 3, 4, 5, 6].map((d) => h('button', { class: 'al-day' + (days.has(d) ? ' on' : ''), type: 'button', 'aria-pressed': String(days.has(d)), dataset: { d: String(d) }, onClick: (e) => { days.has(d) ? days.delete(d) : days.add(d); e.currentTarget.classList.toggle('on', days.has(d)); e.currentTarget.setAttribute('aria-pressed', String(days.has(d))); } }, dayName(d))));
      const audios = [...state.items.values()].filter((i) => i.kind === 'audio').slice(0, 40);
      const snd = h('select', { class: 'al-in', 'aria-label': t('al_sound'), dataset: { f: 'sound' } }, h('option', { value: 'beep' }, t('al_beep')), audios.length ? h('option', { value: 'random' }, t('al_random')) : null, audios.map((i) => h('option', { value: i.id }, i.name.replace(/\.[^.]+$/, ''))));
      snd.value = cur.sound && [...snd.options].some((o) => o.value === cur.sound) ? cur.sound : 'beep';
      S.body.append(time, label, h('div', { class: 'al-lab' }, t('al_repeat')), dayRow, h('div', { class: 'al-lab' }, t('al_sound')), snd,
        h('button', { class: 'btn primary lg', type: 'button', dataset: { act: 'save' }, onClick: () => {
          const [hh, mm] = (time.value || '07:00').split(':').map(Number);
          const next = { ...cur, h: hh, m: mm, label: label.value.trim(), days: [...days].sort(), sound: snd.value, on: true };
          saveAlarms([...getAlarms().filter((y) => y.id !== cur.id), next]);
          S.close(); draw(); toast(t('al_set', { when: untilText(nextRing(next)) }));
        } }, t('save')),
        x ? h('button', { class: 'btn ghost lg', type: 'button', dataset: { act: 'delete' }, onClick: async () => { if (await confirmDialog({ title: t('al_delQ'), ok: t('delete'), danger: true })) { saveAlarms(getAlarms().filter((y) => y.id !== cur.id)); S.close(); draw(); } } }, t('delete')) : null,
        h('button', { class: 'btn ghost', type: 'button', dataset: { act: 'test' }, onClick: () => ring({ title: t('al_alarm'), label: label.value || t('al_test'), sound: snd.value, snooze: false }) }, t('al_try')));
    }
    offTick = onTick(() => { if (head.isConnected) draw(); });
  }

  /* ---------------- world clock ---------------- */
  function worldTab() {
    const zones = () => (Array.isArray(state.settings.worldClocks) && state.settings.worldClocks.length ? state.settings.worldClocks : ['UTC', 'Europe/London', 'America/New_York']);
    const list = h('div', { class: 'al-list' });
    const draw = (now = Date.now()) => list.replaceChildren(
      h('div', { class: 'al-card here' }, h('div', { class: 'al-main' }, h('small', null, t('al_here')), h('b', { class: 'al-time' }, fmtTime(now))), h('small', null, Intl.DateTimeFormat().resolvedOptions().timeZone)),
      ...zones().map((z) => { const off = zoneOffsetMin(z, now); const dd = new Date(new Date(now).toLocaleString('en-US', { timeZone: z })).getDate() - new Date(now).getDate(); return h('div', { class: 'al-card', dataset: { zone: z } }, h('div', { class: 'al-main' }, h('b', null, cityOf(z)), h('small', null, `${off === 0 ? t('al_same') : (off > 0 ? '+' : '−') + Math.floor(Math.abs(off) / 60) + (Math.abs(off) % 60 ? ':' + pad(Math.abs(off) % 60) : '') + ' ' + t('al_hrs')}${dd ? ' · ' + t(dd > 0 ? 'al_tomorrow' : 'al_yesterday') : ''}`)), h('b', { class: 'al-time' }, fmtTime(now, z)), h('button', { class: 'al-x', type: 'button', 'aria-label': t('delete'), onClick: () => { setSetting('worldClocks', zones().filter((q) => q !== z)); draw(); }, html: ic('close') })); }));
    const sel = h('select', { class: 'al-in', 'aria-label': t('al_addCity'), dataset: { f: 'zone' } }, h('option', { value: '' }, t('al_addCity')), ZONES.map((z) => h('option', { value: z }, cityOf(z) + ' (' + z.split('/')[0] + ')')));
    sel.addEventListener('change', () => { if (sel.value && !zones().includes(sel.value)) setSetting('worldClocks', [...zones(), sel.value]); sel.value = ''; draw(); });
    pane.append(sel, list); draw();
    offTick = onTick((now) => { if (list.isConnected) draw(now); });
  }

  /* ---------------- stopwatch ---------------- */
  function stopwatchTab() {
    let run = false, base = 0, start = 0, raf = 0;
    const laps = [];
    const big = h('div', { class: 'al-big', dataset: { sw: 'display' } }, '00:00.00');
    const lapsEl = h('div', { class: 'al-laps' });
    const val = () => base + (run ? performance.now() - start : 0);
    const fmt = (ms) => `${pad(Math.floor(ms / 60000))}:${pad(Math.floor((ms % 60000) / 1000))}.${pad(Math.floor((ms % 1000) / 10))}`;
    const loop = () => { big.textContent = fmt(val()); if (run && big.isConnected) raf = requestAnimationFrame(loop); };
    const go = h('button', { class: 'btn primary lg', type: 'button', dataset: { act: 'sw-go' }, onClick: () => { if (run) { base = val(); run = false; cancelAnimationFrame(raf); big.textContent = fmt(base); } else { start = performance.now(); run = true; loop(); } paint(); } });
    const lap = h('button', { class: 'btn ghost lg', type: 'button', dataset: { act: 'sw-lap' }, onClick: () => { if (!run) { base = 0; laps.length = 0; big.textContent = fmt(0); } else laps.unshift(val()); paint(); } });
    function paint() {
      go.textContent = run ? t('al_pause') : base ? t('al_resume') : t('al_start'); lap.textContent = run ? t('al_lap') : t('al_reset');
      lap.disabled = !run && !base;
      lapsEl.replaceChildren(...laps.map((ms, i) => { const prev = laps[i + 1] || 0; return h('div', { class: 'al-lapr' }, h('span', null, '#' + (laps.length - i)), h('b', null, fmt(ms - prev)), h('small', null, fmt(ms))); }));
    }
    pane.append(big, h('div', { class: 'al-row2' }, lap, go), lapsEl); paint();
    offTick = () => { run && (base = val(), run = false); cancelAnimationFrame(raf); };
  }

  /* ---------------- timer ---------------- */
  function timerTab() {
    const big = h('div', { class: 'al-big', dataset: { t: 'display' } }, '00:00:00');
    const inH = h('input', { class: 'al-num', type: 'number', min: 0, max: 99, value: 0, inputmode: 'numeric', 'aria-label': t('al_hrs') }), inM = h('input', { class: 'al-num', type: 'number', min: 0, max: 59, value: 5, inputmode: 'numeric', 'aria-label': t('al_mins') }), inS = h('input', { class: 'al-num', type: 'number', min: 0, max: 59, value: 0, inputmode: 'numeric', 'aria-label': t('al_secs') });
    const inputs = h('div', { class: 'al-nums' }, inH, h('span', null, ':'), inM, h('span', null, ':'), inS);
    const label = h('input', { class: 'al-in', type: 'text', placeholder: t('al_label'), dir: 'auto', 'aria-label': t('al_label') });
    const presets = h('div', { class: 'al-days' }, [1, 5, 10, 15, 25, 45].map((m) => h('button', { class: 'al-day', type: 'button', dataset: { preset: String(m) }, onClick: () => { inH.value = Math.floor(m / 60); inM.value = m % 60; inS.value = 0; } }, m + ' ' + t('al_min'))));
    const go = h('button', { class: 'btn primary lg', type: 'button', dataset: { act: 't-go' }, onClick: () => {
      if (timer.endAt) { timer.endAt = 0; } else {
        const ms = ((Number(inH.value) || 0) * 3600 + (Number(inM.value) || 0) * 60 + (Number(inS.value) || 0)) * 1000;
        if (ms <= 0) { toast(t('al_setTime')); return; }
        timer.total = ms; timer.endAt = Date.now() + ms; timer.label = label.value.trim();
      }
      paint();
    } });
    function paint(now = Date.now()) {
      const on = !!timer.endAt;
      big.textContent = on ? hms(timer.endAt - now) : hms(((Number(inH.value) || 0) * 3600 + (Number(inM.value) || 0) * 60 + (Number(inS.value) || 0)) * 1000);
      go.textContent = on ? t('al_cancel') : t('al_start');
      inputs.hidden = presets.hidden = label.hidden = on;
    }
    pane.append(big, inputs, presets, label, go); paint();
    offTick = onTick((now) => { if (big.isConnected) paint(now); });
  }

  /* ---------------- study sessions ---------------- */
  function studyTab() {
    const c = studyCfg();
    const big = h('div', { class: 'al-big', dataset: { s: 'display' } }, '00:00');
    const phase = h('div', { class: 'al-phase' });
    const go = h('button', { class: 'btn primary lg', type: 'button', dataset: { act: 's-go' }, onClick: () => {
      if (!study.on) { study.on = true; study.paused = 0; study.phase = 'focus'; study.endAt = Date.now() + studyCfg().focus * 60000; }
      else if (study.paused) { study.endAt = Date.now() + study.paused; study.paused = 0; } else { study.paused = Math.max(1000, study.endAt - Date.now()); }
      paint();
    } });
    const skip = h('button', { class: 'btn ghost lg', type: 'button', dataset: { act: 's-skip' }, onClick: () => { if (study.on) { nextPhase(false); study.paused = 0; paint(); } } }, t('al_skip'));
    const stop = h('button', { class: 'btn ghost', type: 'button', dataset: { act: 's-stop' }, onClick: () => { study.on = false; study.paused = 0; study.endAt = 0; study.phase = 'focus'; paint(); } }, t('al_end'));
    const field = (key, label, def) => h('label', { class: 'al-cfg' }, h('small', null, label), h('input', { class: 'al-num', type: 'number', min: 1, max: 180, value: Number(state.settings[key]) || def, inputmode: 'numeric', dataset: { cfg: key }, onChange: (e) => { setSetting(key, Math.max(1, Math.min(180, Number(e.target.value) || def))); } }));
    function paint(now = Date.now()) {
      const left = !study.on ? studyCfg().focus * 60000 : study.paused || Math.max(0, study.endAt - now);
      big.textContent = `${pad(Math.floor(left / 60000))}:${pad(Math.floor((left % 60000) / 1000))}`;
      phase.textContent = !study.on ? t('al_ready') : t('al_ph_' + study.phase) + (study.paused ? ' · ' + t('al_paused') : '');
      phase.className = 'al-phase ' + (study.on ? study.phase : '');
      go.textContent = !study.on ? t('al_start') : study.paused ? t('al_resume') : t('al_pause');
      skip.hidden = stop.hidden = !study.on; sess.textContent = t('al_sessions', { n: study.done });
    }
    const sess = h('p', { class: 'al-note' });
    pane.append(phase, big, h('div', { class: 'al-row2' }, skip, go), stop, sess, h('div', { class: 'al-cfgs' }, field('stFocus', t('al_ph_focus'), c.focus), field('stShort', t('al_ph_short'), c.short), field('stLong', t('al_ph_long'), c.long)), h('p', { class: 'al-note' }, t('al_studyNote')));
    paint();
    offTick = onTick((now) => { if (big.isConnected) paint(now); });
  }

  show();
  return root;
}
