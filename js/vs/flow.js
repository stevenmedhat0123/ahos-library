// Voice Studio, from the first tap to the finished voice:
//   openVoices()            the person's voices (add, rename, more recordings, forget the online copy, delete)
//   makeVoice()             a new voice: record yourself (reading a short text) or pick recordings, then the phone listens and measures
//   startVoiceJob(mode)     mode 'text' | 'voice' | 'video': the "what with" sheet -> the progress screen -> the new sound / video is saved in the library
import { h, fmtBytes, stripExt } from '../util.js';
import { ic } from '../icons.js';
import { t } from '../i18n.js';
import { state, getBlob, updateItem, setSetting } from '../store.js';
import { openSheet, actionSheet, confirmDialog, promptDialog, toast } from '../ui.js';
import { importFiles, pickFiles } from '../import.js';
import { runScreen } from '../tx/flow.js';
import { LANG_NAME } from '../tx/flow.js';
import { clock } from '../tx/model.js';
import { detectLang } from '../tx/lang.js';
import { sfx } from '../sound.js';
import { listVoices, getVoice, createVoice, addSamples, renameVoice, removeVoice, setRemote, qualityOf, samplesOf, GOOD_SECS, MIN_SECS } from './voices.js';
import { enginesFor, runVoiceJob, asFile, errKey, forgetRemote, forgetCloudInfo, TTS_LANGS, TTS_MB, MAX_TEXT } from './engines.js';
import { stamp } from './audio.js';
import { asChoice } from '../clean/auto.js';
import { cleanChoice } from '../clean/ui.js';

const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;
const ar = () => document.documentElement.lang === 'ar';
const MODE_ICON = { text: 'txt', voice: 'mic', video: 'video' };
const PHASES = { prepare: 'vs_ph_prepare', clean: 'cl_ph_clean', clone: 'vs_ph_clone', convert: 'vs_ph_convert', speak: 'vs_ph_speak', model: 'vs_ph_model', engine: 'vs_ph_engine', match: 'vs_ph_match', mux: 'vs_ph_mux', save: 'vs_ph_save' };

/** Something to read aloud while a voice is recorded: different sounds, numbers, a question and a statement. */
const SCRIPT = {
  en: 'The quick brown fox jumps over the lazy dog. Today is a good day to learn something new. I am speaking clearly, at my own pace, the way I do every day. Please call me when you get this message, there is something I would like to tell you. Are you free tomorrow morning? One, two, three, four, five, six, seven, eight, nine, ten.',
  ar: 'صباح الخير، النهاردة يوم جميل وعايز أحكي لكم حاجة مهمة. أنا بتكلم بهدوء وبوضوح زي ما بتكلم كل يوم. لو سمعت الرسالة دي كلمني لما تفضى، عندي كلام عايز أقوله لك. هتكون فاضي بكرة الصبح؟ واحد، اتنين، تلاتة، أربعة، خمسة، ستة، سبعة، تمانية، تسعة، عشرة. الشمس طلعت والعصافير بتغني والجو حلو أوي.',
};

const initials = (name) => (String(name).trim().match(/[\p{L}\p{N}]/gu) || ['?']).slice(0, 2).join('').toUpperCase();
const hue = (id) => { let n = 0; for (const c of String(id)) n = (n * 31 + c.charCodeAt(0)) % 360; return n; };
const avatar = (v, big = false) => h('span', { class: 'vs-av' + (big ? ' big' : ''), style: { '--vh': String(hue(v.id)) }, 'aria-hidden': 'true' }, initials(v.name));

