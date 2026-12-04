// The person's voices. A voice = a name, the recordings it was made from (ordinary audio items in the library, so they can be played, renamed or
// deleted like any other), what the phone measured from them (pitch and colour: enough for the offline "tone match"), and, once the online engine
// has been used, the id of the clone at the server. Kept in the settings (vsVoices) so it follows the phone's own storage and backups.
import { state, setSetting, getBlob, updateItem, removeItems } from '../store.js';
import { importFiles } from '../import.js';
import { uid, stripExt } from '../util.js';
import { decodeMono, toWav, lift } from './audio.js';
import { cleanFor } from '../clean/auto.js';
import { voiceProfile, mergeProfiles, pitchTrack, joinPieces, BAND_COUNT } from './dsp.js';

export const MIN_SECS = 3;          // less speech than this cannot describe a voice
export const GOOD_SECS = 30;        // about what a clone needs to sound like the person
export const MAX_VOICES = 8;
const RATE = 16000;
const err = (code, extra) => Object.assign(new Error(code), { code, ...(extra || {}) });

const valid = (v) => v && typeof v.id === 'string' && typeof v.name === 'string' && v.profile && v.profile.f0 > 0 && Array.isArray(v.profile.bands) && v.profile.bands.length === BAND_COUNT;
export const listVoices = () => (Array.isArray(state.settings.vsVoices) ? state.settings.vsVoices : []).filter(valid);
export const getVoice = (id) => listVoices().find((v) => v.id === id) || null;
const put = (list) => setSetting('vsVoices', list);

/** 'low' | 'ok' | 'good' by how much speech was heard. */
export const qualityOf = (secs) => (secs >= GOOD_SECS ? 'good' : secs >= 10 ? 'ok' : 'low');

/** The samples that still exist in the library. */
export const samplesOf = (v) => (v.samples || []).map((id) => state.items.get(id)).filter(Boolean);

async function describe(file) {
  const { pcm: raw, dur } = await decodeMono(file, RATE, 15 * 60);
  // a fan or a street under the recording would be learned as part of the voice: a noisy recording is cleaned first (a quiet one is left alone)
  const { pcm } = await cleanFor(raw, RATE, 'auto');
  const track = pitchTrack(pcm, RATE);
  return { profile: voiceProfile(pcm, RATE, track), dur };
}

/**
 * Makes a voice from recordings / voice messages / a video's sound: `files` are File or Blob objects.
 * Resolves the voice. Throws { code: 'no_voice' } when they hold no (or too little) speech, { code: 'decode' } when one cannot be read.
 */
export async function createVoice({ name, files, folderId = null, onProgress }) {
  if (listVoices().length >= MAX_VOICES) throw err('too_many');
  const nm = String(name || '').trim().slice(0, 40);
  if (!nm) throw err('no_name');
  const list = [];
  for (let i = 0; i < files.length; i++) {
    if (onProgress) onProgress({ phase: 'listen', pct: i / files.length });
    list.push(await describe(files[i]));
  }
  const merged = mergeProfiles(list.map((x) => x.profile));
  if (!merged || merged.secs < MIN_SECS) throw err('no_voice', { secs: merged ? merged.secs : 0 });
  if (onProgress) onProgress({ phase: 'save', pct: 0.95 });
  const ids = await keepSamples(nm, files, folderId);
  const v = { id: uid(), name: nm, at: Date.now(), samples: ids, profile: merged, remote: null };
  put([...listVoices(), v]);
  return v;
}

/** Puts the recordings in the library (named "Voice · sample"), so the person can find and play them. */
async function keepSamples(voiceName, files, folderId, first = 1) {
  const named = files.map((f, i) => {
    const own = ((f.name || '').match(/\.([a-z0-9]{2,5})$/i) || [, f.type && f.type.startsWith('video') ? 'mp4' : 'weba'])[1].toLowerCase();
    const base = `${voiceName} · ${first + i}`.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ');
    return new File([f], `${base}.${own}`, { type: f.type || '' });
  });
  const r = await importFiles(named, folderId, { quiet: true, noSubs: true });
  const ids = r.ids || [];
  for (const id of ids) updateItem(id, { vs: { sample: true } }, { silent: true });
  return ids;
}

/** More recordings for a voice that exists. The clone at the server (if there is one) is then out of date, so it is forgotten there on next use. */
export async function addSamples(id, files, { onProgress } = {}) {
  const v = getVoice(id);
  if (!v) throw err('gone');
  const list = [];
  for (let i = 0; i < files.length; i++) { if (onProgress) onProgress({ phase: 'listen', pct: i / files.length }); list.push(await describe(files[i])); }
  const have = v.profile.secs > 0 ? [v.profile] : [];
  const merged = mergeProfiles([...have, ...list.map((x) => x.profile)]);
  if (!merged || merged.secs <= v.profile.secs + 0.5) throw err('no_voice', { secs: merged ? merged.secs : 0 });
  const ids = await keepSamples(v.name, files, null, v.samples.length + 1);
  const next = { ...v, samples: [...v.samples, ...ids], profile: merged, stale: !!v.remote };
  put(listVoices().map((x) => (x.id === id ? next : x)));
  return next;
}

export function renameVoice(id, name) {
  const nm = String(name || '').trim().slice(0, 40);
  if (!nm) return;
  put(listVoices().map((v) => (v.id === id ? { ...v, name: nm } : v)));
}
export function setRemote(id, remote) {
  put(listVoices().map((v) => (v.id === id ? { ...v, remote, stale: false } : v)));
}
/** Deletes the voice (and, when asked, the recordings it was made from). The caller forgets the clone at the server first. */
export async function removeVoice(id, { samples = false } = {}) {
  const v = getVoice(id);
  if (!v) return;
  put(listVoices().filter((x) => x.id !== id));
  if (samples) { const ids = (v.samples || []).filter((s) => state.items.has(s)); if (ids.length) await removeItems(ids); }
}

/**
 * The voice's recordings as one 16 kHz WAV (what the online engine is given to clone from): up to `maxSec`, the loudest parts first,
 * recordings joined with a short fade. Resolves { blob, secs } or throws { code: 'no_samples' }.
 */
export async function samplesWav(v, maxSec = 120) {
  const pieces = [];
  let total = 0;
  for (const it of samplesOf(v)) {
    const blob = await getBlob(it.id);
    if (!blob) continue;
    try {
      const { pcm, dur } = await decodeMono(blob, RATE, 10 * 60);
      const room = maxSec - total;
      if (room <= 0) break;
      const take = pcm.subarray(0, Math.min(pcm.length, Math.floor(room * RATE)));
      pieces.push(lift((await cleanFor(take, RATE, 'auto')).pcm)); total += dur > room ? room : dur;
    } catch { /* an unreadable recording is skipped */ }
  }
  if (!pieces.length) throw err('no_samples');
  const pcm = joinPieces(pieces, RATE);
  return { blob: toWav(pcm, RATE), secs: pcm.length / RATE };
}

export const sampleName = (it) => stripExt(it.name);
