// Turns what went wrong with an access-server call into a sentence that says what to do. (Before, every failure said "could not reach the server",
// even when the server was reached and was simply an older version without the route.)
import { t } from './i18n.js';
import { api, WORKER_NEEDED } from './server.js';

export function errText(e, fallbackKey = 'srv_err') {
  const c = e && e.code;
  if (c === 'offline' || c === 'timeout') return t('srv_unreach');
  if (c === 'not_found') return t('srv_old');
  if (c === 'bad_token' || c === 'session_ended' || c === 'no_account') return t('srv_session');
  if (c === 'blocked') return t('srv_blocked');
  if (c === 'db_missing') return t('srv_nodb');
  if (c === 'too_big') return t('srv_big');
  if (c === 'server_error') return t('srv_fail', { d: (e.detail || '').toString() || String(e.status || '') });
  return t(fallbackKey, { c: c || '?' });
}

let checked = null;
/** Asks the access server which version it is (once per start): 'ok', 'old' (it is a version without the newest routes) or 'unknown' (not reachable). */
export function workerState() {
  if (!checked) {
    checked = api('/api/info', undefined, { timeout: 8000 }).then((i) => ((i.wv || 0) >= WORKER_NEEDED ? 'ok' : 'old')).catch(() => { checked = null; return 'unknown'; });
  }
  return checked;
}

/** A warning line that fills itself in when the server turns out to be older than this app. Put it at the top of an owner's page or sheet. */
export function oldServerNote(h) {
  const n = h('p', { class: 'note warn-note', role: 'status', hidden: true }, t('srv_old'));
  workerState().then((s) => { if (s === 'old') n.hidden = false; });
  return n;
}
