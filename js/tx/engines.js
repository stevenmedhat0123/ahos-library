// The ways a sound, a video or a photo becomes text. Three engines, one door (runEngine):
//   cloud   the access server listens with a large Whisper model (members and the owner, needs the internet) – the best for Arabic and long files
//   device  Whisper running on the phone (transformers.js); the engine and the model are downloaded once (tiny ~40 MB, base ~80 MB, small ~250 MB)
//   ocr     Tesseract on the phone for photos / scans of text (Arabic + English); the engine and the language data are downloaded once
// Nothing here can be checked against real speech in the test sandbox (no network, no model): the tests drive the same code path with
// globalThis.__ahosTxMock, and the first real run on a phone is the real test. Errors are reported with a code the screen turns into a sentence.
import { decodeMono16k, wavPiece } from './audio.js';
import { levelAudio, planChunks, spokenSeconds, tidySpeech } from './prep.js';
import { prepareImage, confidenceOf, textOf } from './ocrprep.js';
import { cleanSegs, textFromSegs, segsFromText } from './model.js';
import { gateEnabled, access, txCall } from '../auth.js';

export const TF_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.0';   // 4.1 / 4.2 carry an onnx runtime (1.25 / 1.26) that cannot open Whisper's 8-bit decoder; 4.3 does
export const TESS_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.esm.min.js';
export const MODELS = { fast: 'Xenova/whisper-tiny', balanced: 'Xenova/whisper-base', best: 'Xenova/whisper-small', ultra: 'Xenova/whisper-medium' };
export const MODEL_MB = { fast: 40, balanced: 80, best: 250, ultra: 780 };
export const QUALITIES = ['fast', 'balanced', 'best', 'ultra'];       // ultra = the biggest model that runs on a phone: the most accurate, the slowest, a ~780 MB one-time download
/** Languages the person can pick for speech ('' = let the engine find out). */
export const LANGS = ['', 'ar', 'en', 'fr', 'de', 'es', 'tr', 'it', 'ru', 'pt', 'nl', 'pl', 'uk', 'hi', 'ur', 'fa', 'zh', 'ja', 'ko', 'id'];

/** The languages in a language setting: '' = work it out by itself, 'ar' = that one, 'ar,en' = these (speech that mixes them is understood). */
export const parseLangs = (v) => [...new Set(String(v || '').split(',').map((x) => x.trim().toLowerCase()).filter((x) => /^[a-z]{2,3}$/.test(x)))];
const SCRIPT = { ar: 'arabic', fa: 'arabic', ur: 'arabic', ru: 'cyrillic', uk: 'cyrillic', hi: 'devanagari', zh: 'han', ja: 'jp', ko: 'hangul' };
const SCRIPT_RE = { arabic: /[\u0600-\u06FF\u0750-\u077F]/g, latin: /[A-Za-zÀ-ɏ]/g, cyrillic: /[Ѐ-ӿ]/g, devanagari: /[ऀ-ॿ]/g, han: /[一-鿿]/g, jp: /[぀-ヿ一-鿿]/g, hangul: /[가-힯]/g };
/** How much of the letters in `text` belong to the scripts of the chosen languages (1 = all of them). Used to catch a piece the engine wrote in a language nobody chose. */
export function scriptShare(text, langs) {
  const want = new Set(langs.map((l) => SCRIPT[l] || 'latin'));
  let all = 0, mine = 0;
  for (const [name, re] of Object.entries(SCRIPT_RE)) { const n = (String(text).match(re) || []).length; all += n; if (want.has(name)) mine += n; }
  return all ? mine / all : 1;
}

const err = (code, extra) => Object.assign(new Error(code), { code, ...(extra || {}) });
const aborted = (sig) => { if (sig && sig.aborted) throw err('cancelled'); };
const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;

