// The ways a voice is made. One door (runVoiceJob), two engines:
//   cloud   the access server asks a voice service (ElevenLabs, with the owner's key) to clone the person's voice from their recordings and then
//           speak a text in it, or re-voice a recording (speech to speech). A real clone, needs the internet and a running subscription.
//   device  no internet: a voice that is not the person's, moved towards it (pitch + colour: "tone match", vs/dsp.js). From a text, a small speech model
//           (MMS, through transformers.js) reads it first. It sounds closer to the person, it does NOT sound like them.
// Nothing here can be checked against the real service or the real speech model in the test sandbox: the tests drive the same code paths with
// globalThis.__ahosVsMock ({ request, tts }); the first real run on a phone is the real test. Errors carry a code the screen turns into a sentence.
import { gateEnabled, access, vsRequest } from '../auth.js';
import { cutPoints, wavPiece } from '../tx/audio.js';
import { splitSentences } from '../tx/summary.js';
import { offlinePack, loadTf, PACK_BASE } from '../tx/engines.js';
import { decodeMono, toWav } from './audio.js';
import { cleanFor, asChoice } from '../clean/auto.js';
import { convertTone, joinPieces, levelTo } from './dsp.js';
import { getVoice, samplesWav, setRemote } from './voices.js';

const err = (code, extra) => Object.assign(new Error(code), { code, ...(extra || {}) });
const aborted = (sig) => { if (sig && sig.aborted) throw err('cancelled'); };
const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;
const mock = () => globalThis.__ahosVsMock || null;
const req = (path, opts) => (mock() && mock().request ? mock().request(path, opts) : vsRequest(path, opts));

export const RATE = 24000;                         // what a recording is read at for the offline move
export const MAX_TEXT = 2500;                      // characters in one go (what the server takes)
/** Offline text readers (MMS, one small model per language, about 40 MB each). Arabic and English are the ones this was made for. */
export const TTS_MODELS = { ar: 'Xenova/mms-tts-ara', en: 'Xenova/mms-tts-eng', fr: 'Xenova/mms-tts-fra', de: 'Xenova/mms-tts-deu', es: 'Xenova/mms-tts-spa', ru: 'Xenova/mms-tts-rus', pt: 'Xenova/mms-tts-por' };
export const TTS_MB = 40;
export const TTS_LANGS = Object.keys(TTS_MODELS);

/** Codes the screen has a sentence for. */
export const errKey = (e) => {
  const c = e && e.code;
  return ['offline', 'cancelled', 'decode', 'empty', 'too_long', 'too_short', 'no_voice', 'no_voice_id', 'no_samples', 'engine_failed', 'timeout', 'quota', 'busy',
    'voice_limit', 'bad_audio', 'provider_key', 'provider_quota', 'provider_plan', 'bad_token', 'session_ended', 'blocked', 'sub_ended', 'device_changed', 'no_account', 'no_server', 'mux', 'no_text'].includes(c) ? 'vs_err_' + c : 'vs_err_other';
};

/* ------------------------------------------------------------------ what can run now */
let cloudMemo = null;
/** What the server says: { ok, on (the server has a voice service key), left (characters left today, -1 = no limit), leftSecs, voices, maxVoices, why }. */
export async function cloudInfo(force = false) {
  if (!force && cloudMemo && Date.now() - cloudMemo.at < 60000) return cloudMemo.v;
  let v = { ok: false, on: false, left: 0, leftSecs: 0, voices: 0, maxVoices: 0, why: 'no_server' };
  try {
    if (mock() && mock().info) v = { ok: true, ...(await mock().info()) };
    else if (gateEnabled() && access().ok) { const { data: r } = await vsRequest('info', { json: {}, timeout: 12000 }); v = { ok: true, on: !!r.on, left: Number(r.left), leftSecs: Number(r.leftSecs), voices: r.voices | 0, maxVoices: r.maxVoices | 0, why: r.on ? '' : 'no_voice' }; }
  } catch (e) { v = { ok: false, on: false, left: 0, leftSecs: 0, voices: 0, maxVoices: 0, why: (e && e.code) || 'offline' }; }
  cloudMemo = { at: Date.now(), v };
  return v;
}
export const forgetCloudInfo = () => { cloudMemo = null; };

