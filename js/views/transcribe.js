// The Transcription section: turn a voice, a video or a photo into text. Three big ways to start (record, pick a recording or video, photograph a page),
// then every transcript the person has made, newest first. Each one is ONE thing: the sound / video / photo and its text, with one name.
import { h, fmtDate } from '../util.js';
import { ic } from '../icons.js';
import { t, lang } from '../i18n.js';
import { state, visibleItems, updateItem } from '../store.js';
import { actionSheet, confirmDialog, toast } from '../ui.js';
import { itemActions, renameItem } from '../actions.js';
import { pickFiles, importFiles } from '../import.js';
import { loadCss } from '../lazycss.js';
import { sfx } from '../sound.js';
import { clock, wordCount } from '../tx/model.js';
import { displayName } from './shared.js';

let query = '';
const SRC_ICON = { voice: 'mic', video: 'video', photo: 'image' };

const open = async (id) => { sfx('open'); (await import('../viewers/transcript.js')).openTranscript(id); };

/** The few words under a name: the summary when there is one, else the beginning of the text. */
export function snippet(tx) {
  const s = (tx.sum && tx.sum.summary) || tx.text || '';
  return s.length > 150 ? s.slice(0, 150).replace(/\s+\S*$/, '') + '…' : s;
}

function card(it, ctx) {
  const tx = it.tx;
  const engine = t('tx_eng_' + tx.engine);
  const meta = [t('tx_words', { n: wordCount(tx.text) }), tx.dur ? clock(tx.dur) : '', fmtDate(tx.at || it.added, lang())].filter(Boolean).join(' · ');
  return h('div', { class: 'tr-card ' + tx.src, dataset: { id: it.id }, role: 'button', tabindex: '0', 'aria-label': displayName(it), onClick: (e) => { if (!e.target.closest('.tr-card-more')) open(it.id); }, onKeydown: (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); open(it.id); } } },
    h('span', { class: 'tr-card-ic', html: ic(SRC_ICON[tx.src] || 'txt') }),
    h('div', { class: 'tr-card-main' },
      h('b', { class: 'tr-card-nm', dir: 'auto' }, displayName(it)),
      h('p', { class: 'tr-card-sn', dir: 'auto' }, snippet(tx) || t('tx_noText')),
      h('div', { class: 'tr-card-meta' }, h('span', null, meta), engine !== 'tx_eng_' + tx.engine ? h('em', { class: 'tr-pill' }, engine) : null)),
    h('button', { class: 'tr-card-more', type: 'button', 'aria-label': t('more'), onClick: () => cardMenu(it.id, ctx), html: ic('more') }));
}

function cardMenu(id, ctx) {
  const it = state.items.get(id);
  if (!it) return;
  actionSheet(displayName(it), [
    { icon: 'txt', label: t('open'), onClick: () => open(id) },
    { icon: 'edit', label: t('rename'), onClick: () => renameItem(id) },
    { icon: 'refresh', label: t('tx_redo'), hint: t('tx_redoS'), onClick: async () => (await import('../tx/flow.js')).beginTranscription({ id }) },
    { icon: 'play', label: t('tx_openPlayer'), onClick: async () => ctx.openItem(id, [id]) },
    { icon: 'info', label: t('tx_itemMenu'), onClick: () => itemActions(id) },
    { icon: 'close', label: t('tx_remove'), danger: true, onClick: async () => {
      if (!(await confirmDialog({ title: t('tx_remove'), message: t('tx_removeQ'), ok: t('tx_removeOk'), danger: true }))) return;
      updateItem(id, { tx: null }); toast(t('tx_removed'));
    } },
  ]);
}

async function openPacked(ctx) {
  const files = await pickFiles({ accept: '', multiple: true });
  if (!files.length) return;
  await importFiles(files.filter((f) => /\.ahostx$/i.test(f.name)), null, {});
  if (files.some((f) => !/\.ahostx$/i.test(f.name))) toast(t('tx_onlyPacked'));
  ctx.rerender && ctx.rerender(true);
}

