// Sound in and out for Voice Studio: any recording, voice message or video becomes samples at a rate we choose, and samples become a file again.
// (The browser decodes, so whatever the phone can play works.)
import { wavPiece } from '../tx/audio.js';

export const MAX_SECONDS = 15 * 60;                 // longer than this is not processed in one go: a phone runs out of memory
const err = (code, extra) => Object.assign(new Error(code), { code, ...(extra || {}) });

/** { pcm: Float32Array (mono), rate, dur } of a sound or a video's sound track. Throws { code: 'decode' | 'empty' | 'too_long' }. */
export async function decodeMono(blob, rate = 24000, max = MAX_SECONDS) {
  const Ctx = typeof OfflineAudioContext !== 'undefined' ? OfflineAudioContext : (typeof webkitOfflineAudioContext !== 'undefined' ? webkitOfflineAudioContext : null);
  if (!Ctx) throw err('decode');
  let audio;
  try { audio = await new Ctx(1, rate, rate).decodeAudioData(await blob.arrayBuffer()); } catch { throw err('decode'); }
  if (!audio || !audio.length) throw err('empty');
  if (audio.duration > max) throw err('too_long', { seconds: audio.duration });
  const n = audio.numberOfChannels, out = new Float32Array(audio.length);
  for (let c = 0; c < n; c++) { const ch = audio.getChannelData(c); for (let i = 0; i < out.length; i++) out[i] += ch[i] / n; }
  return { pcm: out, rate: audio.sampleRate || rate, dur: audio.duration };
}

/** A 16-bit mono WAV file of the samples. */
export const toWav = (pcm, rate) => wavPiece(pcm, rate, 0, pcm.length / rate);

/** Peak-normalised so a quiet recording is not lost (only ever made louder up to 0.9, never past it). */
export function lift(pcm) {
  let m = 0;
  for (let i = 0; i < pcm.length; i++) { const a = Math.abs(pcm[i]); if (a > m) m = a; }
  if (m < 1e-4 || m >= 0.85) return pcm;
  const k = 0.9 / m, out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] * k;
  return out;
}

const pad = (n) => String(n).padStart(2, '0');
/** "2026-11-28 14-05": for names. */
export function stamp(d = new Date()) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`; }