/** Is the small reader for this language on the phone (inside the app, or fetched once before)? */
export async function ttsReady(lang) {
  try {
    const pk = await offlinePack();
    if (pk && pk.lib && pk.tts && pk.tts[lang]) return true;
  } catch { /* no pack */ }
  try {
    if (typeof caches === 'undefined') return false;
    for (const name of await caches.keys()) {
      const c = await caches.open(name);
      for (const r of await c.keys()) if (r.url.includes(TTS_MODELS[lang] || '@@') && /\.onnx/.test(r.url)) return true;
    }
  } catch { /* no cache API */ }
  return false;
}

/** Engines that make sense, best first: [{ id, ok, why, ready, left }]. `ready` = it can run with no internet right now. */
export async function enginesFor(mode, lang = 'ar') {
  const c = await cloudInfo();
  const cloud = { id: 'cloud', ok: c.ok && c.on && online(), why: !online() ? 'offline' : c.why, left: mode === 'text' ? c.left : c.leftSecs, ready: false };
  if (mode !== 'text') return [cloud, { id: 'device', ok: true, why: '', ready: true }];
  const ready = mock() && mock().tts ? true : await ttsReady(lang);
  const ok = online() || ready;
  return [cloud, { id: 'device', ok, why: ok ? '' : 'no_model', ready }];
}

/* ------------------------------------------------------------------ cloud */
/** The clone at the server for this voice: made from the recordings the first time (and again after more recordings were added). */
export async function ensureRemote(voiceId, onProgress = () => {}) {
  const v = getVoice(voiceId);
  if (!v) throw err('no_voice');
  if (v.remote && v.remote.id && !v.stale) return v.remote.id;
  if (v.remote && v.remote.id && v.stale) { try { await req('forget', { json: { voice: v.remote.id }, timeout: 20000 }); } catch { /* it is replaced anyway */ } }
  onProgress({ phase: 'clone', pct: 0 });
  const { blob, secs } = await samplesWav(v, 120);
  if (secs < 8) throw err('too_short');
  let id;
  try {
    const r = await req('clone', { body: blob, query: '?name=' + encodeURIComponent(v.name), timeout: 120000 });
    id = r.data && r.data.id;
  } catch (e) { throw wrap(e); }
  if (!id) throw err('server_error');
  setRemote(v.id, { id, at: Date.now() });
  cloudMemo = null;
  onProgress({ phase: 'clone', pct: 1 });
  return id;
}
/** Deletes the clone at the server (the voice itself stays on the phone). Never throws. */
export async function forgetRemote(voiceId) {
  const v = getVoice(voiceId);
  if (!v || !v.remote || !v.remote.id) return false;
  try { await req('forget', { json: { voice: v.remote.id }, timeout: 20000 }); cloudMemo = null; return true; } catch { return false; }
}
function wrap(e) {
  if (e && e.code === 'timeout') return err('timeout');
  return err((e && e.code) || 'server_error', { detail: e && e.detail, retry: e && e.retry, left: e && e.left });
}

async function speakCloud({ voice, text, onProgress, signal }) {
  const id = await ensureRemote(voice, onProgress);
  aborted(signal);
  onProgress({ phase: 'speak', pct: 0.3 });
  let r;
  try { r = await req('speak', { json: { voice: id, text }, timeout: 120000 }); } catch (e) { throw wrap(e); }
  const { dur } = await decodeMono(r.blob, RATE).catch(() => ({ dur: 0 }));
  return { file: { blob: r.blob, ext: 'mp3' }, dur };
}

