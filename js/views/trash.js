// The Trash section: everything the person deleted waits here (notes, boards, videos, photos, audio, PDFs & books, files) until it is restored or deleted
// for good – by hand, or by itself after the number of days chosen here. Items are told apart by colour; select some or all, restore or delete them.
import { h, fmtBytes } from '../util.js';
import { ic } from '../icons.js';
import { t } from '../i18n.js';
import { state, onChange, trashList, trashDaysLeft, restoreItems, purgeTrash, setSetting, autoEmptyTrash } from '../store.js';
import { isBoard } from '../board/io.js';
import { isTextNote } from '../notes/model.js';
import { confirmDialog, toast } from '../ui.js';
import { loadCss } from '../lazycss.js';
import { sfx } from '../sound.js';

/** The tabs, in the order they show; `c` is the colour of the tab and of the items in it. */
export const TRASH_CATS = [
  { id: 'note', icon: 'daily', c: '#A3E635' },
  { id: 'board', icon: 'bdPen', c: '#FBBF24' },
  { id: 'video', icon: 'video', c: '#FF5C7A' },
  { id: 'image', icon: 'image', c: '#4FA8FF' },
  { id: 'audio', icon: 'audio', c: '#A78BFA' },
  { id: 'book', icon: 'book', c: '#FFB84F' },
  { id: 'file', icon: 'file', c: '#94A3B8' },
];
const CAT = new Map(TRASH_CATS.map((c) => [c.id, c]));
export const catOf = (it) => (isTextNote(it) ? 'note' : isBoard(it) ? 'board' : CAT.has(it.kind) ? it.kind : 'file');
const AUTO = [0, 7, 30, 90];
const DAY = 86400000;

const nameOf = (it) => String(it.meta?.title || it.name || '').replace(/\.(board)$/i, '') || t('tr_unnamed');
const agoText = (at) => {
  const d = Math.floor((Date.now() - at) / DAY);
  return d <= 0 ? t('tr_today') : d === 1 ? t('tr_yesterday') : t('tr_daysAgo', { n: d });
};

