// Reading text aloud, and saying one word. Three voices, the person's choice (or "auto": the best one that works right now):
//   phone  – the voices installed on the phone (work with no internet when the phone has the language's voice)
//   neural – a speech model downloaded once (about 40 MB per language), then works with no internet
//   cloud  – the server (needs internet)
import { txCall } from '../auth.js';
import { loadPipeline, cachedModels, cloudInfo } from './engines.js';
import { pieces } from './translate.js';

const MMS = { ar: 'ara', en: 'eng', fr: 'fra', de: 'deu', es: 'spa', tr: 'tur', ru: 'rus', hi: 'hin', pt: 'por', nl: 'nld', pl: 'pol', uk: 'ukr', fa: 'fas', ur: 'urd', id: 'ind', ko: 'kor' };
/** The downloadable voice model for a language, or null. */
export const mmsModel = (lang) => (MMS[lang] ? { id: `Xenova/mms-tts-${MMS[lang]}`, mb: 40 } : null);
const err = (code, extra) => Object.assign(new Error(code), { code, ...(extra || {}) });
const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;

/** Text cut into pieces a voice can say in one go (sentences), keeping order. */
export const speechPieces = (text, max = 190) => pieces(text, max);

/** The phone's voices for a language: [{ name, lang, local }] (waits a moment for the list to load). */
let noVoicesAt = 0;                       // when the phone last had no voices at all after a wait: do not wait for them again for a while
export function phoneVoices(lang) {
  return new Promise((res) => {
    const ss = globalThis.speechSynthesis;
    if (!ss || typeof ss.getVoices !== 'function') return res([]);
    const all = () => ss.getVoices();
    const pick = () => all().filter((v) => !lang || String(v.lang || '').toLowerCase().replace('_', '-').startsWith(lang)).map((v) => ({ name: v.name, lang: v.lang, local: v.localService !== false }));
    const now = pick();
    if (now.length || all().length || Date.now() - noVoicesAt < 30000) return res(now);       // (the list is loaded: a language without a voice is an answer, not a reason to wait)
    let done = false;
    const fin = () => { if (done) return; done = true; if (!all().length) noVoicesAt = Date.now(); res(pick()); };
    setTimeout(fin, 1200);
    try { ss.addEventListener('voiceschanged', fin, { once: true }); } catch { /* old webview */ }
  });
}

/** What can speak this language now: [{ id, ok, why?, mb?, have? }] in the order "auto" tries them. */
export async function speakChoices(lang) {
  const voices = await phoneVoices(lang);
  const m = mmsModel(lang);
  const have = m ? await cachedModels([m.id]) : new Set();
  let cloud = { ok: false, why: 'offline' };
  try { if (online()) { const c = await cloudInfo(); cloud = { ok: !!(c && c.ok && c.ai), why: c && c.ok && c.ai ? '' : (c && c.why) || 'no_ai' }; } } catch { /* no server */ }
  return [
    { id: 'phone', ok: voices.length > 0, why: voices.length ? '' : 'no_voice', voices },
    { id: 'neural', ok: !!m && (have.has(m.id) || online()), why: !m ? 'no_model' : have.has(m.id) || online() ? '' : 'offline', mb: m ? m.mb : 0, have: !!m && have.has(m.id), model: m },
    { id: 'cloud', ok: cloud.ok && online(), why: cloud.ok && online() ? '' : cloud.why || 'offline' },
  ];
}
/** The voice "auto" picks: the phone's own (instant, private), else a downloaded model, else the server. null when nothing can speak this language now. */
export async function bestVoice(lang) {
  const list = await speakChoices(lang);
  const ready = list.find((c) => c.id === 'phone' && c.ok) || list.find((c) => c.id === 'neural' && c.ok && c.have) || list.find((c) => c.id === 'cloud' && c.ok) || list.find((c) => c.id === 'neural' && c.ok);
  return ready ? ready.id : null;
}

function wavBlob(f32, rate) {
  const n = f32.length, b = new ArrayBuffer(44 + n * 2), v = new DataView(b), w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, f32[i])) * 32767, true);
  return new Blob([b], { type: 'audio/wav' });
}
const b64Blob = (b64, mime) => { const bin = atob(b64), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new Blob([u], { type: mime || 'audio/mpeg' }); };