/* ------------------------------------------------------------------ what can run now */
let cloudMemo = null;
/** What the server says about transcription: { ok, ai (the server has Workers AI), left (seconds of speech left today, -1 = no limit) }. */
export async function cloudInfo(force = false) {
  if (globalThis.__ahosCloudMock) return globalThis.__ahosCloudMock;
  if (!force && cloudMemo && Date.now() - cloudMemo.at < 60000) return cloudMemo.v;
  let v = { ok: false, ai: false, left: 0, why: 'no_server' };
  try {
    if (gateEnabled() && access().ok) { const r = await txCall('info', {}, 12000); v = { ok: true, ai: !!r.ai, left: Number(r.left), why: r.ai ? '' : 'no_ai', seen: Array.isArray(r.seen) ? r.seen.map(String) : null, via: r.via || '' }; }
  } catch (e) { v = { ok: false, ai: false, left: 0, why: (e && e.code) || 'offline' }; }
  cloudMemo = { at: Date.now(), v };
  return v;
}

/* ------------------------------------------------------------------ the offline pack */
// The build puts the engines' own files (and, when asked, a speech model) inside the app under offline/tx/, with a small pack.json that names them
// (tools/fetch-tx-pack.mjs). When it is there the engines load from the app itself, so nothing needs the internet; when it is not (this build could not
// make it, or this is the web version) they fall back to the internet and keep what they fetched, which then works offline too.
export const PACK_BASE = new URL('../../offline/tx/', import.meta.url).href;
let packMemo = null;
/** What the app carries inside itself: { v, lib, wasm: { mjs, wasm }, models: { balanced: { id, dtype } }, ocr: { lib, worker, core, lang, langs } } or null. */
export function offlinePack() {
  packMemo = packMemo || (async () => {
    try {
      const r = await fetch(PACK_BASE + 'pack.json', { cache: 'no-store' });
      if (!r.ok || !/json/i.test(r.headers.get('content-type') || '')) return null;
      const j = await r.json();
      return j && j.v === 1 ? j : null;
    } catch { return null; }
  })();
  return packMemo;
}
const OCR_FLAG = 'ahos.txOcrReady';
const ocrWarm = () => { try { return localStorage.getItem(OCR_FLAG) === '1'; } catch { return false; } };
const setOcrWarm = () => { try { localStorage.setItem(OCR_FLAG, '1'); } catch { /* storage blocked */ } };
/** Can photos be read with no internet right now? (the app carries the Arabic + English data, or they were fetched once) */
export async function ocrReady() {
  const pk = await offlinePack();
  const o = pk && pk.ocr;
  return !!(o && o.lib && o.worker && o.core && o.lang && ['ara', 'eng'].every((l) => (o.langs || []).includes(l))) || ocrWarm();
}

/** Which models are already on the phone (so the screen can say "ready" or "will download 80 MB"): inside the app or kept from an earlier download. */
export async function cachedQualities() {
  const have = new Set();
  try {
    const pk = await offlinePack();
    if (pk && pk.models) for (const q of Object.keys(pk.models)) if (QUALITIES.includes(q)) have.add(q);
  } catch { /* no pack */ }
  try {
    if (typeof caches === 'undefined') return have;
    for (const name of await caches.keys()) {
      const c = await caches.open(name);
      for (const req of await c.keys()) for (const q of QUALITIES) if (req.url.includes(MODELS[q]) && /\.onnx/.test(req.url)) have.add(q);
    }
  } catch { /* no cache API */ }
  return have;
}

/** Forgets a model that was downloaded (not one that is inside the app). Resolves the number of files removed. */
export async function forgetModel(q) {
  let n = 0;
  try {
    for (const name of await caches.keys()) {
      const c = await caches.open(name);
      for (const req of await c.keys()) if (req.url.includes(MODELS[q]) && await c.delete(req)) n++;
    }
  } catch { /* no cache API */ }
  pipes.delete(q);
  return n;
}

