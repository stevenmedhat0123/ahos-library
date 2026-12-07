// A chat between a member and the owner, in a tall sheet. Four kinds of thread (nice things, wishes, the owner's chat, asking to subscribe), each its own thread.
// What each message shows next to its time (like a messenger's ticks, drawn as stars):
//   a clock  = not sent yet (no internet: it is kept and sent by itself)     ★   = it reached the server
//   ★★ white = it reached the other person's phone                          ★★ black = they opened it
// The member can switch off showing the "opened" mark (Comments → "Let them see when I read"); then nothing about reading is sent either way.
import { h } from '../util.js';
import { ic } from '../icons.js';
import { t, lang } from '../i18n.js';
import { state } from '../store.js';
import { openSheet, toast } from '../ui.js';
import { loadCss } from '../lazycss.js';
import { msgCall, admin } from '../auth.js';

const QKEY = 'ahos.msgq';
const readQ = () => { try { return JSON.parse(localStorage.getItem(QKEY) || '{}'); } catch { return {}; } };
const writeQ = (q) => { try { localStorage.setItem(QKEY, JSON.stringify(q)); } catch { /* storage blocked */ } };
const clock = (ms) => new Intl.DateTimeFormat(lang() === 'ar' ? 'ar' : undefined, { hour: '2-digit', minute: '2-digit' }).format(ms);
const dayOf = (ms) => new Intl.DateTimeFormat(lang() === 'ar' ? 'ar' : undefined, { day: 'numeric', month: 'short' }).format(ms);
const isNet = (e) => !e || e.code === 'offline' || e.code === 'timeout' || e.code === 'no_server' || e.name === 'TypeError';