export async function renderTrash() {
  await loadCss('css/trash.css');
  autoEmptyTrash().catch(() => {});
  let cat = 'all';                       // all | a category id
  const sel = new Set();
  const root = h('div', { class: 'tb' });
  root.refresh = () => {};            // the page repaints itself on every change (below); a full rebuild would drop the selection
  const head = h('div', { class: 'tb-head' });
  const tabs = h('div', { class: 'tb-tabs', role: 'tablist' });
  const bar = h('div', { class: 'tb-bar' });
  const list = h('div', { class: 'tb-list' });
  root.append(head, tabs, bar, list);

  const visible = () => trashList().filter((it) => !it.tLocked || state.vaultOpen);
  const inTab = (all) => (cat === 'all' ? all : all.filter((it) => catOf(it) === cat));

  function paint() {
    const all = visible();
    const shown = inTab(all);
    for (const id of [...sel]) if (!shown.some((it) => it.id === id)) sel.delete(id);
    // ---- header: how much is in the Trash + when it empties by itself
    const bytes = all.reduce((a, it) => a + (it.size || 0), 0);
    const days = Number(state.settings.trashDays) || 0;
    head.replaceChildren(
      h('div', { class: 'tb-sum' }, h('span', { class: 'tb-bin', html: ic('trash') }),
        h('div', null, h('b', null, t('tr_total', { n: all.length })), h('small', null, fmtBytes(bytes)))),
      h('div', { class: 'tb-auto' }, h('span', { class: 'tb-lab' }, t('tr_auto')),
        h('div', { class: 'tb-chips', role: 'radiogroup', 'aria-label': t('tr_auto') }, AUTO.map((d) =>
          h('button', { class: 'tb-chip' + (d === days ? ' on' : ''), type: 'button', role: 'radio', 'aria-checked': String(d === days), dataset: { days: String(d) },
            onClick: () => { setSetting('trashDays', d); autoEmptyTrash().then(paint).catch(paint); } }, d ? t('tr_nDays', { n: d }) : t('tr_never')))),
        h('small', null, t(days ? 'tr_autoOn' : 'tr_autoOff', { n: days }))));
    // ---- tabs with counts
    const count = (id) => (id === 'all' ? all.length : all.filter((it) => catOf(it) === id).length);
    tabs.replaceChildren(
      h('button', { class: 'tb-tab' + (cat === 'all' ? ' on' : ''), type: 'button', role: 'tab', 'aria-selected': String(cat === 'all'), dataset: { cat: 'all' }, onClick: () => { cat = 'all'; sel.clear(); paint(); } }, t('all'), h('em', null, String(count('all')))),
      ...TRASH_CATS.map((c) => h('button', { class: 'tb-tab' + (cat === c.id ? ' on' : '') + (count(c.id) ? '' : ' none'), type: 'button', role: 'tab', 'aria-selected': String(cat === c.id), dataset: { cat: c.id }, style: { '--c': c.c },
        onClick: () => { cat = c.id; sel.clear(); paint(); } }, h('span', { class: 'tb-dot', html: ic(c.icon) }), t('tr_cat_' + c.id), h('em', null, String(count(c.id))))));
    // ---- the actions
    const n = sel.size;
    const allOn = shown.length > 0 && n === shown.length;
    bar.hidden = !shown.length;
    bar.replaceChildren(
      h('button', { class: 'btn ghost sm', type: 'button', dataset: { act: 'all' }, onClick: () => { if (allOn) sel.clear(); else shown.forEach((it) => sel.add(it.id)); paint(); } }, h('span', { html: ic('checkAll') }), allOn ? t('tr_selNone') : t('tr_selAll')),
      h('span', { class: 'tb-grow' }),
      h('button', { class: 'btn primary sm', type: 'button', disabled: !n, dataset: { act: 'restore' }, onClick: () => doRestore([...sel]) }, h('span', { html: ic('undo') }), t('tr_restore') + (n ? ` (${n})` : '')),
      h('button', { class: 'btn danger sm', type: 'button', disabled: !n, dataset: { act: 'delete' }, onClick: () => doDelete([...sel]) }, h('span', { html: ic('trash') }), t('tr_deleteForever') + (n ? ` (${n})` : '')),
      h('button', { class: 'btn ghost sm tb-empty', type: 'button', dataset: { act: 'empty' }, onClick: () => doDelete(shown.map((it) => it.id), true) }, t('tr_emptyBtn')));
    // ---- the items
    if (!shown.length) {
      list.replaceChildren(h('div', { class: 'tb-none' }, h('span', { class: 'tb-bin big', html: ic('trash') }), h('b', null, t('tr_empty')), h('small', null, t('tr_emptySub'))));
      return;
    }
    list.replaceChildren(...shown.map((it) => {
      const c = CAT.get(catOf(it));
      const left = trashDaysLeft(it);
      const sub = [fmtBytes(it.size || 0), t('tr_deleted', { when: agoText(it.trashed) }), it.tPath ? t('tr_from', { path: it.tPath }) : '', Number.isFinite(left) ? t('tr_left', { n: left }) : ''].filter(Boolean).join(' · ');
      const on = sel.has(it.id);
      return h('button', { class: 'tb-row' + (on ? ' on' : ''), type: 'button', role: 'checkbox', 'aria-checked': String(on), dataset: { id: it.id, cat: c.id }, style: { '--c': c.c },
        onClick: () => { if (sel.has(it.id)) sel.delete(it.id); else sel.add(it.id); sfx('tab'); paint(); } },
        h('span', { class: 'tb-ck', html: ic('check') }),
        h('span', { class: 'tb-ic', html: ic(c.icon) }),
        h('span', { class: 'tb-nm' }, h('b', { dir: 'auto' }, nameOf(it)), h('small', { dir: 'auto' }, sub)));
    }));
  }

  async function doRestore(ids) {
    const back = await restoreItems(ids);
    sel.clear();
    toast(t('tr_restored', { n: back.length }));
    paint();
  }
  async function doDelete(ids, whole = false) {
    if (!ids.length) return;
    const size = ids.reduce((a, id) => a + (state.trash.get(id)?.size || 0), 0);
    const ok = await confirmDialog({ title: whole ? t('tr_emptyQ') : t('tr_deleteQ', { n: ids.length }), message: t('tr_deleteMsg', { size: fmtBytes(size) }), ok: t('tr_deleteForever'), danger: true });
    if (!ok) return;
    await purgeTrash(ids);
    sel.clear();
    toast(t('tr_gone', { n: ids.length }));
    paint();
  }

  const off = onChange(() => { if (!root.isConnected) { off(); return; } paint(); });
  paint();
  return root;
}
