// Voice Studio's own sound maths: no network, no model. Used for two jobs that must work with no internet:
//   1. describing a voice (its pitch and the colour of its sound) from a few seconds of speech
//   2. moving another voice's pitch and colour towards it ("tone match": the same words, the same rhythm, a voice that sits closer to yours).
// This is NOT cloning: it cannot make a voice that is not there. It is what a phone can do on its own; the online engine does the real thing.
// Everything works on Float32Array samples, mono, at any rate from 16 kHz up. Pure functions, so it is tested in plain Node.

const TWO_PI = Math.PI * 2;
export const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const nextPow2 = (n) => { let p = 1; while (p < n) p <<= 1; return p; };

export function rms(x, from = 0, to = x.length) {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
}
export const peak = (x) => { let m = 0; for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > m) m = a; } return m; };
export const semitones = (ratio) => 12 * Math.log2(ratio);

/* ------------------------------------------------------------------ FFT */
const plans = new Map();
function plan(n) {
  let p = plans.get(n);
  if (p) return p;
  const rev = new Uint32Array(n), cos = new Float64Array(n >> 1), sin = new Float64Array(n >> 1), bits = Math.round(Math.log2(n));
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b); rev[i] = r; }
  for (let i = 0; i < n >> 1; i++) { cos[i] = Math.cos(TWO_PI * i / n); sin[i] = Math.sin(TWO_PI * i / n); }
  p = { rev, cos, sin };
  plans.set(n, p);
  return p;
}
/** In-place radix-2 FFT of (re, im); n must be a power of two. */
export function fft(re, im, inverse = false) {
  const n = re.length, { rev, cos, sin } = plan(n);
  for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1, step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const c = cos[k], s = inverse ? sin[k] : -sin[k], a = i + j, b = a + half;
        const tr = re[b] * c - im[b] * s, ti = re[b] * s + im[b] * c;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

/* ------------------------------------------------------------------ resampling */
/** Reads the signal `ratio` times as fast (cubic interpolation): the pitch and the formants go up by `ratio`, the length goes down by it. */
export function speedBy(x, ratio) {
  const n = Math.max(1, Math.floor(x.length / ratio)), y = new Float32Array(n), last = x.length - 1;
  for (let i = 0; i < n; i++) {
    const p = i * ratio, k = Math.floor(p), f = p - k;
    const a = x[Math.max(0, k - 1)], b = x[Math.min(last, k)], c = x[Math.min(last, k + 1)], d = x[Math.min(last, k + 2)];
    y[i] = b + 0.5 * f * (c - a + f * (2 * a - 5 * b + 4 * c - d + f * (3 * (b - c) + d - a)));
  }
  return y;
}
/** To another sample rate (a plain average first when going down, so it does not alias). */
export function resample(x, from, to) {
  if (from === to) return x;
  let src = x;
  if (to < from) {
    const k = Math.floor(from / to);
    if (k >= 2) { const m = Math.floor(x.length / k); src = new Float32Array(m); for (let i = 0; i < m; i++) { let s = 0; for (let j = 0; j < k; j++) s += x[i * k + j]; src[i] = s / k; } from = from / k; }
  }
  return from === to ? src : speedBy(src, from / to);
}

/* ------------------------------------------------------------------ pitch */
/**
 * The pitch of the voice every 10 ms: { hop, win, f0: Float32Array } (0 = no voice there).
 * Normalised autocorrelation on a copy at about 8 kHz; the first strong peak wins (so it does not drop an octave); odd frames are weeded out.
 */
export function pitchTrack(pcm, rate, { fmin = 70, fmax = 420, hop = 0.01 } = {}) {
  const d = Math.max(1, Math.floor(rate / 8000)), r = rate / d, n = Math.floor(pcm.length / d), x = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < d; k++) s += pcm[i * d + k]; x[i] = s / d; }
  const hopS = Math.max(1, Math.round(hop * r)), win = Math.round(0.04 * r), minLag = Math.max(2, Math.floor(r / fmax)), maxLag = Math.ceil(r / fmin);
  const frames = Math.max(0, Math.floor((n - win - maxLag) / hopS) + 1);
  const f0 = new Float32Array(frames), nac = new Float32Array(maxLag + 2), en = new Float32Array(frames);
  let maxE = 0;
  for (let f = 0; f < frames; f++) { let e = 0; const s = f * hopS; for (let i = 0; i < win; i++) e += x[s + i] * x[s + i]; en[f] = e / win; if (en[f] > maxE) maxE = en[f]; }
  for (let f = 0; f < frames; f++) {
    if (en[f] < maxE * 1e-3) continue;                        // too quiet to tell
    const s = f * hopS;
    let e0 = 0;
    for (let i = 0; i < win; i++) e0 += x[s + i] * x[s + i];
    let best = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let c = 0, e1 = 0;
      for (let i = 0; i < win; i++) { const b = x[s + i + lag]; c += x[s + i] * b; e1 += b * b; }
      const v = c / Math.sqrt(e0 * e1 + 1e-12);
      nac[lag] = v;
      if (v > best) best = v;
    }
    if (best < 0.55) continue;                                // not a voice (breath, a hiss, noise)
    const lim = best * 0.88;
    let pick = 0;
    for (let lag = minLag + 1; lag < maxLag; lag++) if (nac[lag] >= lim && nac[lag] >= nac[lag - 1] && nac[lag] >= nac[lag + 1]) { pick = lag; break; }
    if (!pick) continue;
    const a = nac[pick - 1], b = nac[pick], c = nac[pick + 1], den = a - 2 * b + c;
    const lag = pick + (den ? clamp(0.5 * (a - c) / den, -0.5, 0.5) : 0);
    f0[f] = r / lag;
  }
  // weed out: a lone voiced frame, and a frame far from its neighbours (an octave slip)
  const out = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    if (!f0[f]) continue;
    const nb = [];
    for (let k = -3; k <= 3; k++) if (k && f + k >= 0 && f + k < frames && f0[f + k]) nb.push(f0[f + k]);
    if (nb.length < 2) continue;
    nb.sort((p, q) => p - q);
    const med = nb[nb.length >> 1];
    if (Math.abs(Math.log2(f0[f] / med)) > 0.25) continue;
    out[f] = f0[f];
  }
  return { hop: hopS * d / rate, win: win * d / rate, f0: out };
}
/** The pitch (Hz, 0 = none) at a time in seconds. */
export function f0At(track, sec) {
  const i = Math.round((sec - track.win / 2) / track.hop);
  return i < 0 || i >= track.f0.length ? 0 : track.f0[i];
}