/* ---------------------------------------------------------------- a voice: make, manage */
/** A new voice. Resolves the voice, or null when the person backed out. */
export function makeVoice({ addTo = null } = {}) {
  return new Promise((resolve) => {
    let files = [], name = addTo ? getVoice(addTo).name : t('vs_voiceNameDef'), consent = !!addTo, busy = false, done = false;
    const S = openSheet({ title: addTo ? t('vs_moreTitle') : t('vs_newTitle'), tall: true, className: 'tr-sheet vs-sheet', onClose: () => { if (!done) resolve(null); } });
    const nameInput = h('input', { class: 'tr-name', type: 'text', value: name, dir: 'auto', maxlength: 40, 'aria-label': t('vs_voiceName'), placeholder: t('vs_voiceName'), disabled: !!addTo, onInput: (e) => { name = e.target.value; refresh(); } });
    const list = h('div', { class: 'vs-files' });
    const err = h('p', { class: 'vs-err', role: 'alert', hidden: true });
    const check = h('input', { type: 'checkbox', checked: consent, onChange: (e) => { consent = e.target.checked; refresh(); } });
    const go = h('button', { class: 'btn primary lg tr-go', type: 'button', onClick: () => create() }, h('span', { html: ic('check') }), addTo ? t('vs_addMore') : t('vs_create'));
    const refresh = () => {
      list.replaceChildren(...files.map((f, i) => h('div', { class: 'vs-file' },
        h('span', { class: 'vs-file-ic', html: ic('mic') }),
        h('div', { class: 'vs-file-tx' }, h('b', { dir: 'auto' }, f.label), h('small', null, [f.dur ? clock(f.dur) : '', fmtBytes(f.file.size)].filter(Boolean).join(' · '))),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('delete'), disabled: busy, onClick: () => { files.splice(i, 1); refresh(); }, html: ic('close') }))));
      go.disabled = busy || !files.length || !consent || !name.trim();
    };
    const add = (blob, label, dur) => { files.push({ file: blob, label, dur }); err.hidden = true; refresh(); };
    const record = async () => {
      const { openRecorder } = await import('../tx/recorder.js');
      openRecorder({ title: t('vs_recTitle'), sub: t('vs_recSub'), script: SCRIPT[ar() ? 'ar' : 'en'], useLabel: t('vs_recUse'),
        onUse: ({ blob, ext, mime, dur }) => add(new File([blob], `${name || 'voice'} ${stamp()}.${ext}`, { type: mime || blob.type }), t('vs_recorded'), dur) });
    };
    const pick = async () => {
      const picked = await pickFiles({ accept: 'audio/*,video/*', multiple: true });
      for (const f of picked) if (/^(audio|video)\//.test(f.type) || /\.(wav|mp3|m4a|aac|ogg|opus|weba|webm|mp4|3gp|amr|flac)$/i.test(f.name)) add(f, stripExt(f.name), 0);
    };
    async function create() {
      if (busy) return;
      busy = true; err.hidden = true; go.lastChild.textContent = t('vs_listening'); refresh();
      try {
        const blobs = files.map((f) => f.file);
        const v = addTo ? await addSamples(addTo, blobs, {}) : await createVoice({ name: name.trim(), files: blobs });
        done = true; S.close(); sfx('open');
        toast(t(addTo ? 'vs_moreDone' : 'vs_madeVoice', { n: v.name }));
        resolve(v);
      } catch (e) {
        busy = false; go.lastChild.textContent = addTo ? t('vs_addMore') : t('vs_create');
        err.textContent = e && e.code === 'no_voice' ? t('vs_err_noSpeech', { s: Math.round((e.secs || 0) * 10) / 10, min: MIN_SECS }) : t(e && e.code === 'no_name' ? 'vs_err_no_name' : e && e.code === 'too_many' ? 'vs_err_too_many' : e && (e.code === 'decode' || e.code === 'empty') ? 'vs_err_decodeSample' : 'vs_err_other');
        err.hidden = false; refresh();
      }
    }
    S.body.append(...[
      h('p', { class: 'tr-note vs-tip' }, t('vs_tipRecord', { s: GOOD_SECS })),
      addTo ? null : h('div', { class: 'tr-lab' }, t('vs_voiceName')),
      addTo ? null : nameInput,
      h('div', { class: 'tr-lab' }, t('vs_samples')),
      h('div', { class: 'vs-srcrow' },
        h('button', { class: 'tr-opt vs-src', type: 'button', dataset: { act: 'record' }, onClick: record }, h('span', { class: 'tr-opt-ic', html: ic('mic') }), h('span', { class: 'tr-opt-tx' }, h('b', null, t('vs_recordBtn')), h('small', null, t('vs_recordBtnS')))),
        h('button', { class: 'tr-opt vs-src', type: 'button', dataset: { act: 'pick' }, onClick: pick }, h('span', { class: 'tr-opt-ic', html: ic('upload') }), h('span', { class: 'tr-opt-tx' }, h('b', null, t('vs_pickBtn')), h('small', null, t('vs_pickBtnS'))))),
      list, err,
      addTo ? null : h('label', { class: 'vs-consent' }, check, h('span', null, t('vs_consent'))),
      h('p', { class: 'tr-note' }, t('vs_privacy')), go].filter(Boolean));
    refresh();
  });
}