/** Engines that make sense for a source, best first: [{ id, ok, why, ready }]. `ready` = it can run with no internet. */
export async function enginesFor(src) {
  if (globalThis.__ahosTxMock) return src === 'photo' ? [{ id: 'ocr', ok: true, ready: true }] : [{ id: 'cloud', ok: true }, { id: 'device', ok: true, ready: true }];
  if (src === 'photo') {
    const ready = await ocrReady();
    const ok = online() || ready;
    return [{ id: 'ocr', ok, why: ok ? '' : 'no_model', ready }];
  }
  const c = await cloudInfo();
  const have = await cachedQualities();
  const ok = online() || have.size > 0;
  return [
    { id: 'cloud', ok: c.ok && c.ai && online(), why: !online() ? 'offline' : c.why, left: c.left, seen: c.seen || null },
    { id: 'device', ok, why: ok ? '' : 'no_model', ready: have.size > 0 },
  ];
}

/* ------------------------------------------------------------------ cloud */
const toBase64 = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1] || '');
  r.onerror = () => rej(err('read'));
  r.readAsDataURL(blob);
});

// What the server was told to expect (it hints the model so Arabic and English come out punctuated); a line that is only the hint is dropped from the result.
export const STT_HINTS = ['مرحباً بكم. هذا نص عربي واضح، بعلامات الترقيم الصحيحة.', 'Hello. This is a clear transcript, with proper punctuation and capitalization.', 'مرحباً. هذا اجتماع عن الـ project والـ deadline، and the next step is المراجعة. Hello, أهلاً بكم.'];
const CLOUD_PARALLEL = 3;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The server's Whisper, read in pieces that are each a stretch of speech ending in a pause (tx/prep.js): the sound is levelled first, silence is not sent
 * at all (faster, and it cannot make the model invent lines), and three pieces are read at the same time. The language is found from the first piece and
 * given to the rest, so a long file cannot drift between languages. A piece that fails for a moment is asked again.
 */
async function runCloud({ blob, lang, onProgress, signal }) {
  onProgress({ phase: 'prepare', pct: 0 });
  const { pcm: raw, rate, dur } = await decodeMono16k(blob);
  const pcm = levelAudio(raw, rate);
  const chunks = planChunks(pcm, rate, dur, { maxGap: 3 });       // a pause longer than 3 s is not sent (the server is used by the second)
  if (!chunks.length) throw err('no_text');
  const total = spokenSeconds(chunks) || 1;
  const results = new Array(chunks.length);
  // one language chosen: the engine is told it. Several chosen: it hears speech that mixes them (English words inside Arabic and the other way round) and is
  // only held to those languages; a piece it wrote in another language is read again in the first one chosen. None chosen: it works the language out itself.
  const want = parseLangs(lang), forced = want.length === 1 ? want[0] : '', mixed = want.length > 1;
  const seenLang = new Map();
  let found = forced, doneSecs = 0, next = 0, failed = null;
  const one = async (i) => {
    const c = chunks[i];
    const audio = await toBase64(wavPiece(pcm, rate, c.s, c.e));
    const ask = async (lg) => {
      const body = { audio, lang: lg, secs: Math.ceil(c.e - c.s), hq: 1, ...(mixed ? { langs: want.join(',') } : {}) };
      for (let attempt = 0; ; attempt++) {
        aborted(signal);
        try { return await txCall('stt', body, 180000); } catch (e) {
          const code = e && e.code;
          if ((code === 'timeout' || code === 'server_error') && attempt < 2 && !failed) { await pause(700 * (attempt + 1)); continue; }
          if (code === 'timeout') throw err('timeout');
          throw err(code || 'server_error', { retry: e && e.retry, detail: e && e.detail });
        }
      }
    };
    let r = await ask(forced);
    if (mixed && r && ((r.lang && !want.includes(r.lang)) || scriptShare(r.text || (r.segments || []).map((g) => g.t).join(' '), want) < 0.5)) r = await ask(want[0]);
    return r;
  };
  const finish = (i, r) => {
    results[i] = r;
    if (r && r.lang) seenLang.set(r.lang, (seenLang.get(r.lang) || 0) + chunks[i].e - chunks[i].s);
    doneSecs += chunks[i].e - chunks[i].s;
    onProgress({ phase: 'transcribe', pct: Math.min(1, doneSecs / total) });
  };
  const pool = async () => {
    while (!failed) {
      const i = next++;
      if (i >= chunks.length) return;
      try { finish(i, await one(i)); } catch (e) { failed = e; return; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CLOUD_PARALLEL, chunks.length) }, pool));
  if (failed) throw failed;
  const segs = [];
  chunks.forEach((c, i) => {
    const r = results[i] || {};
    for (const g of r.segments || []) segs.push({ s: c.s + Number(g.s || 0), e: c.s + Number(g.e || g.s || 0), t: g.t });
    if (!r.segments || !r.segments.length) if (r.text) segs.push({ s: c.s, e: c.e, t: r.text });
  });
  const clean = cleanSegs(tidySpeech(segs, STT_HINTS), dur);
  if (!clean.length) throw err('no_text');
  const top = [...seenLang.entries()].sort((a2, b2) => b2[1] - a2[1])[0];
  return { text: textFromSegs(clean), segs: clean, lang: forced || (top ? top[0] : ''), dur };
}