/* ------------------------------------------------------------------ the colour of a voice */
const EDGES = Array.from({ length: 17 }, (_, i) => 100 * Math.pow(70, i / 16));     // 100 Hz .. 7 kHz, 16 bands, evenly spaced on a log scale
export const BAND_COUNT = 16;
const CENTERS = EDGES.slice(0, 16).map((e, i) => Math.sqrt(e * EDGES[i + 1]));

/** The long-term average spectrum of the voiced parts, as 16 numbers in dB with their own average taken away (so only the SHAPE is kept). */
export function ltas(pcm, rate, track) {
  const N = nextPow2(Math.round(rate * 0.032)), hopN = Math.round(N / 2);
  const re = new Float64Array(N), im = new Float64Array(N), win = new Float64Array(N), acc = new Float64Array(BAND_COUNT);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(TWO_PI * i / N);
  const binHz = rate / N, lo = EDGES.map((e) => Math.max(1, Math.round(e / binHz))), cnt = [];
  let used = 0;
  for (let s = 0; s + N <= pcm.length; s += hopN) {
    if (!f0At(track, (s + N / 2) / rate)) continue;
    for (let i = 0; i < N; i++) { re[i] = pcm[s + i] * win[i]; im[i] = 0; }
    fft(re, im);
    for (let b = 0; b < BAND_COUNT; b++) {
      let p = 0, c = 0;
      for (let k = lo[b]; k < Math.max(lo[b] + 1, lo[b + 1]) && k < N / 2; k++) { p += re[k] * re[k] + im[k] * im[k]; c++; }
      acc[b] += p / Math.max(1, c);
    }
    used++;
  }
  const bands = new Float32Array(BAND_COUNT);
  if (!used) return { bands, used: 0 };
  let mean = 0;
  for (let b = 0; b < BAND_COUNT; b++) { bands[b] = 10 * Math.log10(acc[b] / used + 1e-12); mean += bands[b]; }
  mean /= BAND_COUNT;
  for (let b = 0; b < BAND_COUNT; b++) bands[b] -= mean;
  return { bands, used };
}