/** One piece of text as a sound file, by the neural (downloaded) model or the server. */
async function makeSound(engine, text, lang, onProgress) {
  if (engine === 'neural') {
    const m = mmsModel(lang);
    if (!m) throw err('no_model');
    let tts;
    try { tts = await loadPipeline('text-to-speech', m.id, { dtype: 'q8', onProgress }); } catch (e) { if (e && e.code === 'offline') throw e; tts = await loadPipeline('text-to-speech', m.id, { dtype: 'fp32', onProgress }); }
    let out;
    try { out = await tts(text); } catch (e) { throw err('engine_failed', { detail: String((e && e.message) || e).slice(0, 160) }); }
    return wavBlob(out.audio, out.sampling_rate || 16000);
  }
  const r = await txCall('speak', { text, lang }, 60000);
  return b64Blob(r.audio, r.mime);
}

/**
 * A reader: createSpeaker({ engine, lang, rate, voice, onState, onChunk, onError }) -> { play(list, from), pause(), resume(), stop(), seek(i), setRate(r), state }
 * onState: 'idle' | 'loading' | 'playing' | 'paused' | 'error'; onChunk(i): which piece is being said now (-1 when it ends).
 */
export function createSpeaker({ engine = 'phone', lang = 'en', rate = 1, voice = '', onState = () => {}, onChunk = () => {}, onError = () => {}, onProgress = () => {} } = {}) {
  let list = [], idx = 0, tok = 0, st = 'idle', audio = null;
  const set = (s) => { st = s; onState(s); };
  const halt = () => { tok++; try { globalThis.speechSynthesis && globalThis.speechSynthesis.cancel(); } catch { /* none */ } if (audio) { const a = audio; audio = null; try { a.pause(); } catch { /* gone */ } } };
  const say = (text) => new Promise((res, rej) => {
    const ss = globalThis.speechSynthesis;
    if (!ss) return rej(err('no_voice'));
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang; u.rate = rate;
    if (voice) { const v = ss.getVoices().find((x) => x.name === voice); if (v) u.voice = v; }
    u.onend = () => res();
    u.onerror = (e) => (e && (e.error === 'canceled' || e.error === 'interrupted') ? res() : rej(err('engine_failed', { detail: String((e && e.error) || '') })));
    ss.speak(u);
  });
  const play1 = (blob) => new Promise((res, rej) => {
    const url = URL.createObjectURL(blob), a = new Audio(url);
    audio = a; a.playbackRate = rate; try { a.preservesPitch = true; } catch { /* old */ }
    a.onended = () => { URL.revokeObjectURL(url); res(); };
    a.onerror = () => { URL.revokeObjectURL(url); rej(err('engine_failed')); };
    a.onpause = () => { if (audio !== a) res(); };
    a.play().catch(rej);
  });
  async function loop(my) {
    set('loading');
    try {
      let ready = null;
      for (; idx < list.length && my === tok; idx++) {
        onChunk(idx);
        if (engine === 'phone') { set('playing'); await say(list[idx]); continue; }
        const cur = ready || await makeSound(engine, list[idx], lang, onProgress);
        ready = null;
        if (my !== tok) return;
        const pre = idx + 1 < list.length ? makeSound(engine, list[idx + 1], lang, onProgress).catch(() => null) : null;      // the next piece is made while this one plays
        set('playing');
        await play1(cur);
        if (my !== tok) return;
        ready = pre ? await pre : null;
      }
      if (my === tok) { idx = 0; set('idle'); onChunk(-1); }
    } catch (e) { if (my === tok) { set('error'); onError(e); } }
  }
  const api = {
    get state() { return st; },
    get index() { return idx; },
    play(items, from = 0) { halt(); list = (items || []).map((x) => String(x || '').trim()).filter(Boolean); idx = Math.max(0, Math.min(from, list.length - 1)); if (!list.length) return; loop(tok); },
    pause() { if (st !== 'playing' && st !== 'loading') return; halt(); set('paused'); },
    resume() { if (st !== 'paused') return; loop(++tok); },
    stop() { halt(); idx = 0; set('idle'); onChunk(-1); },
    seek(i) { const items = list; api.play(items, i); },
    setRate(r) { rate = r; if (audio) audio.playbackRate = r; else if (st === 'playing' && engine === 'phone') { halt(); loop(++tok); } },
  };
  return api;
}

/** Says one word (or a short phrase) once, with the voice that works best right now. Resolves the engine used. Throws no_voice when nothing can speak the language. */
export async function sayWord(text, lang, { prefer = 'auto', voice = '', onProgress } = {}) {
  const engine = prefer === 'auto' || !prefer ? await bestVoice(lang) : prefer;
  if (!engine) throw err('no_voice');
  await new Promise((res, rej) => {
    const sp = createSpeaker({ engine, lang, voice, onProgress, onState: (s) => { if (s === 'idle') res(); }, onError: rej });
    sp.play([text]);
  });
  return engine;
}