/** The person's voices, with what each can do. `onChange` runs when something changed (the page behind redraws). */
export function openVoices({ onChange } = {}) {
  const S = openSheet({ title: t('vs_myVoices'), tall: true, className: 'tr-sheet vs-sheet', onClose: () => onChange && onChange() });
  const box = h('div', { class: 'vs-vlist' });
  const paint = () => {
    const list = listVoices();
    box.replaceChildren(...(list.length ? list.map((v) => voiceRow(v, paint)) : [h('p', { class: 'tr-none' }, t('vs_noVoices'))]));
  };
  S.body.append(box, h('button', { class: 'btn primary lg tr-go', type: 'button', onClick: async () => { const v = await makeVoice(); if (v) paint(); } }, h('span', { html: ic('plus') }), t('vs_addVoice')));
  paint();
  return S;
}

function voiceRow(v, repaint) {
  const q = qualityOf(v.profile.secs), have = samplesOf(v).length;
  const meta = [t('vs_secsHeard', { s: Math.round(v.profile.secs) }), t('vs_hz', { n: Math.round(v.profile.f0) }), v.remote && !v.stale ? t('vs_onlineReady') : ''].filter(Boolean).join(' · ');
  return h('div', { class: 'vs-voice', dataset: { id: v.id }, role: 'button', tabindex: '0', 'aria-label': v.name, onClick: () => voiceMenu(v.id, repaint), onKeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); voiceMenu(v.id, repaint); } } },
    avatar(v, true),
    h('div', { class: 'vs-voice-tx' }, h('b', { dir: 'auto' }, v.name), h('small', null, meta),
      h('em', { class: 'vs-q ' + q }, t('vs_q_' + q, { s: GOOD_SECS })), have < (v.samples || []).length ? h('small', { class: 'vs-warn' }, t('vs_samplesMissing')) : null),
    h('span', { class: 'vs-voice-go', html: ic('more') }));
}

function voiceMenu(id, repaint) {
  const v = getVoice(id);
  if (!v) return;
  actionSheet(v.name, [
    samplesOf(v).length ? { icon: 'play', label: t('vs_playSample'), onClick: async () => (await import('../viewers/index.js')).openItem(samplesOf(v)[0].id) } : null,
    { icon: 'edit', label: t('rename'), onClick: async () => { const n = await promptDialog({ title: t('vs_voiceName'), value: v.name, ok: t('save'), maxlength: 40 }); if (n) { renameVoice(id, n); repaint(); } } },
    { icon: 'plus', label: t('vs_addMore'), hint: t('vs_addMoreS'), onClick: async () => { await makeVoice({ addTo: id }); repaint(); } },
    v.remote ? { icon: 'cloud', label: t('vs_forgetOnline'), hint: t('vs_forgetOnlineS'), onClick: async () => {
      if (!(await confirmDialog({ title: t('vs_forgetOnline'), message: t('vs_forgetOnlineQ'), ok: t('vs_forgetOnlineOk'), danger: true }))) return;
      const gone = await forgetRemote(id);
      if (gone || !online()) setRemote(id, null);
      toast(t(gone ? 'vs_forgotOnline' : 'vs_forgotOnlineLocal')); repaint();
    } } : null,
    { icon: 'trash', label: t('vs_deleteVoice'), danger: true, onClick: async () => {
      if (!(await confirmDialog({ title: t('vs_deleteVoice'), message: t('vs_deleteVoiceQ', { n: v.name }), ok: t('delete'), danger: true }))) return;
      await forgetRemote(id);
      await removeVoice(id);
      toast(t('vs_voiceDeleted')); repaint();
    } },
  ]);
}

