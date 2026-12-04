// Getting sound ready for the speech engines: level it, find where somebody is actually speaking, and cut it into pieces that end in a pause.
// Why: Whisper reads one 30-second window at a time. Cutting at fixed times splits words and makes it guess; windows that overlap are read twice (slow);
// silence makes it invent sentences ("thanks for watching"); a very quiet recording makes it mishear. So the sound is levelled, the silence is left out
// and each piece is one stretch of speech that ends in a pause. Pure functions on Float32Array samples – no browser needed, tested in Node.
const DB = (x) => 20 * Math.log10(Math.max(x, 1e-9));

/** The same samples with the DC offset and rumble below ~70 Hz taken out and the speech brought to a steady level (about -22 dBFS, at most +24 dB of gain,
 *  never clipping). Quiet recordings are what Whisper mishears most. Returns a new array; the input is not touched. */
export function levelAudio(pcm, rate = 16000) {
  const n = pcm.length, out = new Float32Array(n);
  if (!n) return out;
  const a = Math.exp((-2 * Math.PI * 70) / rate);                 // one-pole high-pass at 70 Hz
  let px = 0, py = 0;
  for (let i = 0; i < n; i++) { const x = pcm[i]; const y = a * (py + x - px); px = x; py = y; out[i] = y; }
  // loudness of the speech part only: frames that are clearly above the quiet floor
  const hop = Math.round(rate * 0.02), fr = [];
  for (let i = 0; i + hop <= n; i += hop) { let e = 0; for (let j = i; j < i + hop; j++) e += out[j] * out[j]; fr.push(Math.sqrt(e / hop)); }
  if (!fr.length) return out;
  const sorted = [...fr].sort((x, y) => x - y);
  const floor = sorted[Math.floor(sorted.length * 0.1)] || 1e-6;
  const act = fr.filter((v) => v > Math.max(floor * 3, 1e-4));
  if (!act.length) return out;
  const rms = Math.sqrt(act.reduce((s, v) => s + v * v, 0) / act.length);
  let gain = Math.min(0.08 / Math.max(rms, 1e-6), 15.85);           // target RMS 0.08 (-22 dBFS), at most +24 dB
  if (gain < 1) gain = Math.max(gain, 0.5);                          // loud already: only a little down, never squash
  let peak = 0;
  for (let i = 0; i < n; i++) { const v = Math.abs(out[i]); if (v > peak) peak = v; }
  if (peak * gain > 0.97) gain = 0.97 / peak;                        // never clip
  if (Math.abs(gain - 1) > 0.02) for (let i = 0; i < n; i++) out[i] *= gain;
  return out;
}

/** Where somebody is speaking: [{ s, e }] in seconds. An energy detector that learns the room's own noise floor (so a fan or a street is not "speech"),
 *  keeps a short hang-over so word endings are not cut, drops blips shorter than 0.2 s and joins pauses shorter than 0.4 s. */
export function speechRegions(pcm, rate = 16000) {
  const hop = Math.round(rate * 0.01), win = Math.round(rate * 0.025), n = pcm.length;
  const nf = Math.max(0, Math.floor((n - win) / hop) + 1);
  if (nf < 5) return n ? [{ s: 0, e: n / rate }] : [];
  const en = new Float32Array(nf);
  for (let f = 0; f < nf; f++) { let e = 0; const o = f * hop; for (let j = 0; j < win; j++) e += pcm[o + j] * pcm[o + j]; en[f] = DB(Math.sqrt(e / win)); }
  const sm = new Float32Array(nf);                                    // median of 5 frames: a click is not speech
  for (let f = 0; f < nf; f++) { const w = []; for (let k = -2; k <= 2; k++) w.push(en[Math.min(nf - 1, Math.max(0, f + k))]); w.sort((x, y) => x - y); sm[f] = w[2]; }
  const sorted = [...sm].sort((x, y) => x - y);
  const floor = sorted[Math.floor(nf * 0.1)], top = sorted[Math.floor(nf * 0.95)];
  if (top - floor < 8) return [{ s: 0, e: n / rate }];                // no contrast at all (a steady tone or very even speech): everything counts
  const thr = Math.max(floor + 0.28 * (top - floor), floor + 7, -58);
  const on = new Uint8Array(nf);
  for (let f = 0; f < nf; f++) on[f] = sm[f] > thr ? 1 : 0;
  const hang = 25, out = [];                                          // 0.25 s hang-over
  let s = -1, last = -1;
  for (let f = 0; f < nf; f++) {
    if (on[f]) { if (s < 0) s = f; last = f; }
    else if (s >= 0 && f - last > hang) { out.push([s, last]); s = -1; }
  }
  if (s >= 0) out.push([s, last]);
  const reg = [];
  for (const [a, b] of out) {
    const rs = Math.max(0, a * hop / rate - 0.08), re = Math.min(n / rate, (b * hop + win) / rate + 0.12);
    if (reg.length && rs - reg[reg.length - 1].e < 0.4) reg[reg.length - 1].e = re; else reg.push({ s: rs, e: re });
  }
  return reg.filter((r) => r.e - r.s >= 0.2);
}

