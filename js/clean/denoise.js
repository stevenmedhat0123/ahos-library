// The noise isolator's maths: takes the STEADY noise out of a recording (a fan, an air-conditioner, a street's rumble, hiss, the mains hum) and keeps the voice.
// It runs on the phone with no network and no model, so it works exactly the same with or without internet.
//   1. a high-pass (rumble below the voice) and, when the recording hums at 50/60 Hz, narrow notches on the hum and its harmonics
//   2. the noise of every frequency is learned from the recording itself (the quietest moments of each couple of seconds), so it follows a noise that slowly changes
//   3. a Wiener filter with "decision-directed" a-priori SNR (the way that does not leave the watery "musical" bubbles), smoothed over frequency, with a floor
//   4. the voice is brought back to the loudness it had
// What it can NOT do: take out another person talking, music or a sudden bang. It removes what stays about the same, which is most of what ruins a recording.
// Pure functions on Float32Array samples (mono, 16 kHz or more), tested in plain Node.
import { fft } from '../vs/dsp.js';

const TWO_PI = Math.PI * 2;
const err = (code, extra) => Object.assign(new Error(code), { code, ...(extra || {}) });
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

/** How much of the noise goes: the most it is turned down (dB), how much more than the learned noise is taken off, and how slowly the filter changes its mind (higher = less watery "bubbles", a little duller voice). */
export const LEVELS = {
  light: { floorDb: -12, over: 1.0, alpha: 0.94 },
  normal: { floorDb: -22, over: 1.5, alpha: 0.96 },
  strong: { floorDb: -32, over: 2.2, alpha: 0.975 },
};
export const LEVEL_IDS = Object.keys(LEVELS);
/** Longer than this is not cleaned in one go (the samples are held twice in memory). */
export const MAX_SECONDS = 30 * 60;
/** The learned noise is a minimum, which sits below the average: this brings it back (measured with white noise in the tests). */
export const BIAS = 3.0;

const tick = () => new Promise((r) => setTimeout(r, 0));

/* ------------------------------------------------------------------ small filters (in place) */
function biquad(type, fc, rate, q) {
  const w = TWO_PI * fc / rate, c = Math.cos(w), a = Math.sin(w) / (2 * q);
  const a0 = 1 + a;
  if (type === 'hp') return { b0: (1 + c) / 2 / a0, b1: -(1 + c) / a0, b2: (1 + c) / 2 / a0, a1: -2 * c / a0, a2: (1 - a) / a0 };
  return { b0: 1 / a0, b1: -2 * c / a0, b2: 1 / a0, a1: -2 * c / a0, a2: (1 - a) / a0 };     // notch
}
/** Forward and then backward, so the filter changes how loud each frequency is and nothing else (no shift in time between the low and the high parts of a voice). */
function runBiquad(x, f) {
  const { b0, b1, b2, a1, a2 } = f, n = x.length;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < n; i++) { const v = x[i], y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = v; y2 = y1; y1 = y; x[i] = y; }
  x1 = x2 = y1 = y2 = 0;
  for (let i = n - 1; i >= 0; i--) { const v = x[i], y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = v; y2 = y1; y1 = y; x[i] = y; }
}