/* ------------------------------------------------------------------ on the phone: Whisper */
let tf = null;
const pipes = new Map();
/** transformers.js: the copy inside the app when there is one, else the internet's. */
export async function loadTf(pk) {
  if (tf) return tf;
  if (globalThis.__ahosTfMock) { tf = globalThis.__ahosTfMock; return tf; }
  if (pk && pk.lib) {
    try {
      const m = await import(/* @vite-ignore */ PACK_BASE + pk.lib);
      if (pk.wasm && pk.wasm.mjs && pk.wasm.wasm) m.env.backends.onnx.wasm.wasmPaths = { mjs: PACK_BASE + pk.wasm.mjs, wasm: PACK_BASE + pk.wasm.wasm };
      tf = m;
      return tf;
    } catch { /* the copy inside the app would not load: the internet's one below */ }
  }
  if (!online()) throw err('offline');
  tf = await import(/* @vite-ignore */ TF_URL);
  return tf;
}
// ONNX Runtime can refuse to open a Whisper model on a phone: "Can't create a session … TransposeDQWeightsForMatMulNBits Missing required scale:
// model.decoder.embed_tokens.weight_scale". Its graph optimiser rewrites the quantised weights and trips over this model (a runtime bug, not a broken file:
// the same files open fine with that optimiser switched off). So a session is tried with progressively plainer options – the first rung that works is
// kept in localStorage and used first from then on:
//   0  the library's own settings (the newer library, 4.3, opens the model as it is)   1  basic optimisations only, quantised-weight fusion off
//   2  no optimisations at all      3  the full-precision model (downloaded only, tiny/base only)
const RUNG_KEY = 'ahos.txRung';
const SESSION_FAIL = /session|qdq|MatMulNBits|required scale|ERROR_CODE|optimi[sz]|graph|initializer|\bort\b|wasm|out of memory|abort/i;
const getRung = () => { try { return Math.max(0, Math.min(3, Number(localStorage.getItem(RUNG_KEY)) || 0)); } catch { return 0; } };
const setRung = (i) => { try { localStorage.setItem(RUNG_KEY, String(i)); } catch { /* storage blocked */ } };
const NO_FUSE = { session: { disable_quant_qdq: '1' } };
/** The options of each rung for a pipeline() call; a rung that does not apply (full precision for a model inside the app, or a big one) is left out. */
export function sessionRungs(local, quality) {
  const r = [
    { name: 'default', opts: {} },
    { name: 'basic', opts: { session_options: { graphOptimizationLevel: 'basic', extra: NO_FUSE } } },
    { name: 'plain', opts: { session_options: { graphOptimizationLevel: 'disabled', extra: NO_FUSE } } },
  ];
  if (!local && quality !== 'best') r.push({ name: 'fp32', opts: { dtype: 'fp32', session_options: { graphOptimizationLevel: 'disabled', extra: NO_FUSE } } });
  return r;
}
async function loadWhisper(quality, onProgress) {
  if (pipes.has(quality)) return pipes.get(quality);
  const pk = await offlinePack();
  const local = !!(pk && pk.models && pk.models[quality] && pk.lib);
  if (!local && !online() && !(await cachedQualities()).has(quality)) throw err('offline');
  const build = (async () => {
    onProgress({ phase: 'engine', pct: 0 });
    const lib = await loadTf(pk);
    lib.env.allowLocalModels = local;
    lib.env.allowRemoteModels = !local;
    if (local) lib.env.localModelPath = PACK_BASE + 'models/';
    const files = new Map();
    const base = {
      progress_callback: (x) => {
        if (!x || !x.file) return;
        if (x.status === 'progress' && x.total) files.set(x.file, { l: x.loaded || 0, t: x.total });
        let l = 0, t = 0;
        for (const f of files.values()) { l += f.l; t += f.t; }
        if (t) onProgress({ phase: 'model', pct: Math.min(1, l / t), mb: Math.round(t / 1048576) });
      },
    };
    base.dtype = (local && pk.models[quality].dtype) || 'q8';   // the 8-bit files, the ones the app has always used (named here so a newer library cannot pick other files and download them again)
    const rungs = sessionRungs(local, quality);
    const first = Math.min(getRung(), rungs.length - 1);
    const tried = [];
    let last = null;
    for (let i = first; i < rungs.length; i++) {
      try {
        const pipe = await lib.pipeline('automatic-speech-recognition', local ? pk.models[quality].id : MODELS[quality], { ...base, ...rungs[i].opts });
        if (i !== first || getRung() !== i) setRung(i);
        return pipe;
      } catch (e) {
        last = e;
        tried.push(rungs[i].name);
        if (!SESSION_FAIL.test(String((e && e.message) || e))) break;       // not about the session (a dropped connection, say): going plainer would not help
      }
    }
    // every rung from the remembered one failed: a remembered rung that was too plain is forgotten so the next try starts from the top
    if (first > 0) setRung(0);
    const e = last || new Error('engine');
    e.tried = tried;
    throw e;
  })();
  pipes.set(quality, build);
  try { return await build; } catch (e) {
    pipes.delete(quality);
    if (e && e.code) throw e;
    throw err(online() ? 'engine_failed' : 'offline', { detail: ((e && e.tried && e.tried.length ? '[' + e.tried.join('>') + '] ' : '') + String((e && e.message) || e)).slice(0, 240) });
  }
}

