// Comments: four kinds of message to the owner – nice things in the app, what you wish it had, a chat with the owner, and asking to subscribe.
import { h } from '../util.js';
import { ic } from '../icons.js';
import { t, lang } from '../i18n.js';
import { state, setSetting } from '../store.js';
import { loadCss } from '../lazycss.js';
import { msgCall, gateEnabled, sessionInfo } from '../auth.js';
import { openChat } from '../msg/chat.js';

export const KINDS = [
  { id: 'nice', icon: 'heart', g: ['#4ADE80', '#22D3EE'] },
  { id: 'wish', icon: 'sparkle', g: ['#FACC15', '#FB923C'] },
  { id: 'chat', icon: 'chat', g: ['#60A5FA', '#A78BFA'] },
  { id: 'sub', icon: 'key', g: ['#F472B6', '#FB7185'] },
];
const ago = (ms) => { if (!ms) return ''; return new Intl.DateTimeFormat(lang() === 'ar' ? 'ar' : undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(ms); };

export async function renderComments() {
  await loadCss('css/msg.css');
  const root = h('div', { class: 'mcs' });
  root.refresh = () => {};
  let timer = 0;
  const info = sessionInfo();
  if (!gateEnabled() || !info || info.role !== 'user') { root.append(h('p', { class: 'mcs-note' }, t('mc_needAccount'))); return root; }
  const cards = h('div', { class: 'mcs-cards' });
  const seen = h('button', { class: 'mcs-sw' + (state.settings.msgSeen !== false ? ' on' : ''), type: 'button', role: 'switch', 'aria-checked': String(state.settings.msgSeen !== false), 'aria-label': t('mc_seenOpt'), dataset: { mc: 'seenopt' }, onClick: () => { const on = state.settings.msgSeen === false; setSetting('msgSeen', on); seen.classList.toggle('on', on); seen.setAttribute('aria-checked', String(on)); } }, h('i'));
  root.append(cards, h('div', { class: 'mcs-opt' }, h('div', null, h('b', null, t('mc_seenOpt')), h('small', null, t('mc_seenOptS'))), seen));
  async function paint() {
    let th = [];
    try { th = (await msgCall('threads')).threads; } catch { /* offline: the cards still open */ }
    const by = new Map(th.map((x) => [x.kind, x]));
    cards.replaceChildren(...KINDS.map((k) => { const x = by.get(k.id) || {}; return h('button', { class: 'mcs-card', type: 'button', dataset: { kind: k.id }, style: { '--g1': k.g[0], '--g2': k.g[1] }, onClick: async () => { await openChat({ kind: k.id }); paint(); } },
      h('span', { class: 'mcs-ic', html: ic(k.icon) }),
      h('span', { class: 'mcs-tx' }, h('b', null, t('mc_k_' + k.id)), h('small', null, t('mc_kS_' + k.id)), x.last ? h('em', { dir: 'auto' }, x.last) : null, x.lastAt ? h('small', { class: 'mcs-when' }, ago(x.lastAt)) : null),
      x.unread ? h('span', { class: 'mcs-badge', 'aria-label': t('mc_unread', { n: x.unread }) }, String(x.unread)) : null); }));
  }
  await paint();
  timer = setInterval(() => { if (!root.isConnected) { clearInterval(timer); return; } paint(); }, 20000);
  return root;
}