/* ------------------------------------------------------------------ is there a hum? */
/** 50 or 60 (Hz) when the recording carries the mains hum (narrow peaks at its harmonics), else 0. */
export function findHum(x, rate) {
  const N = 1 << Math.round(Math.log2(rate / 4)), bin = rate / N;
  if (x.length < N * 2) return 0;
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(TWO_PI * i / N);
  const P = new Float64Array(N / 2 + 1), re = new Float64Array(N), im = new Float64Array(N);
  const frames = Math.min(40, Math.floor(x.length / N));
  for (let f = 0; f < frames; f++) {
    const s = Math.floor((x.length - N) * (frames === 1 ? 0 : f / (frames - 1)));
    for (let i = 0; i < N; i++) { re[i] = x[s + i] * win[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k <= N / 2; k++) P[k] += re[k] * re[k] + im[k] * im[k];
  }
  const at = (hz) => Math.round(hz / bin);
  const median = (arr) => { const a = arr.slice().sort((p, q) => p - q); return a[a.length >> 1]; };
  let best = 0, bestScore = 0;
  for (const f0 of [50, 60]) {
    let hits = 0, score = 0;
    for (let h = 1; h <= 5; h++) {
      const f = f0 * h;
      if (f > rate / 2 - 40) break;
      const c = at(f);
      const peak = Math.max(P[c - 1] || 0, P[c] || 0, P[c + 1] || 0);
      const around = [];
      for (let k = at(f - 22); k <= at(f - 8); k++) if (k > 0) around.push(P[k]);
      for (let k = at(f + 8); k <= at(f + 22); k++) if (k <= N / 2) around.push(P[k]);
      if (!around.length) continue;
      const db = 10 * Math.log10((peak + 1e-20) / (median(around) + 1e-20));
      if (db >= 9) { hits++; score += db; }
    }
    if (hits >= 2 && score > bestScore) { best = f0; bestScore = score; }
  }
  return best;
}

/* ------------------------------------------------------------------ how noisy is it? */
/** { floorDb, loudDb, snr, hum, noisy } of a recording: the loudest and the quietest moments, and whether the quiet ones are really quiet. Cheap. */
export function measureNoise(x, rate) {
  const win = Math.max(64, Math.round(rate * 0.025)), n = Math.floor(x.length / win);
  if (n < 8) return { floorDb: -100, loudDb: -100, snr: 99, hum: 0, noisy: false };
  const db = new Float32Array(n);
  for (let f = 0; f < n; f++) { let s = 0; const o = f * win; for (let i = 0; i < win; i++) s += x[o + i] * x[o + i]; db[f] = 10 * Math.log10(s / win + 1e-10); }
  const sorted = Array.from(db).sort((a, b) => a - b);
  const floorDb = sorted[Math.floor(n * 0.1)], loudDb = sorted[Math.floor(n * 0.95)];
  const snr = loudDb - floorDb, hum = findHum(x, rate);
  // noisy: the quiet moments are not quiet (louder than -56 dBFS) and the voice does not stand far above them, or there is a hum
  return { floorDb: Math.round(floorDb * 10) / 10, loudDb: Math.round(loudDb * 10) / 10, snr: Math.round(snr * 10) / 10, hum, noisy: (floorDb > -56 && snr < 24) || (hum > 0 && floorDb > -62) };
}

/* ------------------------------------------------------------------ the filter */
/**
 * denoise(pcm, rate, { level, onProgress(0..1), signal, keepLevel }) -> { pcm, hum, snrBefore, snrAfter, floorBefore, floorAfter, gainDb }
 * `pcm` is changed in place by the first step (the filters), so keep a copy when the original is needed; a NEW array comes back.
 * Throws { code: 'cancelled' } when the signal aborts, { code: 'too_long' } past MAX_SECONDS.
 */
export async function denoise(pcm, rate, { level = 'normal', onProgress = () => {}, signal, keepLevel = true, bias = BIAS } = {}) {
  if (!(rate >= 8000)) throw err('bad_rate');
  if (pcm.length / rate > MAX_SECONDS) throw err('too_long', { seconds: pcm.length / rate });
  const L = LEVELS[level] || LEVELS.normal;
  const stop = () => { if (signal && signal.aborted) throw err('cancelled'); };

  // 1) rumble and hum
  const before = measureNoise(pcm, rate);
  const hum = before.hum;
  runBiquad(pcm, biquad('hp', 60, rate, Math.SQRT1_2));
  if (hum) for (let h = 1; h <= 6; h++) { const f = hum * h; if (f < rate / 2 - 60) runBiquad(pcm, biquad('notch', f, rate, 30)); }

  const len = pcm.length, N = rate >= 32000 ? 1024 : 512, H = N >> 2, K = N / 2 + 1;
  if (len < N * 6) return { pcm: pcm.slice(), hum, snrBefore: before.snr, snrAfter: before.snr, floorBefore: before.floorDb, floorAfter: before.floorDb, gainDb: 0 };
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(TWO_PI * i / N);
  const offset = -(N - H), F = Math.ceil(len / H) + 3;
  const re = new Float64Array(N), im = new Float64Array(N);
  const load = (f) => { const s = offset + f * H; for (let i = 0; i < N; i++) { const j = s + i; re[i] = j >= 0 && j < len ? pcm[j] * win[i] : 0; im[i] = 0; } };
  let lastYield = Date.now();
  const breathe = async (frac) => { onProgress(frac); if (Date.now() - lastYield > 30) { await tick(); stop(); lastYield = Date.now(); } };

  // 2) learn the noise: the quietest of each quarter second, per frequency; the noise at a moment is the quietest of the couple of seconds around it
  const V = Math.max(4, Math.round(0.25 * rate / H));
  const P = new Float32Array(K), mins = [];
  let cur = new Float32Array(K).fill(Infinity), inSub = 0;
  for (let f = 0; f < F; f++) {
    load(f); fft(re, im);
    for (let k = 0; k < K; k++) { const p = re[k] * re[k] + im[k] * im[k]; P[k] = f === 0 ? p : 0.88 * P[k] + 0.12 * p; }
    if (f >= 3 && f < F - 3) for (let k = 0; k < K; k++) if (P[k] < cur[k]) cur[k] = P[k];     // the first and last frames are partly empty: they would read too quiet
    if (++inSub === V) { mins.push(cur); cur = new Float32Array(K).fill(Infinity); inSub = 0; }
    if (f % 64 === 0) await breathe(0.3 * f / F);
  }
  if (inSub) mins.push(cur);
  const S = mins.length, U = 4, NS = [];
  for (let s = 0; s < S; s++) {
    const m = new Float32Array(K).fill(Infinity);
    for (let j = Math.max(0, s - U); j <= Math.min(S - 1, s + U); j++) { const a = mins[j]; for (let k = 0; k < K; k++) if (a[k] < m[k]) m[k] = a[k]; }
    // spread over 5 neighbouring frequencies (one bin's minimum is a noisy guess), and make up for a minimum sitting below the average
    const sm = new Float32Array(K);
    for (let k = 0; k < K; k++) { let a = 0, c = 0; for (let d = -2; d <= 2; d++) { const v = m[clamp(k + d, 0, K - 1)]; if (isFinite(v)) { a += v; c++; } } sm[k] = c ? a / c * bias : 1e-9; }
    NS.push(sm);
  }

  // 3) the filter
  const out = new Float32Array(len), prev = new Float32Array(K), g = new Float32Array(K), gs = new Float32Array(K), nk = new Float32Array(K);
  const gmin = Math.pow(10, L.floorDb / 20), over = L.over, alpha = L.alpha;
  for (let f = 0; f < F; f++) {
    load(f); fft(re, im);
    // the noise at this moment: between the learned noise of the two quarter seconds it sits between
    const pos = (f + 0.5) / V - 0.5, s0 = Math.floor(pos), w1 = pos - s0, A = NS[clamp(s0, 0, S - 1)], B = NS[clamp(s0 + 1, 0, S - 1)];
    for (let k = 0; k < K; k++) nk[k] = ((1 - w1) * A[k] + w1 * B[k]) * over + 1e-12;
    for (let k = 0; k < K; k++) {
      const gam = (re[k] * re[k] + im[k] * im[k]) / nk[k];
      const xi = alpha * prev[k] + (1 - alpha) * Math.max(gam - 1, 0);
      const gk = xi / (1 + xi);
      g[k] = gk; prev[k] = gk * gk * gam;
    }
    for (let k = 0; k < K; k++) gs[k] = Math.max(gmin, (g[Math.max(0, k - 1)] + 2 * g[k] + g[Math.min(K - 1, k + 1)]) / 4);
    for (let k = 0; k < K; k++) { re[k] *= gs[k]; im[k] *= gs[k]; }
    for (let k = 1; k < N / 2; k++) { re[N - k] *= gs[k]; im[N - k] *= gs[k]; }
    fft(re, im, true);
    const s = offset + f * H;
    for (let i = 0; i < N; i++) { const j = s + i; if (j >= 0 && j < len) out[j] += re[i] * win[i] / 1.5; }
    if (f % 48 === 0) await breathe(0.3 + 0.68 * f / F);
  }

  // 4) the voice at the loudness it had (only up, at most 3.5 dB, never past what fits, and only when there is a voice standing above the noise)
  let gainDb = 0;
  if (keepLevel && before.snr >= 8) {
    const blk = Math.max(256, Math.round(rate * 0.05)), nb = Math.floor(len / blk), loud = [];
    for (let b = 0; b < nb; b++) { let s = 0; for (let i = b * blk; i < (b + 1) * blk; i++) s += pcm[i] * pcm[i]; loud.push([s, b]); }
    loud.sort((p, q) => q[0] - p[0]);
    let ei = 0, eo = 0;
    for (const [, b] of loud.slice(0, Math.max(1, Math.floor(nb * 0.3)))) for (let i = b * blk; i < (b + 1) * blk; i++) { ei += pcm[i] * pcm[i]; eo += out[i] * out[i]; }
    let pk = 0;
    for (let i = 0; i < len; i++) { const v = Math.abs(out[i]); if (v > pk) pk = v; }
    let gain = eo > 1e-12 ? clamp(Math.sqrt(ei / eo), 1, 1.5) : 1;
    if (pk * gain > 0.97) gain = Math.max(1, 0.97 / pk);
    if (gain > 1.001) { for (let i = 0; i < len; i++) out[i] *= gain; gainDb = 20 * Math.log10(gain); }
  }
  onProgress(1);
  const after = measureNoise(out, rate);
  return { pcm: out, hum, snrBefore: before.snr, snrAfter: after.snr, floorBefore: before.floorDb, floorAfter: after.floorDb, gainDb: Math.round(gainDb * 10) / 10 };
}