/* ------------------------------------------------------------------ any other model (translation, reading aloud): downloaded once, then works with no internet */
/** Which of these model ids have files kept on the phone (downloaded before). */
export async function cachedModels(ids) {
  const have = new Set();
  try {
    if (typeof caches === 'undefined') return have;
    for (const name of await caches.keys()) {
      const c = await caches.open(name);
      for (const req of await c.keys()) for (const id of ids) if (req.url.includes('/' + id + '/') && /\.onnx/.test(req.url)) have.add(id);
    }
  } catch { /* no cache API */ }
  return have;
}
/** Deletes the downloaded files of a model from the phone (frees the space; it is downloaded again the next time it is needed). Returns how many files went. */
export async function forgetModelId(id) {
  let n = 0;
  try {
    if (typeof caches === 'undefined') return 0;
    for (const name of await caches.keys()) {
      const c = await caches.open(name);
      for (const req of await c.keys()) if (req.url.includes('/' + id + '/') && await c.delete(req)) n++;
    }
  } catch { /* no cache API */ }
  for (const k of [...otherPipes.keys()]) if (k.includes(':' + id + ':')) otherPipes.delete(k);
  return n;
}
const otherPipes = new Map();
/**
 * Opens a transformers.js pipeline for `task` on model `modelId` (translation, text-to-speech…), downloading it the first time. It uses the same plainer-session ladder
 * as Whisper, so a runtime that cannot open a quantised model gets the gentler settings. Throws like the engines do (offline, engine_failed).
 * onProgress({ phase: 'model', pct, mb }).
 */
