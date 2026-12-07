// Who is using the app and whether they may. Everything here is inert unless the build has a server address.
// The session is a token signed by the server; the app checks the signature offline, so a valid
// subscription keeps working without internet until it ends.
import { api, derive, verifyToken, gateEnabled, isNetworkError, ApiError, serverUrl } from './server.js';
import { track, elapsed } from './subspan.js';

const K = { auth: 'ahos.auth', dev: 'ahos.dev', pub: 'ahos.pub', seen: 'ahos.seen', lock: 'ahos.lock' };
const ls = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};
const getJSON = (k) => { try { return JSON.parse(ls.get(k) || 'null'); } catch { return null; } };

export { gateEnabled, ApiError, isNetworkError };

/** A random id for this phone, used so an account is only active on one phone at a time. */
export function deviceId() {
  let d = ls.get(K.dev);
  if (!d || d.length < 16) {
    d = [...crypto.getRandomValues(new Uint8Array(12))].map((x) => x.toString(16).padStart(2, '0')).join('');
    ls.set(K.dev, d);
  }
  return d;
}

/** The current time, but never earlier than the latest time this phone has seen (turning the clock back gains nothing). */
let lastWrite = 0;
export function timeNow() {
  const n = Date.now();
  const m = Number(ls.get(K.seen)) || 0;
  if (n > m) {
    if (n - lastWrite > 15000) { ls.set(K.seen, String(n)); lastWrite = n; }
    return n;
  }
  return m;
}

const DAY = 86400000;
const FOREVER_MS = Date.UTC(2900, 0, 1);
/** A subscription with no end date (the server stores it as the year 3000). */
export const isForever = (end) => Number(end) >= FOREVER_MS;
/** Whole days left until `end`, rounded up (0 once it is over). */
export function daysLeft(end) { return Math.max(0, Math.ceil((Number(end) - timeNow()) / DAY)); }

let sess = null; // { role, token }
let pay = null; // what the verified token says
let lockWhy = ''; // blocked | device_changed | session_ended | no_account
const listeners = new Set();
let lastKey = '';

export function access() {
  if (!gateEnabled()) return { ok: true, state: 'off' };
  if (lockWhy) return { ok: false, state: lockWhy, name: pay?.n || '' };
  if (!sess || !pay) return { ok: false, state: 'out' };
  const now = timeNow();
  if (pay.exp <= now) return { ok: false, state: 'out' };
  if (pay.r === 'owner') return { ok: true, state: 'owner', name: pay.n };
  if (pay.end > now) return { ok: true, state: 'user', name: pay.n, end: pay.end };
  return { ok: false, state: pay.end ? 'expired' : 'nocode', name: pay.n, end: pay.end };
}
export const isOwner = () => !!sess && pay?.r === 'owner' && !lockWhy;
export const sessionInfo = () => (sess && pay ? { role: pay.r, name: pay.n, end: pay.end || 0, elapsed: pay.r === 'owner' ? 0 : elapsed(pay.n, pay.end || 0, timeNow()) } : null);

function emitChange(force = false) {
  const a = access();
  const key = `${a.ok}|${a.state}`;
  if (!force && key === lastKey) return;
  lastKey = key;
  listeners.forEach((fn) => { try { fn(a); } catch (e) { console.warn(e); } });
}
export function onAccess(fn) { listeners.add(fn); return () => listeners.delete(fn); }

function setLock(why) { lockWhy = why; ls.set(K.lock, why); emitChange(); }
function clearSession() { sess = null; pay = null; ls.del(K.auth); }

/** Reads the saved session and checks its signature. Call once at start-up. */
export async function loadSession() {
  lockWhy = ls.get(K.lock) || '';
  sess = null; pay = null;
  const a = getJSON(K.auth);
  if (a && a.token) {
    const p = await verifyToken(a.token, getJSON(K.pub));
    if (p && (!p.d || p.d === deviceId() || p.r === 'owner')) { sess = { role: p.r, token: a.token }; pay = p; if (p.r !== 'owner') track(p.n, p.end || 0, timeNow()); } else ls.del(K.auth);
  }
  lastKey = '';
  const acc = access();
  lastKey = `${acc.ok}|${acc.state}`;
  return acc;
}

async function fetchPub() {
  const info = await api('/api/info');
  ls.set(K.pub, JSON.stringify(info.pub));
  return info;
}
export const serverInfo = () => api('/api/info');

