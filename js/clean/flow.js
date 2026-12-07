// The noise isolator, from the first tap to the clean file:
//   startClean()                which recording? (record now / pick from the phone), or `{ id }` / `{ file }` when it is already chosen
//   prepare(src)                the phone listens first (how noisy is it, is there a hum), proposes how much to take out; a video can come back as a video
//   run(...)                    the progress screen -> the clean sound (or video) is saved in the library -> before / after
// The original is never touched: the clean one is a new item.
import { h, fmtBytes, stripExt } from '../util.js';
import { ic } from '../icons.js';
import { t } from '../i18n.js';
import { state, getBlob, updateItem } from '../store.js';
import { openSheet, toast } from '../ui.js';
import { importFiles, pickFiles } from '../import.js';
import { loadCss } from '../lazycss.js';
import { runScreen } from '../tx/flow.js';
import { clock } from '../tx/model.js';
import { decodeMono, toWav, stamp } from '../vs/audio.js';
import { denoise, measureNoise, LEVEL_IDS, MAX_SECONDS } from './denoise.js';
import { sfx } from '../sound.js';

const RATE = 24000;
const PHASES = { prepare: 'cl_ph_decode', clean: 'cl_ph_clean', mux: 'cl_ph_video', save: 'cl_ph_save' };
const sane = (s) => String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
const kindOf = (f) => ((f.type && f.type.startsWith('video')) || /\.(mp4|webm|mov|mkv|3gp)$/i.test(f.name || '') ? 'video' : 'audio');
const looksLikeSound = (f) => /^(audio|video)\//.test(f.type || '') || /\.(wav|mp3|m4a|aac|ogg|opus|weba|webm|mp4|3gp|amr|flac|mov|mkv)$/i.test(f.name || '');
const errCode = (e) => (e && ['decode', 'empty', 'too_long', 'cancelled', 'mux'].includes(e.code) ? e.code : 'other');
const errText = (e) => t('cl_err_' + errCode(e), { m: Math.round(MAX_SECONDS / 60) });
/** How much to propose for what the phone heard. */
export const proposeLevel = (m) => (m && m.snr < 8 ? 'strong' : m && m.noisy ? 'normal' : 'light');

/* ---------------------------------------------------------------- entry */
/** startClean({ id } | { file, name, dur } | {}, { onDone }) */
export async function startClean(o = {}) {
  await Promise.all([loadCss('css/tx.css'), loadCss('css/clean.css')]);
  if (o.id) {
    const it = state.items.get(o.id);
    if (!it || !['audio', 'video'].includes(it.kind)) return;
    return prepare({ id: it.id, name: stripExt(it.name), dur: it.meta && it.meta.duration, size: it.size, kind: it.kind, folderId: it.folderId || null }, o);
  }
  if (o.file) return prepare({ file: o.file, name: o.name || stripExt(o.file.name), dur: o.dur || 0, size: o.file.size, kind: kindOf(o.file) }, o);
  const S = openSheet({ title: t('cl_pickTitle'), className: 'tr-sheet cl-sheet' });
  const rec = h('button', { class: 'tr-opt', type: 'button', dataset: { act: 'record' }, onClick: async () => {
    S.close();
    const { openRecorder } = await import('../tx/recorder.js');
    openRecorder({ title: t('cl_recTitle'), sub: t('cl_recSub'), onUse: ({ blob, ext, mime, dur }) => {
      const name = `${t('tx_recName')} ${stamp()}`;
      prepare({ file: new File([blob], `${name}.${ext}`, { type: mime || blob.type }), name, dur, size: blob.size, kind: 'audio' }, o);
    } });
  } }, h('span', { class: 'tr-opt-ic', html: ic('mic') }), h('span', { class: 'tr-opt-tx' }, h('b', null, t('cl_recNow')), h('small', null, t('cl_recNowS'))));
  const pick = h('button', { class: 'tr-opt', type: 'button', dataset: { act: 'pick' }, onClick: async () => {
    const f = (await pickFiles({ accept: 'audio/*,video/*', multiple: false }))[0];
    if (!f) return;
    if (!looksLikeSound(f)) { toast(t('cl_wrongFile')); return; }
    S.close();
    prepare({ file: f, name: stripExt(f.name), dur: 0, size: f.size, kind: kindOf(f) }, o);
  } }, h('span', { class: 'tr-opt-ic', html: ic('upload') }), h('span', { class: 'tr-opt-tx' }, h('b', null, t('cl_pick')), h('small', null, t('cl_pickS'))));
  S.body.append(rec, pick, h('p', { class: 'tr-note' }, t('cl_note')));
}

