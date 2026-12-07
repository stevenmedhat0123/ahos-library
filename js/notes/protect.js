// Colours and a lock for notes. A colour is stored on the note (`nc`); a lock (`lock`) uses the same PIN as the hidden folders: a locked note shows its title but not
// its text or picture, and asks for the PIN each time it is opened.
import { h } from '../util.js';
import { ic } from '../icons.js';
import { t } from '../i18n.js';
import { state, updateItem } from '../store.js';
import { openSheet, toast } from '../ui.js';
import { hasPin, createPin, verifyPin } from '../actions.js';

export const NOTE_COLORS = [
  { id: 'red', c: '#F87171' }, { id: 'orange', c: '#FB923C' }, { id: 'yellow', c: '#FACC15' }, { id: 'green', c: '#4ADE80' }, { id: 'teal', c: '#2DD4BF' },
  { id: 'blue', c: '#60A5FA' }, { id: 'purple', c: '#A78BFA' }, { id: 'pink', c: '#F472B6' }, { id: 'gray', c: '#94A3B8' },
];
export const colorOf = (id) => (NOTE_COLORS.find((c) => c.id === id) || {}).c || '';

/** A sheet of colours for these notes; resolves when one is chosen ('' = no colour). */
export function chooseColor(ids, onDone = () => {}) {
  const S = openSheet({ title: t('nc_title'), className: 'nc-sheet' });
  const cur = ids.length === 1 ? (state.items.get(ids[0]) || {}).nc || '' : '';
  const set = (id) => { ids.forEach((i, k) => updateItem(i, { nc: id }, { silent: k < ids.length - 1 })); S.close(); toast(t(id ? 'nc_set' : 'nc_cleared')); onDone(id); };
  S.body.append(h('div', { class: 'nc-grid', role: 'radiogroup', 'aria-label': t('nc_title') },
    NOTE_COLORS.map((c) => h('button', { class: 'nc-sw' + (cur === c.id ? ' on' : ''), type: 'button', role: 'radio', 'aria-checked': String(cur === c.id), 'aria-label': t('nc_' + c.id), title: t('nc_' + c.id), style: { '--c': c.c }, dataset: { color: c.id }, onClick: () => set(c.id) }, h('span', { html: ic('check') }))),
    h('button', { class: 'nc-sw none' + (!cur ? ' on' : ''), type: 'button', role: 'radio', 'aria-checked': String(!cur), 'aria-label': t('nc_none'), title: t('nc_none'), dataset: { color: '' }, onClick: () => set('') }, h('span', { html: ic('close') }))));
  return S;
}

/** Locks (or, when all of them are locked, unlocks) these notes. The PIN is made first if there is none. Resolves true when it changed. */
export async function toggleLock(ids) {
  const items = ids.map((i) => state.items.get(i)).filter(Boolean);
  if (!items.length) return false;
  const unlock = items.every((i) => i.lock);
  if (unlock) { if (!(await verifyPin(t('nl_pinToUnlock')))) return false; }
  else if (!hasPin()) { toast(t('nl_needPin')); if (!(await createPin())) return false; }
  items.forEach((i, k) => updateItem(i.id, { lock: unlock ? 0 : 1 }, { silent: k < items.length - 1 }));
  toast(t(unlock ? 'nl_unlocked' : 'nl_locked', { n: items.length }));
  return true;
}

/** Called before a note opens: a locked one asks for the PIN. Resolves true when it may open. */
export async function mayOpen(item) {
  if (!item || !item.lock) return true;
  if (!hasPin()) return true;                // (the PIN was removed: nothing to ask)
  return verifyPin(t('nl_pinToOpen'));
}