/** What describes a voice: { f0 (median pitch, Hz), lo, hi (the usual range), bands (the colour), secs (how much speech it was heard from) }. */
export function voiceProfile(pcm, rate, track = pitchTrack(pcm, rate)) {
  const v = [];
  for (let i = 0; i < track.f0.length; i++) if (track.f0[i]) v.push(track.f0[i]);
  v.sort((a, b) => a - b);
  const q = (p) => (v.length ? v[Math.min(v.length - 1, Math.floor(v.length * p))] : 0);
  const { bands } = ltas(pcm, rate, track);
  return { f0: Math.round(q(0.5) * 10) / 10, lo: Math.round(q(0.1)), hi: Math.round(q(0.9)), bands: Array.from(bands, (b) => Math.round(b * 10) / 10), secs: Math.round(v.length * track.hop * 10) / 10 };
}

/** Joins the profiles of several recordings into one (weighted by how much speech each had). */
export function mergeProfiles(list) {
  const ok = list.filter((p) => p && p.f0 > 0 && p.secs > 0);
  if (!ok.length) return null;
  const tot = ok.reduce((a, p) => a + p.secs, 0);
  const avg = (get) => ok.reduce((a, p) => a + get(p) * p.secs, 0) / tot;
  return {
    f0: Math.round(avg((p) => p.f0) * 10) / 10, lo: Math.round(avg((p) => p.lo)), hi: Math.round(avg((p) => p.hi)),
    bands: Array.from({ length: BAND_COUNT }, (_, b) => Math.round(avg((p) => p.bands[b] || 0) * 10) / 10), secs: Math.round(tot * 10) / 10,
  };
}

/* ------------------------------------------------------------------ moving the pitch and the formants */
/**
 * TD-PSOLA: cuts the voice into one-period pieces around its pulses and lays them down again closer together (higher) or further apart (lower).
 * The pieces themselves are untouched, so the formants (what makes a voice THIS voice) stay where they were. `timeRatio` stretches the length.
 * f0Fn(seconds) -> Hz (0 = unvoiced there).
 */
export function psola(x, rate, f0Fn, rho, timeRatio = 1, outLen = Math.round(x.length * timeRatio)) {
  const N = x.length, out = new Float32Array(outLen);
  if (!N) return out;
  let pos = 0, mx = 0, mn = 0;
  for (let i = 0; i < N; i++) { if (x[i] > mx) mx = x[i]; if (x[i] < mn) mn = x[i]; }
  const pol = mx >= -mn ? 1 : -1;
  const marks = [];
  while (pos < N) {
    const f = f0Fn(pos / rate), voiced = f > 0, T = voiced ? rate / f : 0.008 * rate;
    let m = pos;
    if (voiced) {
      const w = Math.floor(T * 0.3);
      let bv = -Infinity;
      for (let k = Math.max(0, pos - w); k <= Math.min(N - 1, pos + w); k++) { const v = pol * x[k]; if (v > bv) { bv = v; m = k; } }
    }
    if (marks.length && m <= marks[marks.length - 1].p) m = marks[marks.length - 1].p + 1;
    marks.push({ p: m, T, v: voiced });
    pos = m + Math.max(1, Math.round(T));
  }
  let ts = 0, idx = 0;
  while (ts < outLen) {
    const ta = ts / timeRatio;
    while (idx + 1 < marks.length && Math.abs(marks[idx + 1].p - ta) <= Math.abs(marks[idx].p - ta)) idx++;
    const mk = marks[idx];
    const prevT = idx > 0 ? mk.p - marks[idx - 1].p : mk.T, nextT = idx + 1 < marks.length ? marks[idx + 1].p - mk.p : mk.T;
    const half = Math.max(2, Math.round(Math.max(prevT, nextT))), g = mk.v ? 1 / rho : 1, oc = Math.round(ts);
    for (let k = -half; k <= half; k++) {
      const si = mk.p + k, oi = oc + k;
      if (si < 0 || si >= N || oi < 0 || oi >= outLen) continue;
      out[oi] += x[si] * 0.5 * (1 + Math.cos(Math.PI * k / half)) * g;
    }
    ts += Math.max(1, mk.v ? mk.T / rho : mk.T);
  }
  return out;
}

