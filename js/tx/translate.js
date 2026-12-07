// Translating a transcription (or any text) into another language: online (a large language model on the server, which understands the whole meaning) or on the
// phone with no internet (a translation model that is downloaded once). The translation is made segment by segment, so the times stay and the text can still be
// followed while it is read aloud.
import { txCall } from '../auth.js';
import { loadPipeline, cachedModels } from './engines.js';

export const TR_NAME = { ar: 'العربية', en: 'English', fr: 'Français', de: 'Deutsch', es: 'Español', tr: 'Türkçe', it: 'Italiano', ru: 'Русский', pt: 'Português', nl: 'Nederlands', pl: 'Polski', uk: 'Українська', hi: 'हिन्दी', ur: 'اردو', fa: 'فارسی', zh: '中文', ja: '日本語', ko: '한국어', id: 'Indonesia' };
export const TR_LANGS = ['ar', 'en', 'fr', 'de', 'es', 'tr', 'it', 'ru', 'pt', 'nl', 'pl', 'uk', 'hi', 'ur', 'fa', 'zh', 'ja', 'ko', 'id'];
// NLLB-200 language codes (the on-phone "Best" model knows all of these and 180 more)
const NLLB = { ar: 'arb_Arab', en: 'eng_Latn', fr: 'fra_Latn', de: 'deu_Latn', es: 'spa_Latn', tr: 'tur_Latn', it: 'ita_Latn', ru: 'rus_Cyrl', pt: 'por_Latn', nl: 'nld_Latn', pl: 'pol_Latn', uk: 'ukr_Cyrl', hi: 'hin_Deva', ur: 'urd_Arab', fa: 'pes_Arab', zh: 'zho_Hans', ja: 'jpn_Jpan', ko: 'kor_Hang', id: 'ind_Latn' };
export const NLLB_MODEL = { id: 'Xenova/nllb-200-distilled-600M', mb: 630 };
// single-pair models: small and quick, only for the pairs that exist
export const OPUS_PAIRS = ['ar>en', 'en>ar', 'de>en', 'en>de', 'fr>en', 'en>fr', 'es>en', 'en>es', 'ru>en', 'en>ru', 'zh>en', 'en>zh', 'en>hi'];
export const opusModel = (from, to) => (OPUS_PAIRS.includes(from + '>' + to) ? { id: `Xenova/opus-mt-${from}-${to}`, mb: 85 } : null);