/** The quietest moment (in seconds) between `from` and `to`, looking at 100 ms windows – where to cut a stretch of speech that is longer than a piece. */
export function quietestPoint(pcm, rate, from, to) {
  const win = Math.floor(0.1 * rate);
  let best = (from + to) / 2, bestE = Infinity;
  for (let t = from; t + 0.1 <= to; t += 0.05) {
    const s = Math.floor(t * rate);
    let e = 0;
    for (let i = s; i < s + win && i < pcm.length; i += 4) e += pcm[i] * pcm[i];
    if (e < bestE) { bestE = e; best = t + 0.05; }
  }
  return best;
}

/** Pieces for the engine: [{ s, e }] each at most `max` seconds, each a run of speech with a little air round it, in order. Silence between pieces is left out.
 *  A single speech run longer than `max` is cut at its quietest moment in the last 8 seconds. `maxGap`: runs are put in one piece only when the pause between
 *  them is at most this long (the phone's Whisper always reads a whole 30 s window, so fewer fuller pieces are faster there; what is sent to the server is
 *  paid for by the second, so there long pauses are not sent). */
export function planChunks(pcm, rate, dur, { max = 28, pad = 0.25, minLen = 0.35, maxGap = Infinity } = {}) {
  let reg = speechRegions(pcm, rate);
  if (!reg.length) return [];
  const flat = [];
  for (const r of reg) {                                              // cut over-long runs first
    let s = r.s;
    while (r.e - s > max) { const c = quietestPoint(pcm, rate, s + max - 8, s + max); flat.push({ s, e: c }); s = c; }
    flat.push({ s, e: r.e });
  }
  const out = [];
  let cur = null;
  for (const r of flat) {
    if (cur && r.e - cur.s <= max - 2 * pad && r.s - cur.e <= maxGap) cur.e = r.e;   // the next run still fits in this piece (and the pause is not longer than maxGap): keep the pause between them
    else { if (cur) out.push(cur); cur = { s: r.s, e: r.e }; }
  }
  if (cur) out.push(cur);
  return out.map((c) => ({ s: Math.max(0, c.s - pad), e: Math.min(dur, c.e + pad) })).filter((c) => c.e - c.s >= minLen);
}

export const spokenSeconds = (chunks) => chunks.reduce((a, c) => a + (c.e - c.s), 0);

/* ------------------------------------------------------------------ what the engines say when nobody is speaking */
// Whisper, shown silence or music, makes up the lines it saw most in its training data (video outros, subtitle credits). They are dropped.
const PHANTOM = [
  /^(thanks|thank you)( so much| very much)?( for (watching|listening|your attention))?[.!\s]*$/i,
  /^please (like and )?subscribe\b.*$/i, /^subtitles? by\b.*$/i, /^(subtitle|caption)s? (by|made by)\b.*$/i, /amara\.org/i, /^www\.\S+$/i,
  /^(you|\.+|…|♪+|\[music\]|\(music\)|\[موسيقى\]|\(موسيقى\))[.!\s]*$/i,           // a lone "you", dots, music tags (real short answers like "ok" or "bye" stay)
  /اشترك(وا)? في (القناة|الق?ناة)|لا تنسوا (الاشتراك|الإشتراك)|شكرا? ?(جزيلا?)? لمشاهدتكم|شكرًا لكم على المشاهدة|شكرا على المشاهدة|ترجمة (نانسي|ناني|نانسى) ?قنقر|ترجمة\s+\S+\s+قنقر|تمت الترجمة|ترجمة:/,
  /^(merci d'avoir regardé|untertitel (im auftrag|von)|¡?gracias por ver|abone olun|спасибо за просмотр|продолжение следует)\b.*$/i,
];
const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();

/** Takes out phantom lines and loops ("thank you thank you thank you…", the same sentence over and over) from engine output [{ s, e, t }].
 *  `prompts` = texts that were given to the engine as a hint: a line that is only that hint is dropped too. */
export function tidySpeech(segs, prompts = []) {
  const pn = prompts.map(norm).filter(Boolean);
  const out = [];
  let prev = '', run = 0;
  for (const g of segs || []) {
    let t = String(g && g.t != null ? g.t : '').replace(/\s+/g, ' ').trim();
    if (!t) continue;
    t = t.replace(/(^|\s)(\S.{0,38}?)(?:[\s,،.؟?!-]+\2){3,}(?=\s|$|[.!?،,])/gu, '$1$2');       // "ok ok ok ok ok" -> "ok"; a phrase said 4+ times in a row -> once
    if (PHANTOM.some((re) => re.test(t))) continue;
    const k = norm(t);
    if (!k) continue;
    if (pn.some((p) => k === p || (p.length > 12 && k.includes(p)))) continue;
    if (k === prev) { run++; if (run >= 2) continue; } else { prev = k; run = 0; }              // the same line a third time in a row is a loop
    out.push({ ...g, t });
  }
  return out;
}