/** openChat({ kind, title, owner, thread, member }) – the member's (kind) or the owner's (thread id). Resolves the sheet. */
export async function openChat({ kind = '', title = '', owner = false, thread = '', member = '' } = {}) {
  await loadCss('css/msg.css');
  const key = owner ? 't:' + thread : 'k:' + kind;
  const seenOn = () => state.settings.msgSeen !== false;
  let msgs = [], blocked = false, destroyed = false, timer = 0, busy = false;
  const S = openSheet({ title: title || (kind ? t('mc_k_' + kind) : member), tall: true, className: 'mc-sheet', onClose: () => { destroyed = true; clearInterval(timer); } });
  const list = h('div', { class: 'mc-list', role: 'log', 'aria-live': 'polite' });
  const note = h('p', { class: 'mc-note', hidden: true });
  const input = h('textarea', { class: 'mc-in', rows: 1, dir: 'auto', maxlength: 2000, placeholder: t('mc_ph'), 'aria-label': t('mc_ph'), dataset: { mc: 'in' } });
  input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = Math.min(120, input.scrollHeight) + 'px'; });
  const send = h('button', { class: 'mc-send', type: 'button', 'aria-label': t('mc_send'), title: t('mc_send'), dataset: { mc: 'send' }, html: ic('send'), onClick: () => submit() });
  const blockBtn = owner ? h('button', { class: 'btn ghost sm mc-block', type: 'button', dataset: { mc: 'block' }, onClick: async () => { try { const r = await admin('msg/block', { thread, on: !blocked }); blocked = !!r.blocked; paintTop(); } catch { toast(t('mc_failed')); } } }) : null;
  const top = h('div', { class: 'mc-top' }, member ? h('b', { dir: 'auto' }, member) : null, blockBtn);
  const box = h('div', { class: 'mc-box' }, input, send);
  S.body.append(top, list, note, box);

  const paintTop = () => {
    if (blockBtn) blockBtn.textContent = blocked ? t('mc_unblock') : t('mc_block');
    note.hidden = !(blocked && !owner);
    note.textContent = t('mc_blockedNote');
    input.disabled = send.disabled = blocked && !owner;
  };
  const tick = (m) => (m.pending ? h('span', { class: 'mc-t wait', title: t('mc_t_wait'), html: ic('clock') }) : h('span', { class: 'mc-t' + (m.seen ? ' seen' : m.delivered ? ' got' : ' sent'), title: m.seen ? t('mc_t_seen', { time: clock(m.seen) }) : m.delivered ? t('mc_t_got') : t('mc_t_sent') }, m.delivered || m.seen ? '★★' : '★'));
  function paint(keepScroll) {
    const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    let lastDay = '';
    const nodes = [];
    for (const m of msgs) {
      const d = dayOf(m.at || Date.now());
      if (d !== lastDay) { lastDay = d; nodes.push(h('div', { class: 'mc-day' }, d)); }
      nodes.push(h('div', { class: 'mc-b ' + (m.mine ? 'mine' : 'theirs'), dataset: { id: m.id || m.cid } },
        h('p', { dir: 'auto' }, m.body),
        h('small', null, clock(m.at || Date.now()), m.mine ? tick(m) : null)));
    }
    if (!msgs.length) nodes.push(h('p', { class: 'mc-empty' }, t('mc_empty_' + (owner ? 'owner' : kind))));
    list.replaceChildren(...nodes);
    if (!keepScroll || atEnd) list.scrollTop = list.scrollHeight;
  }

  async function pull() {
    try {
      const r = owner ? await admin('msg/list', { thread }) : await msgCall('list', { kind });
      const pend = msgs.filter((m) => m.pending);
      const was = msgs.length;
      msgs = r.messages.slice();
      blocked = !!(owner ? r.thread && r.thread.blocked : r.blocked);
      for (const p of pend) msgs.push(p);
      paintTop(); paint(true);
      if (seenOn() && r.messages.some((m) => !m.mine && !m.seen)) { try { owner ? await admin('msg/seen', { thread }) : await msgCall('seen', { kind }); } catch { /* next time */ } }
      if (msgs.length > was && was) { try { navigator.vibrate && navigator.vibrate(30); } catch { /* none */ } }
    } catch (e) { if (!isNet(e)) { note.hidden = false; note.textContent = t('mc_failed'); } }
  }
  /** sends what is waiting (one at a time, in order) */
  async function flush() {
    if (busy) return;
    busy = true;
    try {
      for (const m of msgs.filter((x) => x.pending)) {
        try {
          const r = owner ? await admin('msg/send', { thread, body: m.body, cid: m.cid }) : await msgCall('send', { kind, body: m.body, cid: m.cid });
          const i = msgs.indexOf(m); if (i >= 0) msgs[i] = r.message;
          const q = readQ(); q[key] = (q[key] || []).filter((x) => x.cid !== m.cid); writeQ(q);
        } catch (e) {
          if (isNet(e)) break;                                       // no internet: it stays (a clock) and goes later
          msgs = msgs.filter((x) => x !== m);
          const q = readQ(); q[key] = (q[key] || []).filter((x) => x.cid !== m.cid); writeQ(q);
          if (e.code === 'blocked') { blocked = true; paintTop(); } else toast(t(e.code === 'rate_limited' ? 'mc_rate' : 'mc_failed'));
        }
      }
    } finally { busy = false; paint(true); }
  }
  async function submit() {
    const body = input.value.trim();
    if (!body || blocked && !owner) return;
    const m = { cid: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), mine: true, body, at: Date.now(), pending: true };
    msgs.push(m);
    const q = readQ(); (q[key] = q[key] || []).push({ cid: m.cid, body, at: m.at }); writeQ(q);
    input.value = ''; input.style.height = 'auto';
    paint(false);
    await flush();
  }
  list.addEventListener('click', (e) => {
    const b = e.target.closest('.mc-b.mine'); if (!b) return;
    const m = msgs.find((x) => (x.id || x.cid) === b.dataset.id); if (!m) return;
    toast(m.pending ? t('mc_t_wait') : m.seen ? t('mc_t_seen', { time: clock(m.seen) }) : m.delivered ? t('mc_t_got') : t('mc_t_sent'), { ms: 2200 });
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); } });

  // what was typed while offline last time is still waiting
  for (const p of (readQ()[key] || [])) msgs.push({ cid: p.cid, mine: true, body: p.body, at: p.at, pending: true });
  paintTop(); paint(false);
  await pull(); await flush();
  timer = setInterval(async () => { if (destroyed || !list.isConnected) { clearInterval(timer); return; } await flush(); await pull(); }, 8000);
  return S;
}