export async function loadPipeline(task, modelId, { dtype = 'q8', onProgress = () => {} } = {}) {
  const key = task + ':' + modelId + ':' + dtype;
  if (otherPipes.has(key)) return otherPipes.get(key);
  if (globalThis.__ahosPipeMock) return globalThis.__ahosPipeMock(task, modelId, dtype);
  if (!online() && !(await cachedModels([modelId])).has(modelId)) throw err('offline');
  const build = (async () => {
    const lib = await loadTf(await offlinePack());
    lib.env.allowLocalModels = false; lib.env.allowRemoteModels = true;
    const files = new Map();
    const base = { dtype, progress_callback: (x) => {
      if (!x || !x.file) return;
      if (x.status === 'progress' && x.total) files.set(x.file, { l: x.loaded || 0, t: x.total });
      let l = 0, t = 0;
      for (const f of files.values()) { l += f.l; t += f.t; }
      if (t) onProgress({ phase: 'model', pct: Math.min(1, l / t), mb: Math.round(t / 1048576) });
    } };
    const rungs = sessionRungs(true, 'best');
    const first = Math.min(getRung(), rungs.length - 1);
    let last = null;
    for (let i = first; i < rungs.length; i++) {
      try { const p = await lib.pipeline(task, modelId, { ...base, ...rungs[i].opts }); if (getRung() !== i) setRung(i); return p; } catch (e) {
        last = e;
        if (!SESSION_FAIL.test(String((e && e.message) || e))) break;
      }
    }
    throw last || new Error('engine');
  })();
  otherPipes.set(key, build);
  try { return await build; } catch (e) {
    otherPipes.delete(key);
    if (e && e.code) throw e;
    throw err(online() ? 'engine_failed' : 'offline', { detail: String((e && e.message) || e).slice(0, 200) });
  }
}

async function runDevice({ blob, lang, quality = 'balanced', onProgress, signal }) {
  onProgress({ phase: 'prepare', pct: 0 });
  const { pcm: raw, rate, dur } = await decodeMono16k(blob);
  const pcm = levelAudio(raw, rate);
  const asr = await loadWhisper(quality, onProgress);
  // each piece is one stretch of speech of at most 28 s that ends in a pause: Whisper reads it in a single window (no overlapping re-reading, which costs a
  // third more time and can repeat or drop words at the joins) and the silence between pieces is never read
  const chunks = planChunks(pcm, rate, dur);
  if (!chunks.length) throw err('no_text');
  const total = spokenSeconds(chunks) || 1;
  const segs = [];
  const want = parseLangs(lang), forced = want.length === 1 ? want[0] : '', mixed = want.length > 1;       // (one language: told to the model; several: it hears speech that mixes them)
  let doneSecs = 0;
  for (const c of chunks) {
    aborted(signal);
    const a = Math.floor(c.s * rate), b = Math.min(pcm.length, Math.floor(c.e * rate));
    const piece = pcm.subarray(a, b);
    const over = piece.length / rate > 29.5;
    const read = async (lg) => {
      try { return await asr(piece, { return_timestamps: true, language: lg || undefined, task: 'transcribe', ...(over ? { chunk_length_s: 30, stride_length_s: 5 } : {}) }); } catch (e) {
        throw err('engine_failed', { detail: String(e && e.message || e).slice(0, 160) });
      }
    };
    let out = await read(forced);
    // several languages chosen and this piece came out in another language (usually a short or noisy piece misjudged): read it again in the first one chosen
    if (mixed && out && scriptShare(out.text || '', want) < 0.5) out = await read(want[0]);
    const len = c.e - c.s;
    const parts = Array.isArray(out && out.chunks) && out.chunks.length ? out.chunks : (out && out.text ? [{ timestamp: [0, len], text: out.text }] : []);
    for (const p of parts) {
      const s = Number(p.timestamp && p.timestamp[0]) || 0;
      const e = p.timestamp && p.timestamp[1] != null ? Number(p.timestamp[1]) : len;
      segs.push({ s: c.s + s, e: c.s + e, t: p.text });
    }
    doneSecs += len;
    onProgress({ phase: 'transcribe', pct: Math.min(1, doneSecs / total) });
    await pause(0);                                                   // let the screen breathe between pieces
  }
  const clean = cleanSegs(tidySpeech(segs), dur);
  if (!clean.length) throw err('no_text');
  return { text: textFromSegs(clean), segs: clean, lang: forced, dur };
}

