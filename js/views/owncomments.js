// The owner's side of Comments: every thread members have started, newest first, filtered by kind, with unread counts. Opening one is a chat; a thread can be blocked.
import { h } from '../util.js';
import { ic } from '../icons.js';
import { t, lang } from '../i18n.js';
import { loadCss } from '../lazycss.js';
import { admin, isOwner } from '../auth.js';
import { openChat } from '../msg/chat.js';
import { KINDS } from './comments.js';

const ago = (ms) => new Intl.DateTimeFormat(lang() === 'ar' ? 'ar' : undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(ms);

export async function renderOwnComments() {
  await loadCss('css/msg.css');
  const root = h('div', { class: 'mcs' });
  root.refresh = () => {};
  if (!isOwner()) { root.append(h('p', { class: 'mcs-note' }, t('mc_ownerOnly'))); return root; }
  let kind = '', timer = 0;
  const chips = h('div', { class: 'tb-tabs', role: 'tablist' });
  const list = h('div', { class: 'mcs-threads' });
  root.append(chips, list);
  const paintChips = (total) => chips.replaceChildren(
    h('button', { class: 'tb-tab' + (kind === '' ? ' on' : ''), type: 'button', role: 'tab', 'aria-selected': String(kind === ''), dataset: { kind: 'all' }, onClick: () => { kind = ''; paint(); } }, t('all'), total ? h('em', null, String(total)) : null),
    ...KINDS.map((k) => h('button', { class: 'tb-tab' + (kind === k.id ? ' on' : ''), type: 'button', role: 'tab', 'aria-selected': String(kind === k.id), dataset: { kind: k.id }, style: { '--c': k.g[0] }, onClick: () => { kind = k.id; paint(); } }, h('span', { class: 'tb-dot', html: ic(k.icon) }), t('mc_k_' + k.id))));
  async function paint() {
    let r = { threads: [], unread: 0 };
    try { r = await admin('msg/threads', kind ? { kind } : {}); } catch { /* offline */ }
    paintChips(r.unread);
    if (!r.threads.length) { list.replaceChildren(h('p', { class: 'mcs-note' }, t('mc_noThreads'))); return; }
    list.replaceChildren(...r.threads.map((x) => { const k = KINDS.find((q) => q.id === x.kind) || KINDS[2]; return h('button', { class: 'mcs-card thread' + (x.unread ? ' unread' : ''), type: 'button', dataset: { thread: x.id, kind: x.kind }, style: { '--g1': k.g[0], '--g2': k.g[1] },
      onClick: async () => { await openChat({ owner: true, thread: x.id, title: t('mc_k_' + x.kind), member: x.member.name }); paint(); } },
      h('span', { class: 'mcs-ic', html: ic(k.icon) }),
      h('span', { class: 'mcs-tx' }, h('b', { dir: 'auto' }, x.member.name), h('small', null, t('mc_k_' + x.kind) + (x.blocked ? ' · ' + t('mc_blocked') : '')), h('em', { dir: 'auto' }, (x.fromMember ? '' : t('mc_you') + ': ') + x.last), h('small', { class: 'mcs-when' }, ago(x.lastAt))),
      x.unread ? h('span', { class: 'mcs-badge' }, String(x.unread)) : null); }));
  }
  await paint();
  timer = setInterval(() => { if (!root.isConnected) { clearInterval(timer); return; } paint(); }, 15000);
  return root;
}