/* ---------------------------------------------------------------- a job */
/**
 * startVoiceJob('text' | 'voice' | 'video', { id (a library item) | file, name, dur, text, voice, onDone(itemId) })
 */
export async function startVoiceJob(mode, o = {}) {
  if (!listVoices().length) {
    const v = await makeVoice();
    if (!v) return;
    o = { ...o, voice: v.id };
  }
  const item = o.id ? state.items.get(o.id) : null;
  if (o.id && !item) return;
  let voice = [o.voice, state.settings.vsLast].find((x) => x && getVoice(x)) || listVoices()[0].id;
  let text = o.text || '';
  let lang = state.settings.vsLang || (ar() ? 'ar' : 'en');
  let strength = state.settings.vsStrength === 0.5 ? 0.5 : 1;
  let clean = asChoice(state.settings.vsClean);
  let src = item ? { id: item.id, name: stripExt(item.name), dur: item.meta && item.meta.duration, size: item.size, kind: item.kind } : o.file ? { file: o.file, name: o.name || stripExt(o.file.name), dur: o.dur || 0, size: o.file.size, kind: o.file.type.startsWith('video') ? 'video' : 'audio' } : null;
  let engines = await enginesFor(mode, lang);
  let engine = [state.settings.vsEngine, ...engines.map((e) => e.id)].find((id) => engines.some((e) => e.id === id && e.ok)) || '';
  let started = false;

  const S = openSheet({ title: t('vs_prep_' + mode), tall: true, className: 'tr-sheet vs-sheet' });
  const body = S.body;
  const srcBox = h('div', { class: 'vs-src-box' });
  const textBox = h('div', { class: 'vs-text-box' });
  const voiceBox = h('div', { class: 'vs-pick' });
  const engBox = h('div', { class: 'tr-eng' });
  const optBox = h('div', { class: 'vs-opts' });
  const noteEl = h('p', { class: 'tr-note' });
  const go = h('button', { class: 'btn primary lg tr-go', type: 'button', onClick: () => start() }, h('span', { html: ic('bolt') }), t('vs_make'));
  const ta = h('textarea', { class: 'vs-text', dir: 'auto', rows: 5, maxlength: MAX_TEXT, placeholder: t('vs_textPh'), 'aria-label': t('vs_textPh'), onInput: (e) => { text = e.target.value; counter.textContent = `${text.length} / ${MAX_TEXT}`; autoLang(); paintLight(); } });
  ta.value = text;
  const counter = h('small', { class: 'vs-count', dir: 'ltr' }, `${text.length} / ${MAX_TEXT}`);
  let langPicked = !!state.settings.vsLangPicked;
  const autoLang = () => { if (langPicked || text.trim().length < 6) return; const l = detectLang(text); if (l !== lang) { lang = l; refreshEngines().then(paint); } };

  async function refreshEngines() {
    engines = await enginesFor(mode, lang);
    if (!engines.some((e) => e.id === engine && e.ok)) engine = (engines.find((e) => e.ok) || { id: '' }).id;
  }

  const sourceRow = () => {
    if (mode === 'text') return [];
    if (src) {
      return [h('div', { class: 'tr-prep-head ' + (mode === 'video' ? 'video' : 'voice') },
        h('span', { class: 'tr-ico', html: ic(MODE_ICON[mode]) }),
        h('div', { class: 'tr-prep-nm' }, h('b', { dir: 'auto' }, src.name), h('small', null, [t(src.kind === 'video' ? 'vs_srcVideo' : 'vs_srcVoice'), src.dur ? clock(src.dur) : '', src.size ? fmtBytes(src.size) : ''].filter(Boolean).join(' · '))),
        item ? null : h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('vs_srcChange'), onClick: () => { src = null; paint(); }, html: ic('close') }))];
    }
    const pickBtn = h('button', { class: 'tr-opt vs-src', type: 'button', dataset: { act: 'pick' }, onClick: async () => {
      const f = (await pickFiles({ accept: mode === 'video' ? 'video/*' : 'audio/*,video/*', multiple: false }))[0];
      if (!f) return;
      if (!/^(audio|video)\//.test(f.type) && !/\.(wav|mp3|m4a|aac|ogg|opus|weba|webm|mp4|3gp|amr|flac|mov|mkv)$/i.test(f.name)) { toast(t('vs_wrongFile')); return; }
      if (mode === 'video' && !(f.type.startsWith('video') || /\.(mp4|webm|mov|mkv|3gp)$/i.test(f.name))) { toast(t('vs_needVideo')); return; }
      src = { file: f, name: stripExt(f.name), dur: 0, size: f.size, kind: f.type.startsWith('video') ? 'video' : 'audio' };
      paint();
    } }, h('span', { class: 'tr-opt-ic', html: ic('upload') }), h('span', { class: 'tr-opt-tx' }, h('b', null, t(mode === 'video' ? 'vs_pickVideo' : 'vs_pickVoice')), h('small', null, t('vs_pickS'))));
    const recBtn = mode === 'voice' ? h('button', { class: 'tr-opt vs-src', type: 'button', dataset: { act: 'record' }, onClick: async () => {
      const { openRecorder } = await import('../tx/recorder.js');
      openRecorder({ title: t('tx_recTitle'), onUse: ({ blob, ext, mime, dur }) => { src = { file: new File([blob], `${t('tx_recName')} ${stamp()}.${ext}`, { type: mime || blob.type }), name: `${t('tx_recName')} ${stamp()}`, dur, size: blob.size, kind: 'audio' }; paint(); } });
    } }, h('span', { class: 'tr-opt-ic', html: ic('mic') }), h('span', { class: 'tr-opt-tx' }, h('b', null, t('vs_recordNow')), h('small', null, t('vs_recordNowS')))) : null;
    return [h('div', { class: 'vs-srcrow' }, [recBtn, pickBtn].filter(Boolean))];
  };

  function paintLight() { go.disabled = !ready(); }
  const ready = () => !started && !!engine && !!getVoice(voice) && (mode === 'text' ? text.trim().length > 0 : !!src);

  function paint() {
    srcBox.replaceChildren(...sourceRow());
    textBox.replaceChildren(...(mode === 'text' ? [ta, counter] : []));
    const vs = listVoices();
    voiceBox.replaceChildren(h('div', { class: 'tr-lab' }, t('vs_inWhich')), h('div', { class: 'vs-vrow' }, [...vs.map((v) =>
      h('button', { class: 'vs-vchip' + (voice === v.id ? ' on' : ''), type: 'button', dataset: { voice: v.id }, 'aria-pressed': String(voice === v.id), onClick: () => { voice = v.id; paint(); } }, avatar(v), h('b', { dir: 'auto' }, v.name))),
      h('button', { class: 'vs-vchip add', type: 'button', onClick: async () => { const nv = await makeVoice(); if (nv) { voice = nv.id; paint(); } } }, h('span', { class: 'vs-av plus', html: ic('plus') }), h('b', null, t('vs_addVoice')))]));
    engBox.replaceChildren(h('div', { class: 'tr-lab' }, t('vs_how')), ...engines.map((e) => {
      const warm = e.id === 'device' && e.ready;
      let sub;
      if (e.ok) {
        sub = e.id === 'cloud' ? t('vs_engS_cloud') : t(mode === 'text' ? (warm ? 'vs_engS_deviceTextReady' : 'vs_engS_deviceText') : 'vs_engS_device', { mb: TTS_MB });
        if (e.id === 'cloud' && Number.isFinite(e.left) && e.left >= 0) sub += ' · ' + (mode === 'text' ? t('vs_leftChars', { n: e.left }) : t('vs_leftSecs', { s: e.left }));
      } else sub = t('vs_engNo_' + (['offline', 'no_voice', 'no_server', 'sub_ended', 'no_model', 'bad_token', 'session_ended', 'blocked', 'device_changed', 'no_account'].includes(e.why) ? e.why : 'other'));
      return h('button', { class: 'tr-opt' + (engine === e.id ? ' on' : '') + (e.ok ? '' : ' off'), type: 'button', disabled: !e.ok, 'aria-pressed': String(engine === e.id), dataset: { eng: e.id }, onClick: () => { engine = e.id; paint(); } },
        h('span', { class: 'tr-opt-ic', html: ic(e.id === 'cloud' ? 'cloud' : 'mobile') }),
        h('span', { class: 'tr-opt-tx' }, h('b', null, t('vs_eng_' + e.id)), h('small', null, sub)),
        h('span', { class: 'tr-opt-ck', html: ic('check') }));
    }));
    // options: language of the text (offline reading), how close (offline move)
    const opts = [];
    if (mode === 'text' && engine === 'device') {
      opts.push(h('div', { class: 'tr-lab' }, t('vs_lang')), h('div', { class: 'tr-chips wrap' }, TTS_LANGS.map((l) =>
        h('button', { class: 'tr-chip sm' + (lang === l ? ' on' : ''), type: 'button', dataset: { lang: l }, onClick: async () => { lang = l; langPicked = true; await refreshEngines(); paint(); } }, LANG_NAME[l] || l))));
    }
    if (engine === 'device') {
      opts.push(h('div', { class: 'tr-lab' }, t('vs_strength')), h('div', { class: 'tr-chips' }, [1, 0.5].map((k) =>
        h('button', { class: 'tr-chip' + (strength === k ? ' on' : ''), type: 'button', dataset: { strength: String(k) }, onClick: () => { strength = k; paint(); } }, h('b', null, t(k === 1 ? 'vs_str_full' : 'vs_str_half')), h('small', null, t(k === 1 ? 'vs_str_fullS' : 'vs_str_halfS'))))));
    }
    optBox.replaceChildren(...opts);
    noteEl.textContent = t(engine === 'cloud' ? 'vs_noteCloud' : mode === 'text' ? 'vs_noteDeviceText' : 'vs_noteDevice');
    go.disabled = !ready();
  }
  paint();
  body.append(...[srcBox, mode === 'text' ? textBox : null, voiceBox, engBox, optBox, mode === 'text' ? null : cleanChoice({ value: clean, onChange: (c) => { clean = c; } }), noteEl, go].filter(Boolean));

  async function start() {
    if (!ready()) return;
    started = true;
    setSetting('vsLast', voice); setSetting('vsEngine', engine); setSetting('vsLang', lang); setSetting('vsStrength', strength); setSetting('vsLangPicked', langPicked); if (mode !== 'text') setSetting('vsClean', clean);
    S.close();
    await runJob({ mode, item, src, voice, text, lang, engine, strength, clean, onDone: o.onDone });
  }
}

