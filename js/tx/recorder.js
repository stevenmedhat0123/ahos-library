// The voice recorder: a full screen with a big button, a timer and rings that breathe with the voice. Record, pause, stop, listen back,
// then "Use this recording" hands the sound over (the caller turns it into text). Nothing is uploaded here: it only records.
import { h } from '../util.js';
import { ic } from '../icons.js';
import { t } from '../i18n.js';
import { pushLayer } from '../ui.js';
import { clock } from './model.js';

// (a sound-only WebM is named .weba: a .webm name would make the library file it under Videos)
const TYPES = [['audio/webm;codecs=opus', 'weba'], ['audio/webm', 'weba'], ['audio/mp4', 'm4a'], ['audio/ogg;codecs=opus', 'ogg']];

/** The first recording format this phone can write. */
export function pickType() {
  try {
    if (typeof MediaRecorder === 'undefined') return null;
    for (const [mime, ext] of TYPES) if (!MediaRecorder.isTypeSupported || MediaRecorder.isTypeSupported(mime)) return { mime, ext };
    return { mime: '', ext: 'weba' };
  } catch { return null; }
}

/**
 * openRecorder({ onUse({ blob, mime, ext, dur }), onClose, title, sub, script, useLabel })
 * `script` = a text to read aloud, shown while recording (Voice Studio: the sentences a voice is made from). Returns { close() }.
 */