export async function renderTranscribe(ctx, def) {
  await Promise.all([loadCss('css/tx.css'), loadCss('css/clean.css')]);
  const { startVoice, startFromFile } = await import('../tx/flow.js');
  const root = h('div', { class: 'tr', dataset: { ks: 'tx' }, style: def ? { '--g1': def.g[0], '--g2': def.g[1] } : null });
  const items = visibleItems().filter((i) => i.tx && typeof i.tx.text === 'string').sort((a, b) => (b.tx.at || 0) - (a.tx.at || 0));

  const tile = (cls, icon, title, sub, fn) => h('button', { class: 'tr-tile ' + cls, type: 'button', onClick: () => { sfx('tab'); fn(); } },
    h('span', { class: 'tr-tile-ic', html: ic(icon) }), h('b', null, title), h('small', null, sub));
  root.append(h('section', { class: 'tr-hero' },
    h('div', { class: 'tr-hero-top' },
      h('span', { class: 'tr-hero-badge', html: ic('wave') }),
      h('div', null, h('h2', null, t('tx_heroTitle')), h('p', null, t('tx_heroSub')))),
    h('div', { class: 'tr-tiles' },
      tile('voice', 'mic', t('tx_tileVoice'), t('tx_tileVoiceS'), () => startVoice()),
      tile('file', 'video', t('tx_tileFile'), t('tx_tileFileS'), () => startFromFile('file')),
      tile('photo', 'scan', t('tx_tilePhoto'), t('tx_tilePhotoS'), () => startFromFile('photo'))),
    h('button', { class: 'tr-packed', type: 'button', onClick: () => openPacked(ctx) }, h('span', { html: ic('upload') }), t('tx_openPacked'))));

  // the noise isolator: clean a recording (works with no internet)
  root.append(h('button', { class: 'tr-off cl-card', type: 'button', dataset: { act: 'clean' }, onClick: async () => { sfx('tab'); (await import('../clean/flow.js')).startClean(); } },
    h('span', { class: 'tr-off-ic', html: ic('sparkle') }),
    h('div', { class: 'tr-off-tx' }, h('b', null, t('cl_title')), h('small', null, t('cl_cardSub'))),
    h('span', { class: 'tr-off-go', html: ic('chev', 'flip-rtl') })));

  // what works with no internet right now, and the way to get the rest ready
  const offSt = h('small', null, '');
  const off = h('button', { class: 'tr-off', type: 'button', onClick: async () => { sfx('tab'); (await import('../tx/offline.js')).openOfflineSheet(paintOff); } },
    h('span', { class: 'tr-off-ic', html: ic('cloud') }),
    h('div', { class: 'tr-off-tx' }, h('b', null, t('tx_offBoth')), offSt),
    h('span', { class: 'tr-off-go', html: ic('chev', 'flip-rtl') }));
  async function paintOff() {
    try {
      const { readiness, statusKey } = await import('../tx/offline.js');
      const r = await readiness();
      const k = statusKey(r);
      offSt.textContent = t(k);
      off.classList.toggle('ready', k === 'tx_offAll');
      off.classList.toggle('todo', k === 'tx_offNone');
    } catch { /* the line stays empty */ }
  }
  root.append(off);
  paintOff();

  if (!items.length) {
    root.append(h('section', { class: 'tr-how' },
      h('h3', null, t('tx_howTitle')),
      h('ol', null, [1, 2, 3].map((n) => h('li', null, h('span', { class: 'tr-how-n' }, String(n)), h('div', null, h('b', null, t('tx_how' + n)), h('small', null, t('tx_how' + n + 's')))))),
      h('p', { class: 'tr-how-note' }, t('tx_howNote'))));
    return root;
  }

  const holder = h('div', { class: 'tr-list' });
  const count = h('span', { class: 'tr-count' });
  const draw = () => {
    const q = query.trim().toLowerCase();
    const shown = q ? items.filter((i) => (displayName(i) + ' ' + i.tx.text).toLowerCase().includes(q)) : items;
    count.textContent = String(shown.length);
    holder.replaceChildren(...(shown.length ? shown.map((i) => card(i, ctx)) : [h('p', { class: 'tr-none' }, t('tx_noResults'))]));
  };
  const find = h('input', { class: 'tr-search', type: 'search', value: query, placeholder: t('tx_findAll'), 'aria-label': t('tx_findAll'), dir: 'auto', onInput: (e) => { query = e.target.value; draw(); } });
  root.append(h('div', { class: 'tr-bar' }, h('h3', null, t('tx_myList')), count));
  if (items.length > 3) root.append(h('div', { class: 'tr-searchwrap' }, h('span', { html: ic('search') }), find));
  root.append(holder);
  draw();
  return root;
}