async function convertCloud({ voice, pcm, rate, onProgress, signal }) {
  const id = await ensureRemote(voice, onProgress);
  const dur = pcm.length / rate, pts = cutPoints(pcm, rate, dur, 100), outs = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    aborted(signal);
    onProgress({ phase: 'convert', pct: i / (pts.length - 1) });
    const wav = wavPiece(pcm, rate, pts[i], pts[i + 1]);
    let r;
    try { r = await req('convert', { body: wav, query: '?voice=' + encodeURIComponent(id), timeout: 180000 }); } catch (e) { throw wrap(e); }
    outs.push(r.blob);
  }
  onProgress({ phase: 'convert', pct: 1 });
  if (outs.length === 1) { const d = await decodeMono(outs[0], RATE); return { file: { blob: outs[0], ext: 'mp3' }, pcm: d.pcm, rate: d.rate, dur: d.dur }; }
  const parts = [];
  for (const b of outs) { const d = await decodeMono(b, RATE); parts.push(d.pcm); }
  const joined = joinPieces(parts, RATE);
  return { pcm: joined, rate: RATE, dur: joined.length / RATE };
}

/* ------------------------------------------------------------------ on the phone */
const ttsPipes = new Map();
async function loadTts(lang, onProgress) {
  if (ttsPipes.has(lang)) return ttsPipes.get(lang);
  const pk = await offlinePack();
  const local = !!(pk && pk.lib && pk.tts && pk.tts[lang]);
  if (!local && !online() && !(await ttsReady(lang))) throw err('offline');
  try {
    onProgress({ phase: 'engine', pct: 0 });
    const lib = await loadTf(pk);
    lib.env.allowLocalModels = local;
    lib.env.allowRemoteModels = !local;
    if (local) lib.env.localModelPath = PACK_BASE + 'models/';
    const files = new Map();
    const opts = {
      dtype: local && pk.tts[lang].dtype ? pk.tts[lang].dtype : 'q8',
      progress_callback: (x) => {
        if (!x || !x.file) return;
        if (x.status === 'progress' && x.total) files.set(x.file, { l: x.loaded || 0, t: x.total });
        let l = 0, t = 0;
        for (const f of files.values()) { l += f.l; t += f.t; }
        if (t) onProgress({ phase: 'model', pct: Math.min(1, l / t), mb: Math.round(t / 1048576) });
      },
    };
    const p = lib.pipeline('text-to-speech', local ? pk.tts[lang].id : TTS_MODELS[lang], opts);
    ttsPipes.set(lang, p);
    p.catch(() => ttsPipes.delete(lang));
    return await p;
  } catch (e) {
    ttsPipes.delete(lang);
    if (e && e.code) throw e;
    throw err(online() ? 'engine_failed' : 'offline', { detail: String((e && e.message) || e).slice(0, 160) });
  }
}

/** Pieces short enough for the small reader: sentences, long ones cut at a comma or a space. */
export function readingPieces(text, max = 200) {
  const out = [];
  for (const s of splitSentences(text)) {
    let rest = s.trim();
    while (rest.length > max) {
      let cut = Math.max(rest.lastIndexOf('،', max), rest.lastIndexOf(',', max), rest.lastIndexOf(' ', max));
      if (cut < max * 0.4) cut = max;
      out.push(rest.slice(0, cut + 1).trim()); rest = rest.slice(cut + 1).trim();
    }
    if (rest) out.push(rest);
  }
  return out.filter((p) => /[\p{L}\p{N}]/u.test(p));
}