async function adopt(r) {
  const p = await verifyToken(r.token, getJSON(K.pub));
  if (!p) throw new ApiError('bad_token');
  sess = { role: p.r, token: r.token }; pay = p;
  ls.set(K.auth, JSON.stringify({ token: r.token }));
  if (r.now) { ls.set(K.seen, String(r.now)); lastWrite = Date.now(); } // the server's clock is the truth when we can reach it
  if (p.r !== 'owner') track(p.n, p.end || 0, timeNow());
  lockWhy = ''; ls.del(K.lock);
  emitChange();
  return p;
}

/* ---------------- sign-in flows ---------------- */
export async function ownerClaim({ name, pw, bpw, setup }) {
  const a = await derive(pw, name), b = await derive(bpw, name, 'backup');
  await fetchPub();
  await adopt(await api('/api/owner/claim', { name, pw: a, bpw: b, setup }));
}
export async function ownerLogin({ name, pw }) {
  const a = await derive(pw, name);
  await fetchPub();
  await adopt(await api('/api/owner/login', { name, pw: a }));
}
export async function ownerRecover({ name, bpw, pw }) {
  const b = await derive(bpw, name, 'backup'), a = await derive(pw, name);
  await fetchPub();
  await adopt(await api('/api/owner/recover', { name, bpw: b, pw: a }));
}
export async function userRegister({ name, pw }) {
  const a = await derive(pw, name);
  await fetchPub();
  await adopt(await api('/api/user/register', { name, pw: a, dev: deviceId(), dname: deviceName() }));
}
export async function userLogin({ name, pw }) {
  const a = await derive(pw, name);
  await fetchPub();
  await adopt(await api('/api/user/login', { name, pw: a, dev: deviceId(), dname: deviceName() }));
}
/** Uses a subscription code. Returns the new end time. */
export async function redeem(code) {
  if (!sess) throw new ApiError('bad_token');
  const r = await api('/api/user/redeem', { code: String(code || '').trim(), dev: deviceId() }, { token: sess.token });
  await adopt(r);
  return r.end;
}
export async function changePassword(cur, next) {
  if (!sess || !pay) throw new ApiError('bad_token');
  const c = await derive(cur, pay.n), n = await derive(next, pay.n);
  const r = pay.r === 'owner'
    ? await api('/api/owner/password', { cur: c, next: n }, { token: sess.token })
    : await api('/api/user/password', { cur: c, next: n, dev: deviceId() }, { token: sess.token });
  await adopt(r);
}
export async function changeBackup(cur, next) {
  if (!sess || !pay || pay.r !== 'owner') throw new ApiError('bad_token');
  await api('/api/owner/backup', { cur: await derive(cur, pay.n, 'backup'), next: await derive(next, pay.n, 'backup') }, { token: sess.token });
}
export function logout() {
  clearSession();
  lockWhy = ''; ls.del(K.lock);
  emitChange();
}

/** What this phone is called in the account's device list ("Realme RMX3085", else "Android phone"). */
export function deviceName() {
  try {
    const ua = navigator.userAgent || '';
    const m = /Android [\d.]+; ([^;)]+?)(?: Build|\))/.exec(ua);
    if (m && m[1] && !/^(K|Linux|U)$/.test(m[1].trim())) return m[1].trim().slice(0, 40);
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua)) return 'iPad';
    if (/Android/.test(ua)) return 'Android phone';
    if (/Windows/.test(ua)) return 'Windows';
    if (/Mac/.test(ua)) return 'Mac';
  } catch { /* no navigator */ }
  return 'Phone';
}

/** A call a signed-in member makes (the owner's notifications, the published release). Never throws for being offline: returns null. */
export async function userApi(path, body = {}) {
  if (!gateEnabled() || !sess || pay?.r !== 'user' || lockWhy) return null;
  try { return await api('/api/user/' + path, { ...body, dev: deviceId() }, { token: sess.token }); } catch (e) {
    if (isNetworkError(e)) return null;
    if (e.code === 'blocked' || e.code === 'device_changed' || e.code === 'no_account') setLock(e.code);
    else if (e.code === 'bad_token' || e.code === 'session_ended') setLock('session_ended');
    return null;
  }
}

/** A call to the messages part of the server for a signed-in member (the owner uses admin('msg/…')). Throws, so the screen can say why. */
export async function msgCall(path, body = {}, timeout = 20000) {
  if (!gateEnabled()) throw new ApiError('no_server');
  if (!sess || lockWhy) throw new ApiError('bad_token');
  try { return await api('/api/msg/' + path, { ...body, dev: deviceId() }, { token: sess.token, timeout }); } catch (e) {
    if (e && (e.code === 'device_changed' || e.code === 'no_account')) setLock(e.code);
    else if (e && (e.code === 'bad_token' || e.code === 'session_ended')) setLock('session_ended');
    throw e;
  }
}

