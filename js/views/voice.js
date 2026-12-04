// The Voice Studio section: give it your voice once, then say any text, voice message or video in it.
// Three big ways to start, the person's voices, a short honest note about what each engine can and cannot do, and everything made so far.
import { h, fmtDate } from '../util.js';
import { ic } from '../icons.js';
import { t, lang } from '../i18n.js';
import { state, visibleItems } from '../store.js';
import { actionSheet } from '../ui.js';
import { itemActions, renameItem } from '../actions.js';
import { loadCss } from '../lazycss.js';
import { sfx } from '../sound.js';
import { clock } from '../tx/model.js';
import { displayName } from './shared.js';
import { listVoices } from '../vs/voices.js';

const MODE_ICON = { text: 'txt', voice: 'mic', video: 'video' };
const hue = (id) => { let n = 0; for (const c of String(id)) n = (n * 31 + c.charCodeAt(0)) % 360; return n; };
const initials = (name) => (String(name).trim().match(/[\p{L}\p{N}]/gu) || ['?']).slice(0, 2).join('').toUpperCase();

const open = async (id) => { sfx('open'); (await import('../viewers/index.js')).openItem(id); };

function card(it, ctx) {
  const v = it.vs;
  const meta = [it.meta && it.meta.duration ? clock(it.meta.duration) : '', fmtDate(v.at || it.added, lang())].filter(Boolean).join(' · ');
  return h('div', { class: 'tr-card vs-card ' + v.mode, dataset: { id: it.id }, role: 'button', tabindex: '0', 'aria-label': displayName(it),
    onClick: (e) => { if (!e.target.closest('.tr-card-more')) open(it.id); }, onKeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(it.id); } } },
    h('span', { class: 'tr-card-ic', html: ic(MODE_ICON[v.mode] || 'wave') }),
    h('div', { class: 'tr-card-main' },
      h('b', { class: 'tr-card-nm', dir: 'auto' }, displayName(it)),
      h('div', { class: 'tr-card-meta' }, h('span', null, meta), h('em', { class: 'tr-pill' }, v.voice), h('em', { class: 'tr-pill' }, t('vs_eng_' + v.engine)))),
    h('button', { class: 'tr-card-more', type: 'button', 'aria-label': t('more'), onClick: () => cardMenu(it.id, ctx), html: ic('more') }));
}

function cardMenu(id, ctx) {
  const it = state.items.get(id);
  if (!it) return;
  actionSheet(displayName(it), [
    { icon: 'play', label: t('open'), onClick: () => open(id) },
    { icon: 'edit', label: t('rename'), onClick: () => renameItem(id) },
    { icon: 'info', label: t('tx_itemMenu'), onClick: () => itemActions(id) },
  ]);
}

export async function renderVoice(ctx, def) {
  await Promise.all([loadCss('css/tx.css'), loadCss('css/vs.css')]);
  const flow = () => import('../vs/flow.js');
  const root = h('div', { class: 'tr vs', dataset: { ks: 'vs' }, style: def ? { '--g1': def.g[0], '--g2': def.g[1] } : null });
  const redraw = () => ctx.rerender && ctx.rerender(true);

  const tile = (cls, icon, title, sub, fn) => h('button', { class: 'tr-tile ' + cls, type: 'button', onClick: () => { sfx('tab'); fn(); } },
    h('span', { class: 'tr-tile-ic', html: ic(icon) }), h('b', null, title), h('small', null, sub));
  root.append(h('section', { class: 'tr-hero' },
    h('div', { class: 'tr-hero-top' },
      h('span', { class: 'tr-hero-badge', html: ic('wave') }),
      h('div', null, h('h2', null, t('vs_heroTitle'), ' ', h('em', { class: 'vs-beta' }, t('vs_beta'))), h('p', null, t('vs_heroSub')))),
    h('div', { class: 'tr-tiles' },
      tile('text', 'txt', t('vs_tileText'), t('vs_tileTextS'), async () => (await flow()).startVoiceJob('text', { onDone: redraw })),
      tile('voice', 'mic', t('vs_tileVoice'), t('vs_tileVoiceS'), async () => (await flow()).startVoiceJob('voice', { onDone: redraw })),
      tile('video', 'video', t('vs_tileVideo'), t('vs_tileVideoS'), async () => (await flow()).startVoiceJob('video', { onDone: redraw })))));

  // my voices
  const voices = listVoices();
  root.append(h('section', { class: 'vs-mine' },
    h('div', { class: 'tr-bar' }, h('h3', null, t('vs_myVoices')), h('span', { class: 'tr-count' }, String(voices.length))),
    h('div', { class: 'vs-vrow' },
      ...voices.map((v) => h('button', { class: 'vs-vchip', type: 'button', dataset: { voice: v.id }, onClick: async () => (await flow()).openVoices({ onChange: redraw }) },
        h('span', { class: 'vs-av', style: { '--vh': String(hue(v.id)) }, 'aria-hidden': 'true' }, initials(v.name)), h('b', { dir: 'auto' }, v.name))),
      h('button', { class: 'vs-vchip add', type: 'button', dataset: { act: 'new' }, onClick: async () => { const nv = await (await flow()).makeVoice(); if (nv) redraw(); } },
        h('span', { class: 'vs-av plus', html: ic('plus'), 'aria-hidden': 'true' }), h('b', null, voices.length ? t('vs_addVoice') : t('vs_addFirst')))),
    voices.length ? null : h('p', { class: 'tr-how-note' }, t('vs_noVoices'))));

  // what to expect (honest)
  root.append(h('section', { class: 'tr-how vs-expect' },
    h('h3', null, t('vs_expectTitle')),
    h('div', { class: 'vs-ex' }, h('span', { class: 'vs-ex-ic', html: ic('cloud') }), h('div', null, h('b', null, t('vs_eng_cloud')), h('small', null, t('vs_expectCloud')))),
    h('div', { class: 'vs-ex' }, h('span', { class: 'vs-ex-ic', html: ic('mobile') }), h('div', null, h('b', null, t('vs_eng_device')), h('small', null, t('vs_expectDevice')))),
    h('p', { class: 'tr-how-note' }, t('vs_expectNote'))));

  // everything made so far
  const items = visibleItems().filter((i) => i.vs && !i.vs.sample && i.vs.mode).sort((a, b) => (b.vs.at || 0) - (a.vs.at || 0));
  if (items.length) {
    root.append(h('div', { class: 'tr-bar' }, h('h3', null, t('vs_madeList')), h('span', { class: 'tr-count' }, String(items.length))),
      h('div', { class: 'tr-list' }, items.map((i) => card(i, ctx))));
  }
  return root;
}