/** The small reader says the text: { pcm, rate } (one voice that is nobody's, at the reader's own rate). */
export async function readAloud(text, lang, { onProgress = () => {}, signal } = {}) {
  const pieces = readingPieces(text);
  if (!pieces.length) throw err('no_text');
  const m = mock();
  const tts = m && m.tts ? (s) => m.tts(s, lang) : null;
  const pipe = tts ? null : await loadTts(lang, onProgress);
  const parts = [];
  let rate = 16000;
  for (let i = 0; i < pieces.length; i++) {
    aborted(signal);
    onProgress({ phase: 'speak', pct: i / pieces.length });
    let o;
    try { o = tts ? await tts(pieces[i]) : await pipe(pieces[i]); } catch (e) { throw err('engine_failed', { detail: String((e && e.message) || e).slice(0, 160) }); }
    if (!o || !o.audio || !o.audio.length) continue;
    rate = o.sampling_rate || rate;
    parts.push(Float32Array.from(o.audio), new Float32Array(Math.round(rate * 0.16)));          // a short breath between sentences
  }
  if (!parts.length) throw err('engine_failed', { detail: 'empty speech' });
  const total = parts.reduce((a, p) => a + p.length, 0), pcm = new Float32Array(total);
  let at = 0;
  for (const p of parts) { pcm.set(p, at); at += p.length; }
  onProgress({ phase: 'speak', pct: 1 });
  return { pcm, rate };
}

async function speakDevice({ voice, text, lang, strength, onProgress, signal }) {
  const v = getVoice(voice);
  const spoken = await readAloud(text, lang, { onProgress, signal });
  aborted(signal);
  onProgress({ phase: 'match', pct: 0 });
  const r = convertTone(spoken.pcm, spoken.rate, v && v.profile, { strength, onProgress: (p) => onProgress({ phase: 'match', pct: p }) });
  const pcm = levelTo(r.pcm, spoken.rate, 0.12);
  return { pcm, rate: spoken.rate, dur: pcm.length / spoken.rate, move: r };
}

async function convertDevice({ voice, pcm, rate, strength, onProgress }) {
  const v = getVoice(voice);
  onProgress({ phase: 'match', pct: 0 });
  const r = convertTone(pcm, rate, v && v.profile, { strength, onProgress: (p) => onProgress({ phase: 'match', pct: p }) });
  if (!r.moved) throw err('no_voice');
  return { pcm: r.pcm, rate, dur: r.pcm.length / rate, move: r };
}

/* ------------------------------------------------------------------ the door */
/**
 * runVoiceJob({ mode: 'text' | 'voice' | 'video', engine, voice (id), text, lang, blob (the recording / video), strength 0..1, onProgress, signal })
 * Resolves { file?: { blob, ext } (the answer as a file, when the engine already has one), pcm?, rate?, dur, move? }.
 */
export async function runVoiceJob(o) {
  const { mode, engine, voice, onProgress = () => {}, signal } = o;
  const strength = typeof o.strength === 'number' ? o.strength : 1;
  if (!getVoice(voice)) throw err('no_voice');
  if (mode === 'text') {
    const text = String(o.text || '').trim().slice(0, MAX_TEXT);
    if (!text) throw err('no_text');
    return engine === 'cloud' ? speakCloud({ voice, text, onProgress, signal }) : speakDevice({ voice, text, lang: o.lang || 'ar', strength, onProgress, signal });
  }
  onProgress({ phase: 'prepare', pct: 0 });
  const src = await decodeMono(o.blob, RATE);
  aborted(signal);
  // the noise under the source would be carried into the new voice: take it out first when asked (or on "auto" when the recording is noisy)
  const { pcm } = await cleanFor(src.pcm, src.rate, asChoice(o.clean), { signal, onProgress: (p) => onProgress({ phase: 'clean', pct: p }) });
  aborted(signal);
  if (engine === 'cloud') return convertCloud({ voice, pcm, rate: src.rate, onProgress, signal });
  return convertDevice({ voice, pcm, rate: src.rate, strength, onProgress });
}

/** The answer as a file: the engine's own (an MP3 from the server) or a WAV made from the samples. */
export function asFile(res) {
  if (res.file) return res.file;
  return { blob: toWav(res.pcm, res.rate || RATE), ext: 'wav' };
}