/** Pitch × `pitch` and formants × `formant` (both 1 = unchanged); the length stays the same. */
export function shiftVoice(pcm, rate, track, { pitch = 1, formant = 1 } = {}) {
  if (Math.abs(pitch - 1) < 0.01 && Math.abs(formant - 1) < 0.01) return Float32Array.from(pcm);
  const phi = Math.abs(formant - 1) < 0.01 ? 1 : formant;
  const work = phi === 1 ? pcm : speedBy(pcm, phi);                          // formants and pitch both × phi, shorter by phi
  const f0y = (sec) => f0At(track, sec * phi) * phi;                           // the pitch track of that faster copy
  return psola(work, rate, f0y, pitch / phi, phi, pcm.length);
}

/* ------------------------------------------------------------------ tone (the colour) */
/** Nudges the spectrum so its shape follows `target` (16 dB numbers, as ltas gives them). At most `maxDb` either way. */
export function matchTone(pcm, rate, target, { strength = 0.8, maxDb = 6, track = pitchTrack(pcm, rate) } = {}) {
  if (!target || target.length !== BAND_COUNT) return pcm;
  const cur = ltas(pcm, rate, track);
  if (!cur.used) return pcm;
  const gain = Array.from(cur.bands, (c, b) => clamp((target[b] - c) * strength, -maxDb, maxDb));
  const N = nextPow2(Math.round(rate * 0.032)), hopN = N >> 2, binHz = rate / N;
  const g = new Float64Array(N / 2 + 1);
  for (let k = 0; k <= N / 2; k++) {
    const f = Math.max(1, k * binHz);
    let db;
    if (f <= CENTERS[0]) db = gain[0];
    else if (f >= CENTERS[BAND_COUNT - 1]) db = gain[BAND_COUNT - 1];
    else { let b = 0; while (b < BAND_COUNT - 2 && f > CENTERS[b + 1]) b++; const u = (Math.log(f) - Math.log(CENTERS[b])) / (Math.log(CENTERS[b + 1]) - Math.log(CENTERS[b])); db = gain[b] * (1 - u) + gain[b + 1] * u; }
    g[k] = Math.pow(10, db / 20);
  }
  const win = new Float64Array(N), re = new Float64Array(N), im = new Float64Array(N), out = new Float32Array(pcm.length), norm = new Float32Array(pcm.length);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(TWO_PI * i / N);
  for (let s = -N + hopN; s < pcm.length; s += hopN) {
    for (let i = 0; i < N; i++) { const j = s + i; re[i] = j >= 0 && j < pcm.length ? pcm[j] * win[i] : 0; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k <= N / 2; k++) { re[k] *= g[k]; im[k] *= g[k]; if (k && k < N / 2) { re[N - k] *= g[k]; im[N - k] *= g[k]; } }
    fft(re, im, true);
    for (let i = 0; i < N; i++) { const j = s + i; if (j >= 0 && j < pcm.length) { out[j] += re[i] * win[i]; norm[j] += win[i] * win[i]; } }
  }
  for (let i = 0; i < out.length; i++) out[i] = norm[i] > 1e-6 ? out[i] / norm[i] : pcm[i];
  return out;
}

