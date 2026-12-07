// Turning something into text, from the first tap to the finished transcript:
//   startVoice()          the recorder, then the same steps as below
//   startFromFile(kind)   pick a recording / video / photo from the phone
//   beginTranscription()  the "what with" sheet (engine, accuracy, language, name) -> the progress screen -> the transcript is saved on the item
// The sound / video / photo is always kept in the library first, so nothing is lost if the text cannot be made right now.
import { h, fmtBytes, stripExt, extOf } from '../util.js';
import { ic } from '../icons.js';
import { t } from '../i18n.js';
import { state, getBlob, updateItem, setSetting } from '../store.js';
import { openSheet, toast, pushLayer } from '../ui.js';
import { importFiles, pickFiles } from '../import.js';
import { runEngine, enginesFor, cachedQualities, cloudInfo, errKey, MODEL_MB, QUALITIES, LANGS, parseLangs } from './engines.js';
import { isOwner, txCall } from '../auth.js';
import { newTx, SOURCE_OF, clock } from './model.js';
import { decodeMono16k, wavPiece } from './audio.js';
import { cleanFor, asChoice } from '../clean/auto.js';
import { cleanChoice } from '../clean/ui.js';
import { MAX_SECONDS as CLEAN_MAX } from '../clean/denoise.js';
import { sfx } from '../sound.js';

export const LANG_NAME = { '': '', ar: 'العربية', en: 'English', fr: 'Français', de: 'Deutsch', es: 'Español', tr: 'Türkçe', it: 'Italiano', ru: 'Русский', pt: 'Português', nl: 'Nederlands', pl: 'Polski', uk: 'Українська', hi: 'हिन्दी', ur: 'اردو', fa: 'فارسی', zh: '中文', ja: '日本語', ko: '한국어', id: 'Indonesia' };
const ACCEPT = { file: 'audio/*,video/*', photo: 'image/*' };

const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;
const pad = (n) => String(n).padStart(2, '0');
/** "Voice note 2026-11-27 11:52": the name a recording gets until the person renames it. */
export function recordingName() {
  const d = new Date();
  return `${t('tx_recName')} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`;
}

/* ---------------------------------------------------------------- entry points */
export async function startVoice(opts = {}) {
  const { openRecorder } = await import('./recorder.js');
  openRecorder({
    onUse: ({ blob, ext, mime, dur }) => {
      const name = recordingName();
      const file = new File([blob], `${name}.${ext}`, { type: mime || blob.type });
      beginTranscription({ ...opts, file, src: 'voice', dur, name });
    },
  });
}

export async function startFromFile(which = 'file', opts = {}) {
  const files = await pickFiles({ accept: ACCEPT[which] || '', multiple: false });
  const f = files[0];
  if (!f) return;
  const kind = f.type.startsWith('video') ? 'video' : f.type.startsWith('image') ? 'image' : f.type.startsWith('audio') ? 'audio' : '';
  if (!kind || (which === 'photo' && kind !== 'image')) { toast(t('tx_wrongFile')); return; }
  beginTranscription({ ...opts, file: f, src: SOURCE_OF[kind], name: stripExt(f.name) });
}

/* ---------------------------------------------------------------- the sheet */
/**
 * beginTranscription({ id } | { file, src, name, dur }, { folderId, onDone(id) })
 * `id` = something already in the library; `file` = a new file (a recording or a picked file) that is added when the work starts.
 */