/* ------------------------------------------------------------------ on the phone: reading a photo */
/** Tesseract: the copy inside the app when there is one, else the internet's. Resolves { T, opts } (opts = where the worker, the core and the language data are). */
async function loadTess() {
  const pk = await offlinePack();
  const o = pk && pk.ocr;
  if (o && o.lib && o.worker && o.core) {
    try {
      const m = await import(/* @vite-ignore */ PACK_BASE + o.lib);
      const opts = { workerPath: PACK_BASE + o.worker, corePath: PACK_BASE + o.core };
      if (o.lang && ['ara', 'eng'].every((l) => (o.langs || []).includes(l))) { opts.langPath = PACK_BASE + o.lang; opts.gzip = true; }
      return { T: m.default && m.default.createWorker ? m.default : m, opts, local: !!opts.langPath };
    } catch { /* the copy inside the app would not load: the internet's one below */ }
  }
  if (!online()) throw err('offline');
  const m = await import(/* @vite-ignore */ TESS_URL);
  return { T: m.default && m.default.createWorker ? m.default : m, opts: {}, local: false };
}

const latinShare = (t) => { const L = (String(t).match(/[A-Za-z]/g) || []).length, A = (String(t).match(/[\u0600-\u06FF]/g) || []).length; return L + A ? L / (L + A) : 0; };
/** A reading's worth: how sure the reader was, a little more for a longer text (so a clean read of one word does not beat a good read of the page). */
const ocrScore = (r) => (r && r.text ? r.conf * Math.log(2 + r.text.length) : -1);

/**
 * Reads a photo of text. The picture is first levelled and straightened (tx/ocrprep.js), then read up to three times, keeping the best reading:
 *   1. the evenly lit grey picture, page layout detected by itself;  2. the same in pure black and white (when the first was not sure enough);
 *   3. as one block of text (when it is still unsure);  and a text that came out all Latin letters from the Arabic+English reader is read again with
 *   the English reader alone, which is better at English.
 */
async function runOcr({ blob, lang, onProgress, signal }) {
  if (!online() && !(await ocrReady())) throw err('offline');
  let lib;
  try { lib = await loadTess(); } catch (e) { if (e && e.code) throw e; throw err('engine_failed', { detail: String(e && e.message || e).slice(0, 160) }); }
  aborted(signal);
  const wantL = parseLangs(lang), langs = wantL.length === 1 && wantL[0] === 'en' ? ['eng'] : wantL.length === 1 && wantL[0] === 'ar' ? ['ara', 'eng'] : ['ara', 'eng'];       // Arabic text always carries some English or digits, so the Arabic reader is Arabic + English
  onProgress({ phase: 'prepare', pct: 0 });
  let prep;
  try { prep = await prepareImage(blob); } catch { prep = { soft: blob, hard: blob, skew: 0 }; }
  aborted(signal);
  let worker, base = 0, span = 1;
  try {
    worker = await lib.T.createWorker(langs, 1, { ...lib.opts, logger: (m) => {
      if (!m || typeof m.progress !== 'number') return;
      if (/load|init/i.test(m.status || '')) onProgress({ phase: 'model', pct: m.progress });
      else onProgress({ phase: 'transcribe', pct: Math.min(1, base + m.progress * span) });
    } });
    aborted(signal);
    try { await worker.setParameters({ preserve_interword_spaces: '1', user_defined_dpi: '300' }); } catch { /* an older reader without these settings */ }
    const pass = async (img, psm, from, size) => {
      base = from; span = size;
      try { await worker.setParameters({ tessedit_pageseg_mode: psm }); } catch { /* keep the current layout setting */ }
      const { data } = await worker.recognize(img, {}, { text: true, blocks: true });
      aborted(signal);
      return { conf: confidenceOf(data), text: textOf(data), img, psm };
    };
    let best = await pass(prep.soft, '3', 0, 0.45);
    if (best.conf < 88 || !best.text) { const r = await pass(prep.hard, '3', 0.45, 0.25); if (ocrScore(r) > ocrScore(best)) best = r; }
    if (best.conf < 72) { const r = await pass(best.img, '6', 0.7, 0.2); if (ocrScore(r) > ocrScore(best)) best = r; }
    if (langs.length > 1 && best.conf < 90 && best.text && latinShare(best.text) > 0.9 && typeof worker.reinitialize === 'function') {      // (a reading that is already sure is not repeated)
      try { await worker.reinitialize(['eng'], 1); const r = await pass(best.img, best.psm, 0.9, 0.1); if (r.conf >= best.conf - 1 && r.text) best = r; } catch { /* the Arabic+English reading stands */ }
    }
    if (!best.text) throw err('no_text');
    setOcrWarm();
    return { text: best.text, segs: segsFromText(best.text, 0), lang: /[\u0600-\u06FF]/.test(best.text) ? 'ar' : 'en', dur: 0, conf: Math.round(best.conf) };
  } catch (e) {
    if (e && e.code) throw e;
    throw err(online() ? 'engine_failed' : 'offline', { detail: String(e && e.message || e).slice(0, 160) });
  } finally { try { if (worker) await worker.terminate(); } catch { /* gone */ } }
}