const STOP = {
  en: 'the of and to in is that it for with as was on are this be by have not you from or but they we an at your can will'.split(' '),
  fr: 'le la les des est et que un une du dans pour pas qui sur au avec ce il elle nous vous sont plus par mais'.split(' '),
  es: 'el la los las de que y en un una es por con para no se su al lo como más pero sus le ya o este'.split(' '),
  de: 'der die das und ist nicht ein eine zu den mit von auf für im dem sich auch es als an wir ich sie'.split(' '),
  it: 'il lo la gli di che è e un una per con non sono del della le in si da come ma più anche questo'.split(' '),
  pt: 'o a os as de que e um uma para com não do da em é por mais se como mas foi são ao'.split(' '),
  nl: 'de het een en van is dat niet te op voor met zijn aan er maar om ook als bij ik je we'.split(' '),
  tr: 've bir bu için ile de da çok daha gibi ama ben sen biz var olarak ne mi'.split(' '),
  id: 'yang dan di dengan untuk dari ini itu tidak akan pada adalah ke juga saya kami mereka'.split(' '),
  pl: 'nie się na to jest że w z do jak ale po co tak już czy dla tym'.split(' '),
};
/** The language of a text, from its letters (script) and, for Latin text, its most common small words. English when unsure. */
export function guessLang(text) {
  const s = String(text || '');
  const n = (re) => (s.match(re) || []).length;
  if (n(/[ऀ-ॿ]/g) > 2) return 'hi';
  if (n(/[가-힯]/g) > 2) return 'ko';
  if (n(/[぀-ヿ]/g) > 1) return 'ja';
  if (n(/[一-鿿]/g) > 2) return 'zh';
  if (n(/[Ѐ-ӿ]/g) > 2) return /[іїєґ]/i.test(s) ? 'uk' : 'ru';
  const ar = n(/[؀-ۿ]/g), lat = n(/[A-Za-zÀ-ÿ]/g);
  if (ar && ar >= lat * 0.8) return /[پچژگ]/.test(s) ? 'fa' : /[ٹڈڑںے]/.test(s) ? 'ur' : 'ar';
  const words = s.toLowerCase().match(/[a-zà-ÿ']+/g) || [];
  let best = 'en', top = 0;
  for (const [l, list] of Object.entries(STOP)) { const set = new Set(list); const sc = words.reduce((a, w) => a + (set.has(w) ? 1 : 0), 0); if (sc > top) { top = sc; best = l; } }
  return best;
}
const err = (code, extra) => Object.assign(new Error(code), { code, ...(extra || {}) });
const aborted = (sig) => { if (sig && sig.aborted) throw err('cancelled'); };
const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;

/** The ways to translate on the phone for this pair: { id: 'fast' | 'best', model, mb, have } – 'fast' only where a single-pair model exists. */
export async function deviceChoices(from, to) {
  const list = [];
  const pair = opusModel(from, to);
  if (pair) list.push({ id: 'fast', model: pair });
  list.push({ id: 'best', model: NLLB_MODEL });
  const have = await cachedModels(list.map((c) => c.model.id));
  return list.map((c) => ({ ...c, have: have.has(c.model.id) }));
}

/** Splits long text at sentence ends so each piece is short enough for the model. */
export function pieces(text, max = 380) {
  const t = String(text || '').trim();
  if (t.length <= max) return t ? [t] : [];
  const out = [];
  let cur = '';
  for (const s of t.split(/(?<=[.!?؟。！？…\n])\s+/u)) {
    if ((cur + ' ' + s).trim().length > max && cur) { out.push(cur.trim()); cur = s; } else cur = (cur + ' ' + s).trim();
    while (cur.length > max * 1.5) { out.push(cur.slice(0, max)); cur = cur.slice(max); }       // a sentence that never ends
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const textOfOut = (o) => String((o && (o.translation_text || o.translated_text || o.text)) || '').trim();

async function viaDevice(texts, { from, to, quality, onProgress, signal }) {
  const choice = (await deviceChoices(from, to)).find((c) => c.id === quality) || (await deviceChoices(from, to)).slice(-1)[0];
  onProgress({ phase: 'engine', pct: 0 });
  const tr = await loadPipeline('translation', choice.model.id, { dtype: 'q8', onProgress });
  aborted(signal);
  const opts = choice.id === 'best' ? { src_lang: NLLB[from] || 'eng_Latn', tgt_lang: NLLB[to] || 'eng_Latn', max_new_tokens: 420 } : { max_new_tokens: 420 };
  const flat = [];                                              // [textIndex, piece]
  texts.forEach((t, i) => pieces(t).forEach((p) => flat.push([i, p])));
  const outs = texts.map(() => []);
  const B = 4;
  for (let i = 0; i < flat.length; i += B) {
    aborted(signal);
    const batch = flat.slice(i, i + B);
    let res;
    try { res = await tr(batch.map((b) => b[1]), opts); } catch (e) { throw err('engine_failed', { detail: String((e && e.message) || e).slice(0, 160) }); }
    const arr = Array.isArray(res) ? res : [res];
    batch.forEach((b, k) => outs[b[0]].push(textOfOut(arr[k])));
    onProgress({ phase: 'transcribe', pct: Math.min(1, (i + batch.length) / flat.length) });
    await new Promise((r) => setTimeout(r, 0));                 // let the screen breathe
  }
  return { texts: outs.map((o) => o.join(' ').replace(/\s+/g, ' ').trim()), model: choice.model.id };
}

async function viaCloud(texts, { from, to, onProgress, signal }) {
  const groups = [];
  let cur = [], size = 0;
  texts.forEach((t, i) => { if (cur.length && (size + t.length > 2800 || cur.length >= 30)) { groups.push(cur); cur = []; size = 0; } cur.push(i); size += t.length; });
  if (cur.length) groups.push(cur);
  const outs = new Array(texts.length).fill('');
  let done = 0, next = 0, failed = null, model = '';
  const worker = async () => {
    while (!failed) {
      const gi = next++;
      if (gi >= groups.length) return;
      aborted(signal);
      try {
        const g = groups[gi];
        let r = null;
        for (let attempt = 0; ; attempt++) {
          try { r = await txCall('translate', { texts: g.map((i) => texts[i]), from, to, hq: 1 }, 120000); break; } catch (e) {
            if ((e && (e.code === 'timeout' || e.code === 'server_error')) && attempt < 1) continue;
            throw e;
          }
        }
        g.forEach((i, k) => { outs[i] = String((r.texts || [])[k] || '').trim(); });
        model = r.model || model;
        done += g.length; onProgress({ phase: 'transcribe', pct: Math.min(1, done / texts.length) });
      } catch (e) { failed = err((e && e.code) || 'server_error', { retry: e && e.retry, detail: e && e.detail }); return; }
    }
  };
  onProgress({ phase: 'engine', pct: 0 });
  await Promise.all([worker(), worker()]);
  if (failed) throw failed;
  return { texts: outs, model };
}

/**
 * translateSegs(segs, { from, to, engine: 'cloud' | 'device', quality: 'fast' | 'best', onProgress, signal })
 *   -> { segs: [{ s, e, t }], text, from, to, engine, model }
 * `from` may be '' (found from the text). Throws: same_lang, empty, offline, engine_failed, cancelled, and the server's own (no_ai, quota…).
 */
export async function translateSegs(segs, { from = '', to, engine = 'device', quality = 'best', onProgress = () => {}, signal } = {}) {
  const src = (segs || []).filter((g) => g && String(g.t || '').trim());
  if (!src.length) throw err('empty');
  const all = src.map((g) => g.t).join(' ');
  const fromL = from || guessLang(all);
  if (!to || fromL === to) throw err('same_lang');
  if (engine === 'device' && !online() && !(await deviceChoices(fromL, to)).some((c) => c.have)) throw err('offline');
  const texts = src.map((g) => String(g.t));
  const r = engine === 'cloud' ? await viaCloud(texts, { from: fromL, to, onProgress, signal }) : await viaDevice(texts, { from: fromL, to, quality, onProgress, signal });
  const out = src.map((g, i) => ({ s: g.s, e: g.e, t: r.texts[i] || '' })).filter((g) => g.t);
  if (!out.length) throw err('empty');
  return { segs: out, text: out.map((g) => g.t).join(' ').replace(/\s+/g, ' ').trim(), from: fromL, to, engine, model: r.model || '' };
}

/** A transcription with this translation stored in it: tx.tr[to] = { segs, text, from, engine, model, at }. */
export function withTranslation(tx, res) {
  return { ...tx, tr: { ...(tx.tr || {}), [res.to]: { segs: res.segs, text: res.text, from: res.from, engine: res.engine, model: res.model, at: Date.now() } } };
}

/** Downloads a translation model so it works with no internet. */
export async function prepareTranslator(from, to, quality, onProgress = () => {}) {
  const choice = (await deviceChoices(from, to)).find((c) => c.id === quality) || (await deviceChoices(from, to)).slice(-1)[0];
  await loadPipeline('translation', choice.model.id, { dtype: 'q8', onProgress });
}