export async function beginTranscription(o) {
  const item = o.id ? state.items.get(o.id) : null;
  if (o.id && !item) return;
  const src = o.src || SOURCE_OF[item.kind];
  if (!src) { toast(t('tx_wrongFile')); return; }
  let engines = await enginesFor(src);
  const have = src === 'photo' ? new Set() : await cachedQualities();

  let engine = state.settings.txEngine;
  if (o.preferEngine && engines.some((e) => e.id === o.preferEngine && e.ok)) engine = o.preferEngine;
  if (!engines.some((e) => e.id === engine && e.ok)) engine = (engines.find((e) => e.ok) || { id: '' }).id;
  let quality = QUALITIES.includes(state.settings.txQuality) ? state.settings.txQuality : 'balanced';
  if (typeof navigator !== 'undefined' && navigator.onLine === false && have.size && !have.has(quality)) quality = ['balanced', 'fast', 'best'].find((q) => have.has(q)) || quality;   // no internet: the model that is already here
  let lang = state.settings.txLang !== undefined ? state.settings.txLang : (document.documentElement.lang === 'ar' ? 'ar' : '');
  let clean = asChoice(state.settings.txClean);
  let name = o.name || (item ? stripExt(item.name) : '');
  let started = false;

  const S = openSheet({ title: t('tx_prepTitle'), tall: true, className: 'tr-sheet', onClose: () => { if (!started) o.onCancel && o.onCancel(); } });
  const body = S.body;
  const icon = src === 'voice' ? 'mic' : src === 'video' ? 'video' : 'image';
  const sizeTxt = o.file ? fmtBytes(o.file.size) : item ? fmtBytes(item.size) : '';
  const nameInput = h('input', { class: 'tr-name', type: 'text', value: name, dir: 'auto', maxlength: 120, 'aria-label': t('tx_name'), placeholder: t('tx_name'), onInput: (e) => { name = e.target.value; } });
  const head = h('div', { class: 'tr-prep-head ' + src },
    h('span', { class: 'tr-ico', html: ic(icon) }),
    h('div', { class: 'tr-prep-nm' }, o.file ? nameInput : h('b', { dir: 'auto' }, stripExt(item.name)),
      h('small', null, [t('tx_src_' + src), o.dur ? clock(o.dur) : item?.meta?.duration ? clock(item.meta.duration) : '', sizeTxt].filter(Boolean).join(' · '))));

  const engWrap = h('div', { class: 'tr-eng' });
  const qWrap = h('div', { class: 'tr-q' });
  const lWrap = h('div', { class: 'tr-langs' });
  const go = h('button', { class: 'btn primary lg tr-go', type: 'button', onClick: () => start() }, h('span', { html: ic('bolt') }), t('tx_start'));

  /** Asks the server again (the owner has just added the AI to it): true when online is ready now. */
  const recheck = async () => {
    await cloudInfo(true);
    engines = await enginesFor(src);
    paint();
    return engines.some((e) => e.id === 'cloud' && e.ok);
  };
  const paint = () => {
    engWrap.replaceChildren(...engines.map((e) => {
      const help = e.id === 'cloud' && !e.ok && e.why === 'no_ai' && (isOwner() || Array.isArray(e.seen));         // the owner can fix this one: tapping it says how
      const warm = e.id === 'device' ? have.has(quality) : e.id === 'ocr' ? !!e.ready : false;       // already on the phone: no download, no internet needed
      const sub = help ? t('tx_engNo_no_ai_owner') : e.ok ? t('tx_engS_' + e.id + (warm ? 'Ready' : ''), { mb: MODEL_MB[quality] }) + (e.id === 'cloud' && Number.isFinite(e.left) && e.left >= 0 ? ' · ' + t('tx_left', { m: Math.floor(e.left / 60) }) : '') : t('tx_engNo_' + (['offline', 'no_ai', 'no_server', 'timeout', 'not_found', 'bad_token', 'session_ended', 'blocked', 'no_model'].includes(e.why) ? e.why : 'other'));
      return h('button', { class: 'tr-opt' + (engine === e.id ? ' on' : '') + (e.ok ? '' : help ? ' off help' : ' off'), type: 'button', disabled: !e.ok && !help, 'aria-pressed': String(engine === e.id), dataset: { eng: e.id },
        onClick: help ? () => aiHelp(e.seen, async () => { const r = await recheck(); if (r) { engine = 'cloud'; paint(); } return r; }) : () => { engine = e.id; paint(); } },
        h('span', { class: 'tr-opt-ic', html: ic(e.id === 'cloud' ? 'cloud' : e.id === 'ocr' ? 'scan' : 'mobile') }),
        h('span', { class: 'tr-opt-tx' }, h('b', null, t('tx_eng_' + e.id)), h('small', null, sub)),
        h('span', { class: 'tr-opt-ck', html: ic('check') }));
    }));
    qWrap.replaceChildren();
    qWrap.hidden = engine !== 'device';
    if (engine === 'device') {
      qWrap.append(h('div', { class: 'tr-lab' }, t('tx_quality')), h('div', { class: 'tr-chips' }, QUALITIES.map((q) =>
        h('button', { class: 'tr-chip' + (quality === q ? ' on' : ''), type: 'button', dataset: { q }, disabled: !online() && !have.has(q), onClick: () => { quality = q; paint(); } },
          h('b', null, t('tx_q_' + q)), h('small', null, have.has(q) ? t('tx_q_ready') : !online() ? t('tx_engNo_offline') : t('tx_q_mb', { mb: MODEL_MB[q] }))))));
    }
    lWrap.replaceChildren();
    // one or several languages: with several, speech that mixes them (an English word inside Arabic, an Arabic word inside English) is understood
    const picked = new Set(parseLangs(lang));
    const toggle = (l) => { if (!l) picked.clear(); else if (picked.has(l)) picked.delete(l); else picked.add(l); lang = [...picked].join(','); paint(); };
    lWrap.append(h('div', { class: 'tr-lab' }, t('tx_lang')), h('div', { class: 'tr-chips wrap', role: 'group', 'aria-label': t('tx_lang') }, (engine === 'ocr' ? ['', 'ar', 'en'] : LANGS).map((l) => {
      const on = l ? picked.has(l) : picked.size === 0;
      return h('button', { class: 'tr-chip sm' + (on ? ' on' : ''), type: 'button', 'aria-pressed': String(on), dataset: { lang: l }, onClick: () => toggle(l) }, l ? LANG_NAME[l] : t('tx_lang_auto'));
    })), h('small', { class: 'tr-note tr-langhint' }, t(picked.size > 1 ? 'tx_langMixed' : picked.size === 1 ? 'tx_langOne' : 'tx_langAuto')));
    go.disabled = !engines.find((e) => e.id === engine)?.ok;
  };
  paint();
  body.append(...[head, h('div', { class: 'tr-lab' }, t('tx_how')), engWrap, qWrap, lWrap, src === 'photo' ? null : cleanChoice({ value: clean, onChange: (c) => { clean = c; } }), h('p', { class: 'tr-note' }, t(src === 'photo' ? 'tx_noteOcr' : 'tx_noteSpeech')), go].filter(Boolean));

  async function start() {
    if (started) return;
    started = true;
    setSetting('txEngine', engine); setSetting('txQuality', quality); setSetting('txLang', lang); if (src !== 'photo') setSetting('txClean', clean);
    S.close();
    await run({ ...o, item, src, engine, quality, lang, clean, name: (name || '').trim() || (item ? stripExt(item.name) : t('tx_recName')) });
  }
}