async function runJob(j) {
  const { mode, voice, engine } = j;
  const v = getVoice(voice);
  const ctl = new AbortController();
  const screen = runScreen({ src: mode === 'video' ? 'video' : 'voice', engine, label: t('vs_eng_' + engine), phases: PHASES, keep: mode === 'video' ? t('vs_keepOpenVideo') : t('vs_keepOpen'), onCancel: () => ctl.abort() });
  const prog = (p) => screen.set(p);
  try {
    let blob = null;
    if (mode !== 'text') {
      blob = j.src.file || (j.src.id ? await getBlob(j.src.id) : null);
      if (!blob) { const e = new Error('decode'); e.code = 'decode'; throw e; }
    }
    const res = await runVoiceJob({ mode, engine, voice, text: j.text, lang: j.lang, blob, strength: j.strength, clean: j.clean, onProgress: prog, signal: ctl.signal });
    let out;
    if (mode === 'video') {
      const { muxVideo } = await import('./mux.js');
      prog({ phase: 'mux', pct: 0 });
      const m = await muxVideo(blob, res.pcm, res.rate, { signal: ctl.signal, onProgress: (p) => prog({ phase: 'mux', pct: p }) });
      out = { blob: m.blob, ext: m.ext };
    } else out = asFile(res);
    prog({ phase: 'save', pct: 0.98 });
    const base = mode === 'text' ? (j.text.trim().replace(/\s+/g, ' ').slice(0, 28) || t('vs_made')) : j.src.name;
    const name = `${base} · ${v.name}`.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ');
    const file = new File([out.blob], `${name}.${out.ext}`, { type: out.ext === 'wav' ? 'audio/wav' : out.ext === 'mp3' ? 'audio/mpeg' : 'video/webm' });
    const r = await importFiles([file], j.item ? j.item.folderId || null : null, { quiet: true, noSubs: true });
    const id = (r.ids || [])[0];
    if (!id) { const e = new Error('save'); e.code = 'engine_failed'; throw e; }
    updateItem(id, { vs: { mode, voice: v.name, engine, at: Date.now(), from: j.src ? j.src.name : '' } });
    forgetCloudInfo();
    screen.end();
    sfx('open');
    doneSheet(id, { mode, voiceName: v.name, engine, move: res.move, onDone: j.onDone, again: () => startVoiceJob(mode, { id: j.item && j.item.id, file: j.src && j.src.file, name: j.src && j.src.name, text: j.text, voice }) });
  } catch (e) {
    screen.end();
    if (e && e.code === 'cancelled') return;
    failSheet(e, j);
  }
}

