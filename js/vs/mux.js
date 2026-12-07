// Puts a new sound on a video. The phone plays the video (its picture only) while the new voice plays beside it, and records both as one new file.
// That takes as long as the video does (it is real-time), but it needs nothing installed and works with no internet.
import { fitLength } from './dsp.js';

const TYPES = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
const err = (code, extra) => Object.assign(new Error(code), { code, ...(extra || {}) });
const AC = () => (typeof window !== 'undefined' ? window.AudioContext || window.webkitAudioContext : null);

/** Can this phone do it? (recording what a video element shows, and mixing in a sound) */
export function canMux() {
  try {
    return typeof MediaRecorder !== 'undefined' && !!AC() && typeof HTMLVideoElement !== 'undefined'
      && ('captureStream' in HTMLVideoElement.prototype || 'mozCaptureStream' in HTMLVideoElement.prototype) && TYPES.some((m) => MediaRecorder.isTypeSupported(m));
  } catch { return false; }
}

/** A video recorded by a phone often says its length is "Infinity" until it is played to the end once; this finds the real length. */
async function lengthOf(v) {
  if (isFinite(v.duration) && v.duration > 0) return v.duration;
  await new Promise((res) => { const f = () => { v.removeEventListener('timeupdate', f); res(); }; v.addEventListener('timeupdate', f); v.currentTime = 1e7; setTimeout(res, 4000); });
  const d = v.duration;
  v.currentTime = 0;
  return isFinite(d) && d > 0 ? d : 0;
}

/**
 * muxVideo(videoBlob, pcm, rate, { onProgress(0..1), signal }) -> { blob, ext: 'webm', dur }
 * The sound is cut or padded with silence to the video's length. Throws { code: 'mux' } when the phone cannot, { code: 'cancelled' } on abort.
 */
export async function muxVideo(blob, pcm, rate, { onProgress = () => {}, signal } = {}) {
  if (!canMux()) throw err('mux');
  const url = URL.createObjectURL(blob);
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
  v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none;';
  document.body.append(v);
  let ac = null, rec = null, timer = 0, guard = 0;
  const cleanup = () => {
    clearInterval(timer); clearTimeout(guard);
    try { if (rec && rec.state !== 'inactive') { rec.onstop = null; rec.ondataavailable = null; rec.stop(); } } catch { /* already stopped */ }
    try { v.pause(); } catch { /* gone */ }
    try { ac && ac.close(); } catch { /* gone */ }
    v.remove(); URL.revokeObjectURL(url);
  };
  try {
    await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = () => rej(err('mux')); setTimeout(() => rej(err('mux')), 20000); });
    const dur = await lengthOf(v);
    if (!dur) throw err('mux');
    const sound = fitLength(pcm, Math.round(dur * rate), rate);
    ac = new (AC())();
    const dest = ac.createMediaStreamDestination();
    const buf = ac.createBuffer(1, sound.length, rate);
    buf.copyToChannel(sound, 0);
    const src = ac.createBufferSource();
    src.buffer = buf; src.connect(dest);
    const vs = (v.captureStream || v.mozCaptureStream).call(v);
    const video = vs.getVideoTracks();
    if (!video.length) throw err('mux');
    const stream = new MediaStream([...video, ...dest.stream.getAudioTracks()]);
    const chunks = [];
    rec = new MediaRecorder(stream, { mimeType: TYPES.find((m) => MediaRecorder.isTypeSupported(m)), videoBitsPerSecond: 3000000, audioBitsPerSecond: 128000 });
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    const finished = new Promise((res, rej) => { rec.onstop = () => res(); rec.onerror = () => rej(err('mux')); });
    const aborted = new Promise((_, rej) => { if (signal) signal.addEventListener('abort', () => rej(err('cancelled')), { once: true }); });
    v.currentTime = 0;
    if (ac.state === 'suspended') { try { await ac.resume(); } catch { /* the sound then stays silent; the video still comes out */ } }
    rec.start(500);
    await v.play();
    src.start();
    timer = setInterval(() => onProgress(Math.min(1, v.currentTime / dur)), 250);
    const ended = new Promise((res) => { v.onended = res; guard = setTimeout(res, (dur + 6) * 1000); });
    await Promise.race([ended, aborted]);
    onProgress(1);
    await new Promise((r) => setTimeout(r, 200));            // the last bit of sound is still in the pipe
    rec.stop();
    await Promise.race([finished, aborted]);
    const out = new Blob(chunks, { type: 'video/webm' });
    if (out.size < 1000) throw err('mux');
    return { blob: out, ext: 'webm', dur };
  } finally { cleanup(); }
}