/* ---------------------------------------------------------------- the run */
export function runScreen({ src, engine, onCancel, label, phases, keep }) {
  const phase = h('div', { class: 'tr-run-ph', role: 'status', 'aria-live': 'polite' }, t('tx_phase_prepare'));
  const pct = h('div', { class: 'tr-run-pct', dir: 'ltr' }, '');
  const bar = h('i', { style: { width: '0%' } });
  const bars = h('div', { class: 'tr-run-wave', 'aria-hidden': 'true' }, Array.from({ length: 9 }, (_, i) => h('i', { style: { '--d': (i * 0.11).toFixed(2) + 's' } })));
  const stop = h('button', { class: 'btn ghost lg', type: 'button', onClick: () => layer.close() }, h('span', { html: ic('close') }), t('tx_stop'));
  const el = h('div', { class: 'tr-run ' + src, role: 'dialog', 'aria-modal': 'true', 'aria-label': t('tx_prepTitle') },
    h('div', { class: 'tr-run-card' }, bars, h('div', { class: 'tr-run-eng' }, label || t('tx_eng_' + engine)), phase, h('div', { class: 'tr-run-bar' }, bar), pct, h('small', { class: 'tr-run-keep' }, keep || t('tx_keepOpen')), stop));
  document.body.append(el);
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('in')));
  let closed = false;
  const layer = pushLayer(() => { if (closed) return; closed = true; el.classList.remove('in'); setTimeout(() => el.remove(), 240); if (!finished) onCancel(); });
  let finished = false;
  return {
    set({ phase: p, pct: f, mb, text }) {
      const key = { prepare: 'tx_phase_prepare', clean: 'cl_ph_clean', engine: 'tx_phase_engine', model: 'tx_phase_model', transcribe: src === 'photo' ? 'tx_phase_read' : 'tx_phase_listen', summary: 'tx_phase_summary', ...(phases || {}) }[p] || 'tx_phase_prepare';
      phase.textContent = text || t(key, { mb: mb || '' });
      if (typeof f === 'number' && isFinite(f)) { const v = Math.max(0, Math.min(1, f)); bar.style.width = Math.round(v * 100) + '%'; pct.textContent = Math.round(v * 100) + '%'; el.classList.remove('indet'); } else el.classList.add('indet');
    },
    end() { finished = true; layer.close(); },
  };
}