/* ---------------------------------------------------------------- the "what with" sheet */
async function prepare(src, o) {
  let level = 'normal', found = null, problem = null, out = 'audio', started = false;
  const S = openSheet({ title: t('cl_prepTitle'), tall: true, className: 'tr-sheet cl-sheet' });
  const blobP = src.file ? Promise.resolve(src.file) : getBlob(src.id);
  const decodeP = blobP.then((b) => { if (!b) throw Object.assign(new Error('decode'), { code: 'decode' }); return decodeMono(b, RATE, MAX_SECONDS); });
  decodeP.then((d) => { found = measureNoise(d.pcm, d.rate); level = proposeLevel(found); if (!src.dur) src.dur = d.dur; paint(); }).catch((e) => { problem = e; paint(); });

  const head = h('div', { class: 'tr-prep-head voice' },
    h('span', { class: 'tr-ico', html: ic(src.kind === 'video' ? 'video' : 'mic') }),
    h('div', { class: 'tr-prep-nm' }, h('b', { dir: 'auto' }, src.name), h('small', { class: 'cl-meta' })));
  const meta = head.querySelector('.cl-meta');
  const heard = h('div', { class: 'cl-heard', role: 'status', 'aria-live': 'polite' });
  const lvlBox = h('div', { class: 'cl-levels' });
  const outBox = h('div', { class: 'cl-out' });
  const go = h('button', { class: 'btn primary lg tr-go', type: 'button', onClick: () => start() }, h('span', { html: ic('sparkle') }), t('cl_start'));

  function paint() {
    meta.textContent = [t(src.kind === 'video' ? 'cl_srcVideo' : 'cl_srcAudio'), src.dur ? clock(src.dur) : '', src.size ? fmtBytes(src.size) : ''].filter(Boolean).join(' · ');
    // what the phone heard
    heard.className = 'cl-heard' + (problem ? ' bad' : found ? (found.noisy ? ' noisy' : ' quiet') : ' wait');
    heard.replaceChildren(...(problem ? [h('span', { class: 'cl-heard-ic', html: ic('info') }), h('p', null, errText(problem))]
      : !found ? [h('span', { class: 'cl-heard-ic spin', html: ic('refresh') }), h('p', null, t('cl_listening'))]
      : [h('span', { class: 'cl-heard-ic', html: ic(found.noisy ? 'info' : 'check') }),
        h('p', null, t(found.noisy ? 'cl_found_noisy' : 'cl_found_quiet', { n: Math.max(0, Math.round(found.snr)) }), found.hum ? h('span', { class: 'cl-hum' }, ' ' + t('cl_found_hum', { hz: found.hum })) : null)]));
    // how much
    lvlBox.replaceChildren(h('div', { class: 'tr-lab' }, t('cl_strength')), h('div', { class: 'tr-chips' }, LEVEL_IDS.map((l) =>
      h('button', { class: 'tr-chip' + (level === l ? ' on' : ''), type: 'button', dataset: { level: l }, 'aria-pressed': String(level === l), onClick: () => { level = l; paint(); } },
        h('b', null, t('cl_c_' + l)), h('small', null, t('cl_lvlS_' + l))))));
    // a video: only the sound, or the video again with the clean sound (that takes as long as the video)
    outBox.replaceChildren();
    outBox.hidden = src.kind !== 'video';
    if (src.kind === 'video') {
      outBox.append(h('div', { class: 'tr-lab' }, t('cl_result')), h('div', { class: 'tr-chips' }, ['audio', 'video'].map((k) =>
        h('button', { class: 'tr-chip' + (out === k ? ' on' : ''), type: 'button', dataset: { out: k }, 'aria-pressed': String(out === k), onClick: () => { out = k; paint(); } },
          h('b', null, t('cl_out_' + k)), h('small', null, t('cl_outS_' + k))))));
    }
    go.disabled = started || !found;
  }
  paint();
  S.body.append(head, heard, lvlBox, outBox, h('p', { class: 'tr-note' }, t('cl_note')), go);

  async function start() {
    if (started || !found) return;
    started = true;
    S.close();
    await run(src, { level, out: src.kind === 'video' ? out : 'audio', decodeP, blobP, o });
  }
}

/* ---------------------------------------------------------------- the run */
async function run(src, j) {
  const ctl = new AbortController();
  const screen = runScreen({ src: 'voice', engine: 'device', label: t('cl_title'), phases: PHASES, keep: t('cl_keepOpen'), onCancel: () => ctl.abort() });
  try {
    const d = await j.decodeP;
    const rep = await denoise(d.pcm, d.rate, { level: j.level, signal: ctl.signal, onProgress: (p) => screen.set({ phase: 'clean', pct: p * (j.out === 'video' ? 0.3 : 0.92) }) });
    let blob, ext, type;
    if (j.out === 'video') {
      const { muxVideo, canMux } = await import('../vs/mux.js');
      if (canMux()) {
        const m = await muxVideo(await j.blobP, rep.pcm, d.rate, { signal: ctl.signal, onProgress: (p) => screen.set({ phase: 'mux', pct: 0.3 + p * 0.65 }) }).catch((e) => { if (e && e.code === 'cancelled') throw e; toast(t('cl_err_mux')); return null; });
        if (m) { blob = m.blob; ext = m.ext; type = 'video/webm'; }
      } else toast(t('cl_err_mux'));
    }
    if (!blob) { blob = toWav(rep.pcm, d.rate); ext = 'wav'; type = 'audio/wav'; }
    screen.set({ phase: 'save', pct: 0.97 });
    const name = `${sane(src.name) || t('cl_title')} ${t('cl_suffix')}`;
    const r = await importFiles([new File([blob], `${name}.${ext}`, { type })], src.folderId || null, { quiet: true, noSubs: true });
    const id = (r.ids || [])[0];
    if (!id) throw Object.assign(new Error('save'), { code: 'other' });
    updateItem(id, { clean: { level: j.level, from: src.name, at: Date.now(), floorBefore: rep.floorBefore, floorAfter: rep.floorAfter, hum: rep.hum } });
    screen.end();
    sfx('open');
    doneSheet(id, { src, rep, level: j.level, video: ext === 'webm', onDone: j.o && j.o.onDone });
  } catch (e) {
    screen.end();
    if (e && e.code === 'cancelled') { toast(t('cl_err_cancelled')); return; }
    failSheet(e, src, j);
  }
}