export function openRecorder({ onUse, onClose, title, sub, script, useLabel } = {}) {
  const fmt = pickType();
  const root = h('div', { class: 'tr-rec', role: 'dialog', 'aria-modal': 'true', 'aria-label': title || t('tx_recTitle') });
  const timer = h('div', { class: 'tr-rec-time', dir: 'ltr', 'aria-live': 'off' }, '0:00');
  const status = h('div', { class: 'tr-rec-st', role: 'status' }, t('tx_recTap'));
  const rings = h('div', { class: 'tr-rec-rings' }, h('i', { class: 'r1' }), h('i', { class: 'r2' }), h('i', { class: 'r3' }));
  const main = h('button', { class: 'tr-rec-btn', type: 'button', 'aria-label': t('tx_recStart') }, h('span', { class: 'ic', html: ic('mic') }));
  const stage = h('div', { class: 'tr-rec-stage' }, rings, main);
  const pauseBtn = h('button', { class: 'tr-rec-side', type: 'button', hidden: true, 'aria-label': t('tx_recPause') }, h('span', { html: ic('pause') }), h('b', null, t('tx_recPause')));
  const stopBtn = h('button', { class: 'tr-rec-side stop', type: 'button', hidden: true, 'aria-label': t('tx_recStop') }, h('span', { html: ic('stop') }), h('b', null, t('tx_recStop')));
  const controls = h('div', { class: 'tr-rec-ctl' }, pauseBtn, stopBtn);
  const closeBtn = h('button', { class: 'icon-btn tr-rec-x', type: 'button', 'aria-label': t('close'), html: ic('close'), onClick: () => layer.close() });
  const review = h('div', { class: 'tr-rec-review', hidden: true });
  root.append(...[closeBtn, h('div', { class: 'tr-rec-top' }, h('h2', null, title || t('tx_recTitle')), h('p', null, sub || t('tx_recSub'))), script ? h('div', { class: 'tr-rec-script', dir: 'auto', tabindex: '0', 'aria-label': script.slice(0, 40) }, script) : null, timer, stage, status, controls, review].filter(Boolean));
  document.body.append(root);
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.add('in')));

  let stream = null, rec = null, chunks = [], ctx = null, raf = 0, t0 = 0, acc = 0, state = 'idle', done = false, used = false, url = '';
  const elapsed = () => (state === 'rec' ? acc + (performance.now() - t0) / 1000 : acc);
  const setState = (s) => { state = s; root.dataset.state = s; };
  setState('idle');

  const layer = pushLayer(() => {
    if (done) return;
    done = true;
    cancelAnimationFrame(raf);
    try { if (rec && rec.state !== 'inactive') { rec.ondataavailable = null; rec.onstop = null; rec.stop(); } } catch { /* already stopped */ }
    try { stream && stream.getTracks().forEach((k) => k.stop()); } catch { /* gone */ }
    try { ctx && ctx.close(); } catch { /* gone */ }
    if (url) URL.revokeObjectURL(url);
    root.classList.remove('in');
    setTimeout(() => root.remove(), 260);
    if (!used) onClose && onClose();
  });

  const tick = () => {
    timer.textContent = clock(elapsed());
    raf = requestAnimationFrame(tick);
  };

  /** The rings follow how loud the voice is (read from the microphone stream). */
  function listen(stm) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC();
      const src = ctx.createMediaStreamSource(stm), an = ctx.createAnalyser();
      an.fftSize = 512; src.connect(an);
      const buf = new Uint8Array(an.fftSize);
      let lv = 0;
      const loop = () => {
        if (done) return;
        an.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
        const rms = Math.sqrt(sum / buf.length);
        lv = Math.max(rms * 3.2, lv * 0.86);
        stage.style.setProperty('--lv', state === 'rec' ? Math.min(1, lv).toFixed(3) : '0');
        requestAnimationFrame(loop);
      };
      loop();
    } catch { /* no meter: the timer still runs */ }
  }

  async function begin() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !fmt) { fail('tx_micNone'); return; }
    main.disabled = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      main.disabled = false;
      fail(e && (e.name === 'NotAllowedError' || e.name === 'SecurityError') ? 'tx_micDenied' : 'tx_micNone');
      return;
    }
    if (done) { stream.getTracks().forEach((k) => k.stop()); return; }
    main.disabled = false;
    chunks = []; acc = 0;
    try { rec = new MediaRecorder(stream, fmt.mime ? { mimeType: fmt.mime, audioBitsPerSecond: 64000 } : undefined); } catch { try { rec = new MediaRecorder(stream); } catch { fail('tx_micNone'); return; } }
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onstop = finish;
    rec.start(1000);
    t0 = performance.now(); setState('rec');
    status.textContent = t('tx_recOn');
    main.setAttribute('aria-label', t('tx_recStop'));
    main.querySelector('.ic').innerHTML = ic('stop');
    pauseBtn.hidden = false; stopBtn.hidden = false;
    listen(stream);
    cancelAnimationFrame(raf); tick();
  }

  function fail(key) {
    status.textContent = t(key);
    status.classList.add('bad');
  }

  function pauseResume() {
    if (!rec) return;
    if (state === 'rec') {
      acc = elapsed(); try { rec.pause(); } catch { /* ignore */ }
      setState('pause'); status.textContent = t('tx_recPaused');
      pauseBtn.querySelector('span').innerHTML = ic('mic'); pauseBtn.querySelector('b').textContent = t('tx_recResume');
    } else if (state === 'pause') {
      t0 = performance.now(); try { rec.resume(); } catch { /* ignore */ }
      setState('rec'); status.textContent = t('tx_recOn');
      pauseBtn.querySelector('span').innerHTML = ic('pause'); pauseBtn.querySelector('b').textContent = t('tx_recPause');
    }
  }

  function stop() {
    if (!rec || (state !== 'rec' && state !== 'pause')) return;
    acc = elapsed();
    try { rec.stop(); } catch { finish(); }
  }

  let result = null;
  function finish() {
    cancelAnimationFrame(raf);
    try { stream && stream.getTracks().forEach((k) => k.stop()); } catch { /* gone */ }
    try { ctx && ctx.close(); } catch { /* gone */ }
    ctx = null;
    const type = (rec && rec.mimeType) || fmt.mime || 'audio/webm';
    const blob = new Blob(chunks, { type: type.split(';')[0] || 'audio/webm' });
    const ext = /mp4|aac/.test(type) ? 'm4a' : /ogg/.test(type) ? 'ogg' : 'weba';
    if (!blob.size || acc < 0.4) {
      setState('idle'); reset();
      fail('tx_recShort');
      return;
    }
    result = { blob, mime: blob.type, ext, dur: Math.round(acc * 10) / 10 };
    setState('review');
    url = URL.createObjectURL(blob);
    const audio = h('audio', { class: 'tr-rec-audio', controls: true, src: url, preload: 'metadata' });
    review.replaceChildren(
      audio,
      h('div', { class: 'tr-rec-row' },
        h('button', { class: 'btn ghost lg', type: 'button', onClick: again }, h('span', { html: ic('refresh') }), t('tx_recAgain')),
        h('button', { class: 'btn primary lg', type: 'button', onClick: use }, h('span', { html: ic('check') }), useLabel || t('tx_recUse'))));
    review.hidden = false; controls.hidden = true; stage.hidden = true;
    status.textContent = t('tx_recDone', { d: clock(acc) });
    timer.textContent = clock(acc);
  }

  function reset() {
    pauseBtn.hidden = true; stopBtn.hidden = true;
    main.querySelector('.ic').innerHTML = ic('mic');
    main.setAttribute('aria-label', t('tx_recStart'));
    stage.style.setProperty('--lv', '0');
    timer.textContent = '0:00';
  }

  function again() {
    if (url) { URL.revokeObjectURL(url); url = ''; }
    result = null; chunks = []; acc = 0; rec = null; stream = null;
    review.hidden = true; review.replaceChildren(); controls.hidden = false; stage.hidden = false;
    status.classList.remove('bad'); status.textContent = t('tx_recTap');
    reset(); setState('idle');
  }

  function use() {
    if (!result) return;
    const r = result;
    used = true;                                        // (closing below is not a cancel)
    layer.close();
    onUse && onUse(r);
  }

  main.addEventListener('click', () => { if (state === 'idle') { status.classList.remove('bad'); begin(); } else if (state === 'rec' || state === 'pause') stop(); });
  pauseBtn.addEventListener('click', pauseResume);
  stopBtn.addEventListener('click', stop);

  return { close: () => layer.close(), get state() { return state; } };
}
