// Devices: a member sees the phones signed in to their account (usually one: signing in on another phone signs the first one out) and can sign the others out.
// The owner sees every member's device count in Members and, from a member's page, sets how many devices that member may use and signs devices out.
import { h } from '../util.js';
import { ic } from '../icons.js';
import { t, lang } from '../i18n.js';
import { loadCss } from '../lazycss.js';
import { toast, openSheet, confirmDialog } from '../ui.js';
import { userApi, admin, isOwner, gateEnabled, sessionInfo } from '../auth.js';

const when = (ms) => new Intl.DateTimeFormat(lang() === 'ar' ? 'ar' : undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(ms);

function deviceRow(d, onRemove) {
  return h('div', { class: 'dv-row' + (d.here ? ' here' : ''), dataset: { ref: d.ref } },
    h('span', { class: 'dv-ic', html: ic('phone') }),
    h('span', { class: 'dv-tx' }, h('b', { dir: 'auto' }, d.name + (d.here ? ' · ' + t('dv_this') : '')), h('small', null, t('dv_seen', { when: when(d.seen) })), h('small', null, t('dv_first', { when: when(d.first) }))),
    onRemove ? h('button', { class: 'btn ghost sm', type: 'button', dataset: { act: 'signout' }, onClick: onRemove }, t('dv_signOut')) : null);
}

export async function renderDevices() {
  await loadCss('css/msg.css');
  const root = h('div', { class: 'mcs' });
  root.refresh = () => {};
  const info = sessionInfo();
  if (!gateEnabled() || !info) { root.append(h('p', { class: 'mcs-note' }, t('mc_needAccount'))); return root; }
  if (isOwner()) { root.append(h('p', { class: 'mcs-note' }, t('dv_ownerNote'))); return root; }
  const list = h('div', { class: 'dv-list' });
  const head = h('p', { class: 'mcs-note' });
  root.append(head, list);
  async function paint() {
    const r = await userApi('devices');
    if (!r || !r.devices) { list.replaceChildren(h('p', { class: 'mcs-note' }, t('mc_failed'))); return; }
    head.textContent = r.max > 1 ? t('dv_headMany', { max: r.max }) : t('dv_headOne');
    list.replaceChildren(...r.devices.map((d) => deviceRow(d, d.here ? null : async () => {
      if (!(await confirmDialog({ title: t('dv_signOutQ', { name: d.name }), ok: t('dv_signOut'), danger: true }))) return;
      await userApi('device/remove', { ref: d.ref }); toast(t('dv_done')); paint();
    })));
  }
  await paint();
  return root;
}

/** The owner's page for one member's devices: the limit (1–10) and the devices, each of which can be signed out. */
export async function openMemberDevices(m, onChange = () => {}) {
  await loadCss('css/msg.css');
  const S = openSheet({ title: t('dv_title', { name: m.name }), tall: true, className: 'dv-sheet' });
  const list = h('div', { class: 'dv-list' });
  const limit = h('b', { class: 'dv-limit', dataset: { dv: 'limit' } }, String(m.maxDev || 1));
  let max = m.maxDev || 1;
  const setMax = async (n) => {
    n = Math.max(1, Math.min(10, n));
    try { await admin('member/devlimit', { id: m.id, n }); max = n; limit.textContent = String(n); onChange(); paint(); } catch { toast(t('mc_failed')); }
  };
  const step = h('div', { class: 'dv-step' }, h('button', { class: 'btn ghost sm', type: 'button', 'aria-label': '−', dataset: { dv: 'minus' }, onClick: () => setMax(max - 1) }, '−'), limit, h('button', { class: 'btn ghost sm', type: 'button', 'aria-label': '+', dataset: { dv: 'plus' }, onClick: () => setMax(max + 1) }, '+'));
  S.body.append(h('div', { class: 'dv-lim' }, h('div', null, h('b', null, t('dv_limit')), h('small', null, t('dv_limitS'))), step), list,
    h('button', { class: 'btn ghost', type: 'button', dataset: { dv: 'all' }, onClick: async () => { if (await confirmDialog({ title: t('dv_allQ'), ok: t('dv_signOutAll'), danger: true })) { await admin('member/device', { id: m.id }); toast(t('dv_done')); onChange(); paint(); } } }, t('dv_signOutAll')));
  async function paint() {
    try {
      const r = await admin('member/devices', { id: m.id });
      list.replaceChildren(...(r.devices.length ? r.devices.map((d) => deviceRow(d, async () => { await admin('member/device', { id: m.id, ref: d.ref }); toast(t('dv_done')); onChange(); paint(); })) : [h('p', { class: 'mcs-note' }, t('dv_none'))]));
    } catch { list.replaceChildren(h('p', { class: 'mcs-note' }, t('mc_failed'))); }
  }
  await paint();
  return S;
}