/** A call to the transcription part of the server, for the owner and for members alike. Unlike userApi it throws, so the screen can say why. */
export async function txCall(path, body = {}, timeout = 120000) {
  if (!gateEnabled()) throw new ApiError('no_server');
  if (!sess || lockWhy) throw new ApiError('bad_token');
  try { return await api('/api/tx/' + path, { ...body, dev: deviceId() }, { token: sess.token, timeout }); } catch (e) {
    if (e && (e.code === 'blocked' || e.code === 'device_changed' || e.code === 'no_account')) setLock(e.code);
    else if (e && (e.code === 'bad_token' || e.code === 'session_ended')) setLock('session_ended');
    throw e;
  }
}

/**
 * A call to the Voice Studio part of the server. Sends JSON ({ json }) or a sound ({ body: Blob }, with `query` such as "?voice=…") and gets back
 * { data } (JSON) or { blob, left: { chars, secs } } (a sound). Throws ApiError with the server's code, so the screen can say why.
 */
export async function vsRequest(path, { json, body, query = '', timeout = 120000 } = {}) {
  if (!gateEnabled()) throw new ApiError('no_server');
  if (!sess || lockWhy) throw new ApiError('bad_token');
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), timeout);
  let r;
  try {
    r = await fetch(serverUrl() + '/api/vs/' + path + query, {
      method: 'POST', cache: 'no-store', signal: ctl.signal,
      headers: { authorization: 'Bearer ' + sess.token, 'x-dev': deviceId(), 'content-type': json ? 'application/json' : (body && body.type) || 'application/octet-stream' },
      body: json ? JSON.stringify({ ...json, dev: deviceId() }) : body,
    });
  } catch (e) { throw new ApiError(e && e.name === 'AbortError' ? 'timeout' : 'offline'); } finally { clearTimeout(to); }
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('json')) {
    let d = null;
    try { d = await r.json(); } catch { /* not JSON */ }
    if (!r.ok || !d || d.ok === false) {
      const e = new ApiError((d && d.error) || 'server_error', r.status, { retry: d && d.retry, detail: d && d.detail, left: d && d.left, max: d && d.max });
      if (e.code === 'blocked' || e.code === 'device_changed' || e.code === 'no_account') setLock(e.code);
      else if (e.code === 'bad_token' || e.code === 'session_ended') setLock('session_ended');
      throw e;
    }
    return { data: d };
  }
  if (!r.ok) throw new ApiError('server_error', r.status);
  return { blob: await r.blob(), left: { chars: Number(r.headers.get('x-left-chars')), secs: Number(r.headers.get('x-left-secs')) } };
}

/** Owner-only calls (codes, members). */
export async function admin(path, body = {}) {
  if (!sess || pay?.r !== 'owner') throw new ApiError('bad_token');
  try { return await api('/api/admin/' + path, body, { token: sess.token }); } catch (e) {
    if (e && e.code === 'bad_token') setLock('session_ended');
    throw e;
  }
}

/* ---------------- background upkeep ---------------- */
let lastTry = 0;
/** Asks the server how things stand (new end date, blocked, moved to another phone). Silent when offline. */
export async function refresh() {
  if (!gateEnabled() || !sess) return { skipped: true };
  lastTry = Date.now();
  try {
    if (sess.role === 'owner') await api('/api/owner/check', {}, { token: sess.token });
    else await adopt(await api('/api/user/status', { dev: deviceId() }, { token: sess.token }));
    return { ok: true };
  } catch (e) {
    if (isNetworkError(e)) return { offline: true };
    if (e.code === 'blocked' || e.code === 'device_changed' || e.code === 'no_account') { setLock(e.code); return { locked: e.code }; }
    if (e.code === 'bad_token' || e.code === 'session_ended') { setLock('session_ended'); return { locked: 'session_ended' }; }
    return { error: e.code };
  }
}

let timer = 0, slow = 0, visHook = null;
export function startWatch() {
  stopWatch();
  timer = setInterval(() => emitChange(), 20000);
  slow = setInterval(() => { if (!document.hidden) refresh(); }, 3 * 3600 * 1000);
  visHook = () => { if (!document.hidden) { emitChange(); if (Date.now() - lastTry > 30 * 60 * 1000) refresh(); } };
  document.addEventListener('visibilitychange', visHook);
}
export function stopWatch() {
  clearInterval(timer); clearInterval(slow);
  if (visHook) document.removeEventListener('visibilitychange', visHook);
  visHook = null;
}
