// "Clean it if it needs it": the one door the other sections use (Transcribe before it listens, Voice Studio before it learns or converts a voice).
// The choice a person makes is one of CHOICES; "auto" measures the recording first and leaves a quiet one alone.
import { denoise, measureNoise, MAX_SECONDS, LEVEL_IDS } from './denoise.js';

export const CHOICES = ['auto', 'off', ...LEVEL_IDS];
export const isChoice = (c) => CHOICES.includes(c);
export const asChoice = (c) => (isChoice(c) ? c : 'auto');

/**
 * cleanFor(pcm, rate, choice, { onProgress(0..1), signal }) -> { pcm, level, report, skipped? }
 * `level` is '' when the samples were not touched (off, a quiet recording on auto, or too long); otherwise the level that was applied.
 * The samples are filtered in place first (see denoise), so pass your own copy; use the returned `pcm`.
 */
export async function cleanFor(pcm, rate, choice = 'auto', { onProgress, signal } = {}) {
  if (choice === 'off' || !pcm || !pcm.length) return { pcm, level: '', report: null };
  if (pcm.length / rate > MAX_SECONDS) return { pcm, level: '', report: null, skipped: 'too_long' };
  let level = choice;
  if (choice === 'auto') {
    const m = measureNoise(pcm, rate);
    if (!m.noisy) return { pcm, level: '', report: m };
    level = 'normal';
  }
  const report = await denoise(pcm, rate, { level, onProgress, signal });
  return { pcm: report.pcm, level, report };
}
