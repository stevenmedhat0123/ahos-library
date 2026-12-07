// Giving real names to files that are named only by a number (1000165715…). Each one is shown with its picture and a box for its name; "From the file" reads
// the title written inside the video, "Number them" names them in order (Episode 1, 2, 3…), and one tap applies all of it.
import { h, extOf, stripExt } from './util.js';
import { ic } from './icons.js';
import { t } from './i18n.js';
import { state, getBlob, updateItem, setSetting } from './store.js';
import { toast, openSheet } from './ui.js';
import { mediaTitle, looksNumeric, safeName } from './mediatitle.js';

/** The items among `items` whose name says nothing. */
export const nameless = (items) => items.filter((i) => (i.kind === 'video' || i.kind === 'audio' || i.kind === 'image') && looksNumeric(i.name));

export function openNameFix(items) {
  const list = nameless(items).sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true }));
  if (!list.length) { toast(t('nf_none')); return null; }
  const S = openSheet({ title: t('nf_title'), tall: true, className: 'nf-sheet' });
  const inputs = new Map();
  const urls = [];
  const rows = list.map((it) => {
    const input = h('input', { class: 'nf-in', type: 'text', dir: 'auto', value: '', placeholder: stripExt(it.name), 'aria-label': stripExt(it.name), maxlength: 120, dataset: { id: it.id } });
    inputs.set(it.id, input);
    let thumb = null;
    if (it.thumb) { const u = URL.createObjectURL(it.thumb); urls.push(u); thumb = h('img', { class: 'nf-img', src: u, alt: '' }); }
    return h('label', { class: 'nf-row' }, thumb || h('span', { class: 'nf-img none', html: ic(it.kind === 'image' ? 'image' : it.kind === 'audio' ? 'audio' : 'video') }), h('span', { class: 'nf-box' }, h('small', { dir: 'ltr' }, stripExt(it.name)), input));
  });
  const prefix = h('input', { class: 'nf-in', type: 'text', dir: 'auto', placeholder: t('nf_prefixPh'), 'aria-label': t('nf_prefixPh'), dataset: { prefix: '1' } });
  const fromFile = h('button', { class: 'btn ghost sm', type: 'button', dataset: { act: 'fromfile' }, onClick: async () => {
    fromFile.disabled = true; let found = 0;
    for (const it of list) {
      const inp = inputs.get(it.id);
      if (inp.value) continue;
      try { const b = await getBlob(it.id); const title = b ? await mediaTitle(b) : ''; if (title) { inp.value = title; found++; } } catch { /* unreadable */ }
    }
    toast(found ? t('nf_found', { n: found }) : t('nf_foundNone'));
    fromFile.disabled = false;
  } }, h('span', { html: ic('info') }), t('nf_fromFile'));
  const number = h('button', { class: 'btn ghost sm', type: 'button', dataset: { act: 'number' }, onClick: () => {
    const base = safeName(prefix.value) || t('nf_episode');
    list.forEach((it, i) => { inputs.get(it.id).value = `${base} ${i + 1}`; });
  } }, h('span', { html: ic('playlist') }), t('nf_number'));
  const apply = h('button', { class: 'btn primary lg', type: 'button', dataset: { act: 'apply' }, onClick: () => {
    let n = 0;
    for (const it of list) {
      const v = safeName(inputs.get(it.id).value);
      if (!v) continue;
      const ext = extOf(it.name);
      updateItem(it.id, { name: ext ? `${v}.${ext}` : v }); n++;
    }
    toast(t('nf_done', { n })); S.close();
  } }, t('nf_apply'));
  S.body.append(h('p', { class: 'nf-note' }, t('nf_note')), h('div', { class: 'nf-tools' }, fromFile, prefix, number), h('div', { class: 'nf-list' }, rows), apply,
    h('button', { class: 'btn ghost', type: 'button', dataset: { act: 'hide' }, onClick: () => { setSetting('nameFixHide', true); S.close(); toast(t('nf_hidden')); } }, t('nf_dontAsk')));
  return S;
}