function doneSheet(id, { mode, voiceName, engine, move, onDone, again }) {
  const it = state.items.get(id);
  const S = openSheet({ title: t('vs_doneTitle'), className: 'tr-sheet vs-sheet vs-done' });
  const media = h(mode === 'video' ? 'video' : 'audio', { class: 'vs-player', controls: true, preload: 'metadata', playsinline: true });
  getBlob(id).then((b) => { if (b) { const url = URL.createObjectURL(b); media.src = url; media.addEventListener('emptied', () => URL.revokeObjectURL(url), { once: true }); } });
  S.body.append(...[
    h('div', { class: 'vs-done-head' }, h('span', { class: 'vs-done-ic', html: ic('check') }), h('div', null, h('b', { dir: 'auto' }, it ? stripExt(it.name) : ''), h('small', null, t('vs_doneSub', { voice: voiceName, eng: t('vs_eng_' + engine) })))),
    media,
    move && move.moved ? h('p', { class: 'tr-note' }, t('vs_moveDone', { s: move.semis > 0 ? '+' + move.semis : String(move.semis) })) : null,
    h('p', { class: 'tr-note' }, t(engine === 'cloud' ? 'vs_doneCloud' : 'vs_doneDevice')),
    h('button', { class: 'btn primary lg tr-go', type: 'button', onClick: async () => { S.close(); media.pause(); (await import('../viewers/index.js')).openItem(id); } }, h('span', { html: ic('play') }), t('vs_openPlayer')),
    h('div', { class: 'vs-done-row' },
      h('button', { class: 'btn ghost', type: 'button', onClick: async () => { const { exportItem } = await import('../actions.js'); exportItem(id); }, }, h('span', { html: ic('share') }), t('share')),
      h('button', { class: 'btn ghost', type: 'button', onClick: () => { S.close(); media.pause(); again(); } }, h('span', { html: ic('refresh') }), t('vs_again')))].filter(Boolean));
  onDone && onDone(id);
}

function failSheet(e, j) {
  const key = errKey(e);
  const S = openSheet({ title: t('vs_failTitle'), className: 'tr-sheet vs-sheet' });
  const canPhone = j.engine === 'cloud';
  S.body.append(...[
    h('p', { class: 'vs-fail', role: 'alert' }, t(key)),
    e && e.detail ? h('p', { class: 'tr-note vs-detail', dir: 'ltr' }, String(e.detail)) : null,
    canPhone ? h('button', { class: 'btn primary lg tr-go', type: 'button', onClick: () => { S.close(); runJob({ ...j, engine: 'device' }); } }, h('span', { html: ic('mobile') }), t('vs_usePhone')) : null,
    h('button', { class: 'btn ghost lg', type: 'button', onClick: () => { S.close(); runJob(j); } }, h('span', { html: ic('refresh') }), t('vs_tryAgain')),
    h('button', { class: 'btn ghost', type: 'button', onClick: () => S.close() }, t('close'))].filter(Boolean));
}