/* ---------------------------------------------------------------- before and after */
function doneSheet(id, { src, rep, level, video, onDone }) {
  const it = state.items.get(id);
  const S = openSheet({ title: t('cl_doneTitle'), className: 'tr-sheet cl-sheet cl-done' });
  const drop = Math.max(0, Math.round((rep.floorBefore || 0) - (rep.floorAfter || 0)));
  const media = h(video ? 'video' : 'audio', { class: 'cl-player', controls: true, preload: 'auto', playsinline: true });
  let urlA = '', urlB = '', which = 'after';
  const tabs = h('div', { class: 'cl-ab', role: 'group', 'aria-label': t('cl_compare') });
  const btn = (k) => h('button', { class: 'cl-ab-b' + (which === k ? ' on' : ''), type: 'button', dataset: { ab: k }, 'aria-pressed': String(which === k), onClick: () => swap(k) }, t('cl_' + k));
  const paintTabs = () => tabs.replaceChildren(btn('before'), btn('after'));
  // the same moment in both: switching keeps the place and whether it is playing
  function swap(k) {
    if (k === which || !urlA) return;
    const at = media.currentTime, playing = !media.paused;
    which = k; paintTabs();
    media.src = k === 'after' ? urlA : urlB;
    media.addEventListener('loadedmetadata', () => { try { media.currentTime = at; } catch { /* a stream that cannot seek */ } if (playing) media.play().catch(() => {}); }, { once: true });
  }
  Promise.all([getBlob(id), src.file ? Promise.resolve(src.file) : getBlob(src.id)]).then(([a, b]) => {
    if (a) { urlA = URL.createObjectURL(a); media.src = urlA; }
    if (b) urlB = URL.createObjectURL(b);
  });
  const free = () => { try { media.pause(); } catch { /* gone */ } for (const u of [urlA, urlB]) if (u) URL.revokeObjectURL(u); };
  paintTabs();
  S.body.append(...[
    h('div', { class: 'cl-done-head' }, h('span', { class: 'cl-done-ic', html: ic('check') }), h('div', null, h('b', { dir: 'auto' }, it ? stripExt(it.name) : ''), h('small', null, t('cl_doneSub', { level: t('cl_c_' + level) })))),
    tabs, media,
    h('p', { class: 'cl-report' }, drop >= 2 ? t('cl_drop', { n: drop }) : t('cl_dropNone'), rep.hum ? ' ' + t('cl_humGone', { hz: rep.hum }) : ''),
    h('button', { class: 'btn primary lg tr-go', type: 'button', onClick: async () => { free(); S.close(); (await import('../tx/flow.js')).beginTranscription({ id }); } }, h('span', { html: ic('txt') }), t('cl_transcribe')),
    h('div', { class: 'cl-done-row' },
      h('button', { class: 'btn ghost', type: 'button', onClick: async () => { free(); S.close(); (await import('../viewers/index.js')).openItem(id); } }, h('span', { html: ic('play') }), t('cl_open')),
      h('button', { class: 'btn ghost', type: 'button', onClick: async () => { const { exportItem } = await import('../actions.js'); exportItem(id); } }, h('span', { html: ic('share') }), t('share')),
      h('button', { class: 'btn ghost', type: 'button', onClick: () => { free(); S.close(); startClean({ onDone }); } }, h('span', { html: ic('refresh') }), t('cl_another')))].filter(Boolean));
  onDone && onDone(id);
}

function failSheet(e, src, j) {
  const S = openSheet({ title: t('cl_failTitle'), className: 'tr-sheet cl-sheet' });
  S.body.append(h('p', { class: 'cl-fail', role: 'alert' }, errText(e)),
    h('button', { class: 'btn primary lg tr-go', type: 'button', onClick: () => { S.close(); startClean(src.file ? { file: src.file, name: src.name, dur: src.dur, onDone: j.o && j.o.onDone } : { id: src.id, onDone: j.o && j.o.onDone }); } }, h('span', { html: ic('refresh') }), t('cl_tryAgain')),
    h('button', { class: 'btn ghost lg', type: 'button', onClick: () => S.close() }, t('close')));
}
