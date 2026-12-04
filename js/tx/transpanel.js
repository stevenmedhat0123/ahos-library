// The translator: type or paste text (or read it from a photo), choose the languages and how to translate (online, or on the phone with no internet), see the
// translation, tap any word to hear it said, copy it, listen to all of it, or keep it in the "Convert to text" section. Used by the Translation section and by
// the Translate sheet that the Board and the PDF reader open on a cut-out piece.
import { h, fmtBytes } from '../util.js';
import { ic } from '../icons.js';
import { t } from '../i18n.js';
import { state, setSetting, addItem } from '../store.js';
import { toast } from '../ui.js';
import { cloudInfo, runEngine, errKey } from './engines.js';
import { TR_LANGS, TR_NAME, deviceChoices, translateSegs, withTranslation, guessLang } from './translate.js';
import { segsFromText, newTx } from './model.js';
import { speakChoices, sayWord, createSpeaker, speechPieces } from './speak.js';

let draft = null;
/** Hands a text to the Translation section (it takes it when it opens). */
export const setDraft = (d) => { draft = d; };
export const takeDraft = () => { const d = draft; draft = null; return d; };

const wordsOf = (text) => String(text).split(/(\s+)/).filter((x) => x !== '');
const stripPunct = (w) => w.replace(/^[\s"'“”‘’«»()[\]{}¿¡.,;:!?؟،…-]+|[\s"'“”‘’«»()[\]{}¿¡.,;:!?؟،…-]+$/gu, '');

/** Keeps a translation (and its source text) in the Convert-to-text section as a text item. Resolves the new item's id. */
export async function saveToTranscribe({ source, res }) {
  const tx = withTranslation(newTx({ text: source, lang: res.from, engine: 'translate', src: 'text', summary: false }), res);
  const name = `${t('trn_savedName')} ${res.from}→${res.to} ${new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '-')}.txt`;
  const blob = new Blob([res.text], { type: 'text/plain' });
  const id = 'tr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await addItem({ id, name, kind: 'file', ext: 'txt', mime: 'text/plain', size: blob.size, added: Date.now(), folderId: null, tx }, blob);
  return id;
}

/**
 * createTranslatePanel({ text, from, to, ocrBlob }) -> { el, input(), result(), setText(s), destroy() }
 * `ocrBlob`: a picture of text – it is read first (on the phone) and its text goes in the box.
 */
export function createTranslatePanel({ text = '', from = '', to = '', ocrBlob = null, onDone = () => {} } = {}) {
  const root = h('div', { class: 'trn' });
  let res = null, running = null, speaker = null, engines = [], choice = state.settings.trnEngine || '', destroyed = false;
  const toSel = h('select', { class: 'trn-sel', 'aria-label': t('trn_to'), dataset: { sel: 'to' } }, TR_LANGS.map((l) => h('option', { value: l }, TR_NAME[l])));
  const fromSel = h('select', { class: 'trn-sel', 'aria-label': t('trn_from'), dataset: { sel: 'from' } }, h('option', { value: '' }, t('trn_auto')), TR_LANGS.map((l) => h('option', { value: l }, TR_NAME[l])));
  toSel.value = to || state.settings.trnTo || (document.documentElement.lang === 'ar' || state.settings.lang === 'ar' ? 'en' : 'ar');
  fromSel.value = from || '';
  const swap = h('button', { class: 'trn-swap', type: 'button', 'aria-label': t('trn_swap'), title: t('trn_swap'), html: ic('swap'), onClick: () => {
    const f = fromSel.value || guessLang(input.value) || 'en', tt = toSel.value;
    fromSel.value = tt; toSel.value = f;
    if (res) { input.value = res.text; res = null; paintOut(); }
  } });
  const input = h('textarea', { class: 'trn-in', dir: 'auto', rows: 5, placeholder: t('trn_ph'), 'aria-label': t('trn_ph'), dataset: { trn: 'in' } });
  input.value = text;
  const fileIn = h('input', { type: 'file', accept: 'image/*', hidden: true, onChange: async () => { const f = fileIn.files && fileIn.files[0]; fileIn.value = ''; if (f) await readPicture(f); } });
  const bar = h('div', { class: 'trn-tools' },
    h('button', { class: 'btn ghost sm', type: 'button', onClick: async () => { try { input.value = (input.value ? input.value + '\n' : '') + await navigator.clipboard.readText(); } catch { toast(t('trn_noClip')); } } }, h('span', { html: ic('copy') }), t('trn_paste')),
    h('button', { class: 'btn ghost sm', type: 'button', dataset: { act: 'photo' }, onClick: () => fileIn.click() }, h('span', { html: ic('image') }), t('trn_photo')),
    h('button', { class: 'btn ghost sm', type: 'button', onClick: () => listen(input.value, fromSel.value || guessLang(input.value)) }, h('span', { html: ic('speaker') }), t('trn_listen')),
    h('button', { class: 'btn ghost sm', type: 'button', onClick: () => { input.value = ''; res = null; paintOut(); } }, h('span', { html: ic('close') }), t('trn_clear')));
  const engBox = h('div', { class: 'trn-engs', role: 'radiogroup', 'aria-label': t('trn_how') });
  const go = h('button', { class: 'btn primary lg trn-go', type: 'button', dataset: { act: 'translate' }, onClick: () => run() }, h('span', { html: ic('globe') }), t('trn_do'));
  const prog = h('div', { class: 'trn-prog', hidden: true, role: 'progressbar' }, h('i'), h('small'));
  const out = h('div', { class: 'trn-out', hidden: true });
  root.append(h('div', { class: 'trn-langs' }, fromSel, swap, toSel), input, bar, fileIn, engBox, go, prog, out);

  const progress = (p) => {
    prog.hidden = false;
    const pct = p && p.pct != null ? Math.round(p.pct * 100) : 0;
    prog.firstChild.style.width = pct + '%';
    prog.lastChild.textContent = (p && p.phase === 'model' ? t('trn_downloading', { mb: p.mb || 0 }) : p && p.phase === 'prepare' ? t('trn_reading') : t('trn_translating')) + ' ' + pct + '%';
  };

  async function paintEngines() {
    const f = fromSel.value || guessLang(input.value) || 'en', tt = toSel.value;
    const c = await cloudInfo().catch(() => ({ ok: false, why: 'offline' }));
    const dev = await deviceChoices(f, tt).catch(() => []);
    engines = [{ id: 'cloud', ok: !!(c && c.ok && c.ai), why: c && c.ok && c.ai ? '' : (c && c.why) || 'no_ai', have: true }, ...dev.map((d) => ({ id: d.id, ok: true, have: d.have, mb: d.model.mb }))];
    if (!engines.some((e) => e.id === choice && e.ok)) choice = (engines.find((e) => e.id === 'cloud' && e.ok) || engines.find((e) => e.id !== 'cloud' && e.have) || engines[engines.length - 1]).id;
    if (destroyed) return;
    engBox.replaceChildren(...engines.map((e) => {
      const on = e.id === choice;
      const sub = e.id === 'cloud' ? (e.ok ? t('trn_cloudSub') : t('trn_why_' + (e.why === 'no_ai' ? 'no_ai' : 'offline'))) : e.have ? t('trn_ready') : t('trn_download', { size: fmtBytes((e.mb || 0) * 1048576) });
      return h('button', { class: 'trn-eng' + (on ? ' on' : ''), type: 'button', role: 'radio', 'aria-checked': String(on), disabled: !e.ok, dataset: { eng: e.id }, onClick: () => { choice = e.id; setSetting('trnEngine', e.id); paintEngines(); } },
        h('span', { class: 'trn-eic', html: ic(e.id === 'cloud' ? 'cloud' : 'phone') }),
        h('span', null, h('b', null, t('trn_eng_' + e.id)), h('small', null, sub)));
    }));
  }

  async function readPicture(blob) {
    prog.hidden = false; progress({ phase: 'prepare', pct: 0 });
    try {
      const r = await runEngine({ engine: 'ocr', blob, lang: '', onProgress: progress });
      input.value = r.text; fromSel.value = fromSel.value || ''; res = null; paintOut(); paintEngines();
    } catch (e) { toast(t(errKey(e))); }
    prog.hidden = true;
  }

  async function run() {
    const src = input.value.trim();
    if (!src) { toast(t('trn_empty')); return; }
    const f = fromSel.value || guessLang(src) || 'en', tt = toSel.value;
    if (f === tt) { toast(t('trn_same')); return; }
    setSetting('trnTo', tt);
    go.disabled = true; prog.hidden = false; progress({ phase: 'engine', pct: 0 });
    const ctl = new AbortController(); running = ctl;
    try {
      const segs = segsFromText(src, 0);
      res = await translateSegs(segs, { from: f, to: tt, engine: choice === 'cloud' ? 'cloud' : 'device', quality: choice === 'cloud' ? 'best' : choice, onProgress: progress, signal: ctl.signal });
      paintOut(); paintEngines();
    } catch (e) { if (e && e.code !== 'cancelled') toast(t(errKey(e)) + (e && e.detail ? ' — ' + e.detail : '')); }
    prog.hidden = true; go.disabled = false; running = null;
    onDone();
  }

  function paintOut() {
    out.hidden = !res;
    if (!res) { out.replaceChildren(); return; }
    const body = h('div', { class: 'trn-text', dir: 'auto', lang: res.to }, wordsOf(res.text).map((w) => (/\S/.test(w) && stripPunct(w) ? h('button', { class: 'trn-w', type: 'button', dataset: { w: stripPunct(w) }, onClick: (ev) => pronounce(stripPunct(w), res.to, ev.currentTarget) }, w) : w)));
    out.replaceChildren(
      h('div', { class: 'trn-hint' }, h('span', { html: ic('speaker') }), t('trn_tapWord')),
      body,
      h('div', { class: 'trn-tools' },
        h('button', { class: 'btn primary sm', type: 'button', dataset: { act: 'listenOut' }, onClick: () => listen(res.text, res.to) }, h('span', { html: ic('speaker') }), t('trn_listenAll')),
        h('button', { class: 'btn ghost sm', type: 'button', dataset: { act: 'copy' }, onClick: async () => { try { await navigator.clipboard.writeText(res.text); toast(t('trn_copied')); } catch { toast(t('trn_noClip')); } } }, h('span', { html: ic('copy') }), t('trn_copy')),
        h('button', { class: 'btn ghost sm', type: 'button', dataset: { act: 'save' }, onClick: async () => { try { await saveToTranscribe({ source: input.value, res }); toast(t('trn_saved')); } catch (e) { console.error(e); toast(t('bd_failed')); } } }, h('span', { html: ic('textNote') }), t('trn_save'))));
  }

  async function pronounce(word, lang, btn) {
    btn && btn.classList.add('say');
    try { await sayWord(word, lang, { prefer: state.settings.ttsEngine || 'auto', voice: state.settings.ttsVoice || '' }); } catch (e) { toast(e && e.code === 'no_voice' ? t('trn_noVoice', { lang: TR_NAME[lang] || lang }) : t(errKey(e))); }
    btn && btn.classList.remove('say');
  }
  async function listen(text, lang) {
    const body = String(text || '').trim();
    if (!body) return;
    if (speaker) { speaker.stop(); speaker = null; return; }                // a second tap stops it
    const list = await speakChoices(lang);
    const pref = state.settings.ttsEngine && state.settings.ttsEngine !== 'auto' ? state.settings.ttsEngine : '';
    const pick = (pref && list.find((c) => c.id === pref && c.ok)) || list.find((c) => c.id === 'phone' && c.ok) || list.find((c) => c.id === 'neural' && c.ok && c.have) || list.find((c) => c.id === 'cloud' && c.ok) || list.find((c) => c.id === 'neural' && c.ok);
    if (!pick) { toast(t('trn_noVoice', { lang: TR_NAME[lang] || lang })); return; }
    speaker = createSpeaker({ engine: pick.id, lang, rate: Number(state.settings.ttsRate) || 1, voice: state.settings.ttsVoice || '', onProgress: progress, onState: (s) => { if (s === 'idle' || s === 'error') { speaker = null; prog.hidden = true; } }, onError: (e) => toast(t(errKey(e))) });
    speaker.play(speechPieces(body));
  }

  fromSel.addEventListener('change', paintEngines); toSel.addEventListener('change', paintEngines); input.addEventListener('change', paintEngines);
  paintEngines();
  if (ocrBlob) readPicture(ocrBlob);
  return {
    el: root, input: () => input.value, result: () => res, setText: (s) => { input.value = s; res = null; paintOut(); paintEngines(); },
    run, destroy() { destroyed = true; if (running) running.abort(); if (speaker) speaker.stop(); },
  };
}