/** Why the online engine might be skipped: nothing wrong with the file, the server is just not there right now. */
const CLOUD_DOWN = new Set(['offline', 'timeout', 'server_error', 'no_ai', 'no_server', 'blocked', 'engine_failed']);

async function run(o) {
  const { src, engine, quality, lang } = o;
  let item = o.item;
  // 1) the file is part of the library before anything else (a failure later must not lose the recording)
  if (!item) {
    // the name the person typed + the file's own extension (a name like "Voice note 11.52" must not be taken for one that already has an extension)
    const own = (o.file.name.match(/\.([a-z0-9]{2,5})$/i) || [, 'weba'])[1].toLowerCase();
    const base = String(o.name || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || t('tx_recName');
    const named = new File([o.file], extOf(base) === own ? base : `${base}.${own}`, { type: o.file.type });
    const r = await importFiles([named], o.folderId || null, { quiet: true, noSubs: true });
    item = state.items.get(r.ids && r.ids[0]);
    if (!item) { toast(t('tx_saveFail')); return; }
    if (o.dur && !(item.meta && item.meta.duration > 0 && isFinite(item.meta.duration))) updateItem(item.id, { meta: { ...(item.meta || {}), duration: o.dur } }, { silent: true });
  }
  const blob = o.file || (await getBlob(item.id));
  if (!blob) { toast(t('tx_saveFail')); return; }

  // 2) the work
  const ac = new AbortController();
  const screen = runScreen({ src, engine, onCancel: () => ac.abort() });
  let res;
  try {
    const work = src === 'photo' ? blob : await maybeClean(blob, asChoice(o.clean), screen, ac.signal);
    res = await runEngine({ engine, blob: work, lang, quality, signal: ac.signal, onProgress: (p) => screen.set(p) });
  } catch (e) {
    screen.end();
    if (e && e.code === 'cancelled') { toast(t('tx_err_cancelled')); return; }
    // the server could not be reached (no internet, a timeout, a server that is down) and the phone can read it by itself: do that, without asking
    if (engine === 'cloud' && CLOUD_DOWN.has(e && e.code) && !o.fellBack) {
      const have = await cachedQualities();
      const q = have.has(quality) ? quality : ['balanced', 'fast', 'best'].find((x) => have.has(x));
      if (q) { toast(t('tx_fellBack')); await run({ ...o, item, engine: 'device', quality: q, fellBack: true }); return; }
    }
    failSheet(e, o, item, { engine });
    return;
  }
  screen.set({ phase: 'summary', pct: 1 });
  const tx = newTx({ text: res.text, segs: res.segs, lang: res.lang || lang, engine, src, dur: res.dur || (item.meta && item.meta.duration) || 0 });
  updateItem(item.id, { tx });
  screen.end();
  sfx('notify');
  toast(t('tx_done'));
  if (o.onDone) o.onDone(item.id); else (await import('../viewers/transcript.js')).openTranscript(item.id);
}

/**
 * The recording with its steady noise taken out, when the person asked for that (or "auto" and it is noisy). It never fails the job:
 * a recording that cannot be cleaned (too long, an odd format) is read as it is.
 */
async function maybeClean(blob, choice, screen, signal) {
  if (choice === 'off') return blob;
  try {
    screen.set({ phase: 'clean', pct: 0 });
    const d = await decodeMono16k(blob);
    const c = await cleanFor(d.pcm, d.rate, choice, { signal, onProgress: (p) => screen.set({ phase: 'clean', pct: p }) });
    if (c.skipped) toast(t('cl_skipLong', { m: Math.round(CLEAN_MAX / 60) }));
    return c.level ? wavPiece(c.pcm, d.rate, 0, d.dur) : blob;
  } catch (e) {
    if (e && e.code === 'cancelled') throw e;
    return blob;
  }
}

/** What went wrong, in words, with the next thing to try. */
function failSheet(e, o, item, { engine = '' } = {}) {
  const key = errKey(e);
  const S = openSheet({ title: t('tx_failTitle'), className: 'tr-sheet' });
  const detail = e && e.detail ? h('small', { class: 'tr-detail', dir: 'ltr' }, String(e.detail)) : null;
  S.body.append(...[h('div', { class: 'tr-fail' }, h('span', { class: 'tr-fail-ic', html: ic('info') }), h('p', null, t(key)), detail),
    engine === 'cloud' ? h('button', { class: 'btn ghost lg', type: 'button', onClick: () => { S.close(); beginTranscription({ id: item.id, onDone: o.onDone, preferEngine: 'device' }); } }, h('span', { html: ic('mobile') }), t('tx_usePhone')) : null,
    h('button', { class: 'btn primary lg', type: 'button', onClick: () => { S.close(); beginTranscription({ id: item.id, onDone: o.onDone }); } }, h('span', { html: ic('refresh') }), t('tx_tryAgain')),
    h('button', { class: 'btn ghost lg', type: 'button', onClick: () => S.close() }, t('close'))].filter(Boolean));
}



/* ---------------------------------------------------------------- "the server has no AI yet": the owner is shown how to add it */
/** aiHelp(seen, recheck) — seen = the names of the bindings the server has (or null); recheck() asks the server again and resolves true when online is ready. */
export function aiHelp(seen, recheck) {
  const S = openSheet({ title: t('tx_aiTitle'), className: 'tr-sheet tr-ai' });
  const msg = h('p', { class: 'tr-ai-msg', role: 'status', 'aria-live': 'polite' });
  const again = h('button', { class: 'btn primary lg', type: 'button', onClick: async () => {
    again.disabled = true; msg.textContent = t('tx_aiChecking'); msg.className = 'tr-ai-msg';
    let ok = false;
    try { ok = await recheck(); } catch { ok = false; }
    again.disabled = false;
    if (ok) { toast(t('tx_aiReady')); S.close(); return; }
    msg.textContent = t('tx_aiStill'); msg.className = 'tr-ai-msg bad';
  } }, h('span', { html: ic('refresh') }), t('tx_aiAgain'));
  // the owner can also ask the server to really use its AI once (a tiny speech + summary request) and read what each one answered, or why not
  const result = h('div', { class: 'tr-ai-result' });
  const row = (ok, label, detail) => h('div', { class: 'tr-ai-row ' + (ok ? 'ok' : 'bad') }, h('span', { class: 'tr-ai-ic', html: ic(ok ? 'check' : 'close') }),
    h('div', null, h('b', null, label), detail ? h('small', { dir: 'ltr' }, detail) : null));
  const test = h('button', { class: 'btn ghost lg', type: 'button', dataset: { aitest: '1' }, onClick: async () => {
    test.disabled = true; result.replaceChildren(h('p', { class: 'tr-note' }, t('tx_aiTesting')));
    try {
      const r = await txCall('test', {}, 90000);
      result.replaceChildren(...(r.ai ? [row(!!r.stt.ok, t('tx_aiSpeech'), r.stt.ok ? '' : r.stt.detail), row(!!r.llm.ok, t('tx_aiSummary'), r.llm.detail)] : [row(false, t('tx_aiStill'), '')]));
      if (r.ai) cloudInfo(true).catch(() => {});
    } catch (e) { result.replaceChildren(row(false, t('tx_aiStill'), (e && (e.detail || e.message || e.code)) || '')); }
    test.disabled = false;
  } }, h('span', { html: ic('bolt') }), t('tx_aiTest'));
  S.body.append(
    h('p', { class: 'tr-ai-intro' }, t('tx_aiIntro')),
    h('ol', { class: 'tr-ai-steps' }, [1, 2, 3, 4].map((n) => h('li', null, t('tx_aiStep' + n)))),
    seen && seen.length ? h('p', { class: 'tr-ai-seen' }, t('tx_aiSeen', { names: seen.join(' · ') })) : null,
    h('p', { class: 'tr-note' }, t('tx_aiNote')),
    h('p', { class: 'tr-note' }, t('tx_aiAlt')),
    msg, again, isOwner() ? test : null, result,
    h('button', { class: 'btn ghost lg', type: 'button', onClick: () => S.close() }, t('close')));
}