/* ------------------------------------------------------------------ level, joining, fades */
/** The loudness of the speech itself (only the louder half of the 20 ms pieces, so silence between words does not count). */
export function speechLevel(pcm, rate) {
  const n = Math.max(1, Math.round(rate * 0.02)), v = [];
  for (let s = 0; s + n <= pcm.length; s += n) v.push(rms(pcm, s, s + n));
  v.sort((a, b) => a - b);
  const top = v.slice(Math.floor(v.length / 2));
  return top.length ? top.reduce((a, b) => a + b, 0) / top.length : 0;
}
/** Same loudness as `like`, never clipping (a soft knee above 0.9). */
export function levelLike(pcm, rate, like) {
  const a = speechLevel(pcm, rate), b = speechLevel(like, rate);
  return scaled(pcm, a > 1e-6 && b > 1e-6 ? clamp(b / a, 0.1, 10) : 1);
}
/** Loudness to a fixed level (for a voice made from text, which has nothing to match). */
export function levelTo(pcm, rate, target = 0.1) {
  const a = speechLevel(pcm, rate);
  return scaled(pcm, a > 1e-6 ? clamp(target / a, 0.1, 10) : 1);
}
function scaled(pcm, k) {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) { let v = pcm[i] * k; const m = Math.abs(v); if (m > 0.9) v = Math.sign(v) * (0.9 + 0.1 * Math.tanh((m - 0.9) / 0.1)); out[i] = v; }
  return out;
}
/** Pieces joined end to end with a short cross-fade (so there is no click where they meet). */
export function joinPieces(list, rate, fadeSec = 0.03) {
  const f = Math.round(fadeSec * rate), total = list.reduce((a, p, i) => a + p.length - (i ? Math.min(f, p.length, list[i - 1].length) : 0), 0), out = new Float32Array(total);
  let at = 0;
  list.forEach((p, i) => {
    const o = i ? Math.min(f, p.length, list[i - 1].length) : 0;
    if (i) at -= o;
    for (let k = 0; k < p.length; k++) {
      const w = o && k < o ? k / o : 1;
      out[at + k] = (o && k < o ? out[at + k] * (1 - w) : 0) + p[k] * w;
    }
    at += p.length;
  });
  return out;
}
/** Exactly `len` samples: cut, or padded with silence (the sound of a video must be as long as the video). */
export function fitLength(pcm, len, rate = 16000) {
  if (pcm.length === len) return pcm;
  const out = new Float32Array(len);
  out.set(pcm.subarray(0, Math.min(len, pcm.length)));
  const fade = Math.min(Math.round(0.02 * rate), Math.max(0, len - 1));
  if (pcm.length > len) for (let i = 0; i < fade; i++) out[len - 1 - i] *= i / fade;
  return out;
}

/* ------------------------------------------------------------------ the whole move */
/** How far the two voices are apart, for the screen: { f0Src, f0Dst, semis, far } (far = more than 7 semitones: it will sound processed). */
export function describeMove(srcProfile, dstProfile) {
  if (!srcProfile || !dstProfile || !srcProfile.f0 || !dstProfile.f0) return null;
  const ratio = dstProfile.f0 / srcProfile.f0;
  return { f0Src: srcProfile.f0, f0Dst: dstProfile.f0, semis: Math.round(semitones(ratio) * 10) / 10, far: Math.abs(semitones(ratio)) > 7 };
}

/**
 * Voice -> a voice that sits closer to `profile`: the same words and rhythm, pitch and colour moved towards the profile.
 * `strength` 0..1 is how far to go. Returns { pcm, moved (false when no voice was found in it), semis, formant }.
 */
export function convertTone(pcm, rate, profile, { strength = 1, onProgress } = {}) {
  const track = pitchTrack(pcm, rate);
  if (onProgress) onProgress(0.25);
  const src = voiceProfile(pcm, rate, track);
  if (!src.f0 || !profile || !profile.f0) return { pcm, moved: false, semis: 0, formant: 1 };
  const k = clamp(strength, 0, 1);
  const rho = Math.pow(clamp(profile.f0 / src.f0, 0.6, 1.7), k), phi = clamp(Math.pow(rho, 0.3), 0.85, 1.2);
  let y = shiftVoice(pcm, rate, track, { pitch: rho, formant: phi });
  if (onProgress) onProgress(0.7);
  y = matchTone(y, rate, profile.bands, { strength: 0.8 * k });
  y = levelLike(y, rate, pcm);
  if (onProgress) onProgress(1);
  return { pcm: y, moved: true, semis: Math.round(semitones(rho) * 10) / 10, formant: Math.round(phi * 100) / 100 };
}