/**
 * Gets an engine ready for use with no internet: downloads and keeps what it needs. { speech: 'balanced' } and / or { ocr: true }.
 * Resolves when it is on the phone. Throws like the engines do (offline, engine_failed, cancelled).
 */
export async function prepareOffline({ speech = '', ocr = false, onProgress = () => {}, signal } = {}) {
  if (globalThis.__ahosTxMock) { onProgress({ phase: 'model', pct: 1, mb: 1 }); return; }
  if (speech) { await loadWhisper(speech, onProgress); aborted(signal); }
  if (ocr) {
    if (!online() && !(await ocrReady())) throw err('offline');
    const lib = await loadTess();
    aborted(signal);
    let worker;
    try {
      worker = await lib.T.createWorker(['ara', 'eng'], 1, { ...lib.opts, logger: (m) => { if (m && typeof m.progress === 'number') onProgress({ phase: 'model', pct: m.progress }); } });
      setOcrWarm();
    } catch (e) { throw err(online() ? 'engine_failed' : 'offline', { detail: String(e && e.message || e).slice(0, 160) }); }
    finally { try { if (worker) await worker.terminate(); } catch { /* gone */ } }
  }
}

/* ------------------------------------------------------------------ the door */
/**
 * runEngine({ engine: 'cloud' | 'device' | 'ocr', blob, lang, quality, onProgress({ phase, pct, mb }), signal })
 *   -> { text, segs [{ s, e, t }], lang, dur }
 * Throws Error with .code: offline, cancelled, decode, too_long, empty, no_text, engine_failed, timeout, no_ai, quota, bad_token, server_error…
 */
export async function runEngine(opts) {
  const o = { lang: '', quality: 'balanced', onProgress: () => {}, ...opts };
  if (globalThis.__ahosTxMock) return globalThis.__ahosTxMock(o);
  if (o.engine === 'cloud') return runCloud(o);
  if (o.engine === 'ocr') return runOcr(o);
  return runDevice(o);
}

/** An engine's error as a key of the language file (tx_err_*), whatever the code. */
export const errKey = (e) => {
  const c = e && e.code;
  return ['offline', 'cancelled', 'decode', 'too_long', 'empty', 'no_text', 'engine_failed', 'timeout', 'no_ai', 'quota', 'bad_token', 'session_ended', 'blocked', 'sub_ended', 'device_changed', 'no_account'].includes(c) ? 'tx_err_' + c : 'tx_err_other';
};

/** The cloud summary (a better one than the offline one), or null when the server cannot make it right now. */
export async function cloudSummary(text, lang, length = 'medium') {
  try {
    const r = await txCall('summary', { text: String(text).slice(0, 24000), lang: lang || '', length }, 60000);
    if (r && r.summary) return { summary: String(r.summary), points: Array.isArray(r.points) ? r.points.map(String).slice(0, 10) : [], title: String(r.title || '') };
  } catch { /* the offline one stays */ }
  return null;
}
