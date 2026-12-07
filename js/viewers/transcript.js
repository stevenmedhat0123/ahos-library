// The transcript viewer: the sound / video / photo and its text together.
//   - the sound plays with a "speech map" (a strip whose bars are where words are spoken: tap or drag it to jump), the text follows along,
//     and a tap on any line plays from there
//   - three tabs: Text · Summary · Key points (the summary has short / medium / long, keywords, and a better cloud summary when it is on)
//   - edit the text line by line, find a word, copy, and save it all as ONE file (.ahostx: text + sound together) or as text / subtitles
import { h, stripExt } from '../util.js';
import { ic } from '../icons.js';
import { t } from '../i18n.js';
import { state, getBlob, mediaUrl, updateItem, onChange } from '../store.js';
import { mountViewer, touchOpened } from './common.js';
import { actionSheet, confirmDialog, toast, progressCard } from '../ui.js';
import { copyText, exportBlob } from '../native.js';
import { renameItem, itemActions } from '../actions.js';
import { clock, segAt, textFromSegs, wordCount, makeSummary, toSrt, toVtt, toMarkdown } from '../tx/model.js';
import { packTx, packName } from '../tx/pack.js';
import { cloudInfo, cloudSummary } from '../tx/engines.js';

const SPEEDS = [1, 1.25, 1.5, 2, 0.75];
const BARS = 56;

/** Heights (0..1) of the speech map: how many words fall in each slice of the recording. */
export function speechMap(segs, dur, n = BARS) {
  const out = new Array(n).fill(0);
  if (!(dur > 0)) return out;
  for (const g of segs || []) {
    const w = (String(g.t).match(/\S+/g) || []).length;
    const a = Math.max(0, g.s), b = Math.max(a + 0.5, g.e > g.s ? g.e : a + 3);
    const i0 = Math.min(n - 1, Math.floor((a / dur) * n)), i1 = Math.min(n - 1, Math.max(i0, Math.floor(((b - 1e-6) / dur) * n)));
    for (let i = i0; i <= i1; i++) out[i] += w / (i1 - i0 + 1);
  }
  const mx = Math.max(...out, 1e-9);
  return out.map((v) => (v > 0 ? 0.22 + 0.78 * Math.sqrt(v / mx) : 0.1));
}

export async function openTranscript(id) {
  const item = state.items.get(id);
  if (!item || !item.tx) return;
  touchOpened(id);
  const kind = item.kind;                                         // audio | video | image
  const timed = kind !== 'image';
  let tx = item.tx;
  let tab = 'text', editing = false, query = '', followOn = true, lastTouch = 0, urlToFree = '';
  const V = mountViewer('trv', { onClose: () => { try { media && media.pause(); } catch { /* no media */ } if (urlToFree) URL.revokeObjectURL(urlToFree); unsub(); } });
  const root = V.el;
  const title = () => stripExt(state.items.get(id)?.name || item.name);
  const unsub = onChange(() => { if (!state.items.has(id)) { V.close(); return; } paintTop(); });

  /* ---------- top ---------- */
  const titleEl = h('div', { class: 'trv-title', dir: 'auto' });
  const metaEl = h('div', { class: 'trv-meta' });
  const paintTop = () => {
    titleEl.textContent = title();
    metaEl.textContent = [t('tx_src_' + tx.src), t('tx_words', { n: wordCount(tx.text) }), tx.dur ? clock(tx.dur) : '', t('tx_eng_' + tx.engine) === 'tx_eng_' + tx.engine ? '' : t('tx_eng_' + tx.engine)].filter(Boolean).join(' · ');
  };
  const top = h('div', { class: 'trv-top' },
    h('button', { class: 'vbtn', type: 'button', 'aria-label': t('back'), onClick: () => V.close(), html: ic('back', 'flip-rtl') }),
    h('button', { class: 'trv-head', type: 'button', 'aria-label': t('rename'), onClick: () => renameItem(id) }, titleEl, metaEl),
    h('button', { class: 'vbtn', type: 'button', 'aria-label': t('tx_export'), title: t('tx_export'), onClick: () => exportSheet(), html: ic('share') }),
    h('button', { class: 'vbtn', type: 'button', 'aria-label': t('more'), title: t('more'), onClick: () => moreSheet(), html: ic('more') }));

  /* ---------- the media ---------- */
  let media = null;
  const mediaBox = h('div', { class: 'trv-media ' + kind });
  const timeNow = h('span', { class: 'trv-tnow', dir: 'ltr' }, '0:00'), timeAll = h('span', { class: 'trv-tall', dir: 'ltr' }, clock(tx.dur || 0));
  const playBtn = h('button', { class: 'trv-play', type: 'button', 'aria-label': t('tx_play'), html: ic('play') });
  const mapBars = Array.from({ length: BARS }, () => h('i'));
  const map = h('div', { class: 'trv-map', role: 'slider', tabindex: '0', 'aria-label': t('tx_seek'), 'aria-valuemin': '0', 'aria-valuemax': String(Math.round(tx.dur || 0)), 'aria-valuenow': '0', dir: 'ltr' }, mapBars);
  const speedBtn = h('button', { class: 'trv-chip trv-speed', type: 'button', 'aria-label': t('tx_speed') }, '1×');
  const back10 = h('button', { class: 'trv-skip', type: 'button', 'aria-label': t('tx_back10'), html: ic('rew10') });
  const fwd10 = h('button', { class: 'trv-skip fwd', type: 'button', 'aria-label': t('tx_fwd10'), html: ic('fwd10') });
  const paintMap = () => {
    const hs = speechMap(tx.segs, tx.dur || (media && isFinite(media.duration) ? media.duration : 0));
    mapBars.forEach((b, i) => { b.style.height = Math.round(hs[i] * 100) + '%'; });
    timeAll.textContent = clock(tx.dur || (media && isFinite(media.duration) ? media.duration : 0));
  };

  if (kind === 'image') {
    const img = h('img', { class: 'trv-img', alt: title() });
    mediaBox.append(h('button', { class: 'trv-imgwrap', type: 'button', 'aria-label': t('tx_openPhoto'), onClick: async () => { const m = await import('./index.js'); m.openItem(id, [id]); } }, img));
    getBlob(id).then((b) => { if (b) { urlToFree = URL.createObjectURL(b); img.src = urlToFree; } });
  } else {
    media = document.createElement(kind === 'video' ? 'video' : 'audio');
    media.preload = 'metadata'; media.playsInline = true; media.className = 'trv-el';
    if (kind === 'video') mediaBox.append(h('div', { class: 'trv-vid' }, media));
    else mediaBox.append(h('div', { class: 'trv-aud' }, h('span', { class: 'trv-aud-ic', html: ic(tx.src === 'voice' ? 'mic' : 'wave') })));
    mediaBox.append(h('div', { class: 'trv-bar-wrap' }, map, h('div', { class: 'trv-times' }, timeNow, timeAll),
      h('div', { class: 'trv-ctl' }, speedBtn, back10, playBtn, fwd10, h('span', { class: 'trv-ctl-sp' }))));
    (async () => {
      const b = await getBlob(id); if (!b) return;
      const direct = await mediaUrl(id);
      urlToFree = direct ? '' : URL.createObjectURL(b);
      media.src = direct || urlToFree;
    })();
  }

  /* ---------- tabs ---------- */
  const tabs = ['text', 'summary', 'points'];
  const tabEls = tabs.map((k) => h('button', { class: 'trv-tab', type: 'button', role: 'tab', dataset: { tab: k }, onClick: () => { tab = k; editing = false; paint(); } }, t('tx_tab_' + k)));
  const tabBar = h('div', { class: 'trv-tabs', role: 'tablist' }, tabEls);
  const pane = h('div', { class: 'trv-pane', role: 'tabpanel' });
  const barBox = h('div', { class: 'trv-actions' });
  root.append(top, mediaBox, tabBar, pane, barBox);

  /* ---------- the Text tab ---------- */
  const rowEls = [];
  const norm = (s) => String(s).toLowerCase();
  const mark = (txt, q) => {
    if (!q) return document.createTextNode(txt);
    const out = document.createDocumentFragment(), low = norm(txt), ql = norm(q);
    let i = 0, at;
    while ((at = low.indexOf(ql, i)) >= 0) { out.append(txt.slice(i, at), h('mark', null, txt.slice(at, at + q.length))); i = at + q.length; }
    out.append(txt.slice(i));
    return out;
  };
  function paintText() {
    rowEls.length = 0;
    const find = h('input', { class: 'trv-find', type: 'search', value: query, placeholder: t('tx_find'), 'aria-label': t('tx_find'), dir: 'auto', onInput: (e) => { query = e.target.value.trim(); list(); } });
    const wrap = h('div', { class: 'trv-list', dir: 'auto' });
    const list = () => {
      rowEls.length = 0;
      const rows = [];
      tx.segs.forEach((g, i) => {
        if (query && !norm(g.t).includes(norm(query))) return;
        const row = editing
          ? h('div', { class: 'trv-seg edit', dataset: { i: String(i) } }, timed ? h('span', { class: 'trv-ts' }, clock(g.s)) : null,
            h('textarea', { class: 'trv-ta', rows: '2', dir: 'auto', 'aria-label': t('tx_edit'), onInput: (e) => { e.target.style.height = 'auto'; e.target.style.height = e.target.scrollHeight + 'px'; } }, g.t))
          : h('div', { class: 'trv-seg' + (timed ? ' timed' : ''), dataset: { i: String(i) }, role: timed ? 'button' : null, tabindex: timed ? '0' : null, onClick: () => { if (timed) playFrom(g.s); } },
            timed ? h('span', { class: 'trv-ts', dir: 'ltr' }, clock(g.s)) : null, h('p', { dir: 'auto' }, mark(g.t, query)));
        rows.push(row);
        rowEls[i] = row;
      });
      wrap.replaceChildren(...(rows.length ? rows : [h('p', { class: 'trv-empty' }, query ? t('tx_noResults') : t('tx_noText'))]));
      if (editing) requestAnimationFrame(() => wrap.querySelectorAll('.trv-ta').forEach((ta) => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; }));
    };
    list();
    pane.replaceChildren(editing ? h('p', { class: 'trv-hint' }, t('tx_editHint')) : h('div', { class: 'trv-findwrap' }, h('span', { html: ic('search') }), find), wrap);
  }

  /* ---------- the Summary and Key points tabs ---------- */
  const sum = () => tx.sum || (tx.sum = makeSummary(tx, 'medium'));
  function setLength(len) {
    const s = makeSummary(tx, len);
    tx = { ...tx, sum: s }; updateItem(id, { tx }, { silent: true });
    paint();
  }
  async function better() {
    const info = await cloudInfo();
    if (!info.ok || !info.ai) { toast(t('tx_betterNo')); return; }
    const card = progressCard(t('tx_betterBusy'));
    const len = sum().length || 'medium';
    const r = await cloudSummary(tx.text, tx.lang, len);
    card.done();
    if (!r) { toast(t('tx_betterFail')); return; }
    const local = makeSummary(tx, len);
    tx = { ...tx, sum: { ...local, summary: r.summary, points: r.points.length ? r.points : local.points, title: r.title || local.title, by: 'cloud' } };
    updateItem(id, { tx }, { silent: true });
    paint(); toast(t('tx_betterDone'));
  }
  function paintSummary() {
    const s = sum();
    const lens = h('div', { class: 'trv-lens', role: 'group', 'aria-label': t('tx_length') }, ['short', 'medium', 'long'].map((k) =>
      h('button', { class: 'trv-chip' + (s.length === k ? ' on' : ''), type: 'button', dataset: { len: k }, onClick: () => setLength(k) }, t('tx_len_' + k))));
    pane.replaceChildren(
      lens,
      s.summary ? h('div', { class: 'trv-sum' }, s.title ? h('h3', { dir: 'auto' }, s.title) : null, h('p', { class: 'trv-sum-tx', dir: 'auto' }, s.summary),
        h('div', { class: 'trv-sum-by' }, h('span', { html: ic(s.by === 'cloud' ? 'cloud' : 'mobile') }), t(s.by === 'cloud' ? 'tx_by_cloud' : 'tx_by_local'))) : h('p', { class: 'trv-empty' }, t('tx_noSum')),
      s.keywords && s.keywords.length ? h('div', { class: 'trv-kw' }, h('div', { class: 'trv-lab' }, t('tx_keywords')), h('div', { class: 'trv-kws' }, s.keywords.map((k) => h('span', { class: 'trv-kwc', dir: 'auto' }, k)))) : null,
      h('div', { class: 'trv-sum-act' },
        s.title && stripExt(item.name) !== s.title ? h('button', { class: 'btn ghost', type: 'button', onClick: () => useAsName(s.title) }, h('span', { html: ic('edit') }), t('tx_useName')) : null,
        h('button', { class: 'btn ghost', type: 'button', onClick: better }, h('span', { html: ic('bolt') }), t('tx_better')),
        h('button', { class: 'btn ghost', type: 'button', onClick: async () => { toast(t((await copyText(s.summary)) ? 'tx_copied' : 'tx_copyFail')); } }, h('span', { html: ic('copy') }), t('tx_copySum'))));
  }
  function useAsName(name) {
    const it = state.items.get(id); if (!it) return;
    const nm = name.replace(/[\\/:*?"<>|\n\r]+/g, ' ').trim().slice(0, 80);
    updateItem(id, { name: it.ext ? `${nm}.${it.ext}` : nm }); paintTop(); paint();
  }
  const pointSeg = (p) => { const key = norm(p).slice(0, 28); const i = tx.segs.findIndex((g) => norm(g.t).includes(key)); return i; };
  function paintPoints() {
    const s = sum();
    pane.replaceChildren(s.points && s.points.length
      ? h('ol', { class: 'trv-points' }, s.points.map((p, n) => {
        const i = timed ? pointSeg(p) : -1;
        return h('li', { class: 'trv-pt' + (i >= 0 ? ' jump' : ''), onClick: () => { if (i >= 0) { tab = 'text'; paint(); playFrom(tx.segs[i].s, false); const r = rowEls[i]; r && r.scrollIntoView({ block: 'center' }); } } },
          h('span', { class: 'trv-pn' }, String(n + 1)), h('p', { dir: 'auto' }, p), i >= 0 ? h('span', { class: 'trv-pt-ts', dir: 'ltr' }, clock(tx.segs[i].s)) : null);
      }))
      : h('p', { class: 'trv-empty' }, t('tx_noPoints')));
  }

  /* ---------- the bottom bar ---------- */
  function paintBar() {
    if (tab !== 'text') { barBox.hidden = true; return; }
    barBox.hidden = false;
    barBox.replaceChildren(...(editing
      ? [h('button', { class: 'btn ghost lg', type: 'button', onClick: () => { editing = false; paint(); } }, t('tx_discard')),
        h('button', { class: 'btn primary lg', type: 'button', onClick: saveEdit }, h('span', { html: ic('check') }), t('tx_save'))]
      : [h('button', { class: 'btn ghost lg', type: 'button', onClick: async () => { toast(t((await copyText(tx.text)) ? 'tx_copied' : 'tx_copyFail')); } }, h('span', { html: ic('copy') }), t('tx_copy')),
        h('button', { class: 'btn ghost lg', type: 'button', onClick: () => { editing = true; query = ''; paint(); } }, h('span', { html: ic('edit') }), t('tx_edit'))]));
  }
  function saveEdit() {
    const tas = [...pane.querySelectorAll('.trv-seg.edit')];
    const segs = [];
    for (const row of tas) {
      const i = Number(row.dataset.i), g = tx.segs[i], v = row.querySelector('textarea').value.replace(/\s+/g, ' ').trim();
      if (v) segs.push({ ...g, t: v });
    }
    const next = { ...tx, segs, text: textFromSegs(segs) };
    next.sum = next.text ? { ...makeSummary(next, (tx.sum && tx.sum.length) || 'medium') } : null;
    tx = next; updateItem(id, { tx }); editing = false; paint(); paintTop(); paintMap(); toast(t('tx_saved'));
  }

  /* ---------- playing ---------- */
  function playFrom(sec, play = true) {
    if (!media) return;
    followOn = true;
    try { media.currentTime = Math.max(0, sec); if (play) media.play().catch(() => {}); } catch { /* not ready */ }
  }
  let nowI = -1;
  const onTime = () => {
    if (!media) return;
    const d = isFinite(media.duration) && media.duration > 0 ? media.duration : tx.dur || 0, c = media.currentTime || 0;
    timeNow.textContent = clock(c);
    if (d) {
      const f = c / d, upto = Math.floor(f * BARS);
      mapBars.forEach((b, i) => b.classList.toggle('past', i < upto));
      map.setAttribute('aria-valuenow', String(Math.round(c)));
    }
    const i = segAt(tx.segs, c);
    if (i !== nowI) {
      if (rowEls[nowI]) rowEls[nowI].classList.remove('now');
      nowI = i;
      const r = rowEls[i];
      if (r && !editing) {
        r.classList.add('now');
        if (followOn && tab === 'text' && !media.paused && Date.now() - lastTouch > 3500) r.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }
  };
  if (media) {
    media.addEventListener('timeupdate', onTime);
    media.addEventListener('loadedmetadata', () => { paintMap(); onTime(); });
    media.addEventListener('play', () => { playBtn.innerHTML = ic('pause'); playBtn.setAttribute('aria-label', t('tx_pause')); root.classList.add('playing'); });
    media.addEventListener('pause', () => { playBtn.innerHTML = ic('play'); playBtn.setAttribute('aria-label', t('tx_play')); root.classList.remove('playing'); });
    media.addEventListener('ended', () => { playBtn.innerHTML = ic('play'); root.classList.remove('playing'); });
    playBtn.addEventListener('click', () => { if (media.paused) media.play().catch(() => {}); else media.pause(); });
    back10.addEventListener('click', () => { media.currentTime = Math.max(0, media.currentTime - 10); });
    fwd10.addEventListener('click', () => { media.currentTime = Math.min(media.duration || 1e9, media.currentTime + 10); });
    let sp = 0;
    speedBtn.addEventListener('click', () => { sp = (sp + 1) % SPEEDS.length; media.playbackRate = SPEEDS[sp]; speedBtn.textContent = SPEEDS[sp] + '×'; });
    if (kind === 'video') media.addEventListener('click', () => { if (media.paused) media.play().catch(() => {}); else media.pause(); });
    // the speech map is a seek bar
    let seeking = false;
    const seekTo = (e) => { const r = map.getBoundingClientRect(), f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), d = isFinite(media.duration) && media.duration > 0 ? media.duration : tx.dur || 0; if (d) { media.currentTime = f * d; onTime(); } };
    map.addEventListener('pointerdown', (e) => { seeking = true; try { map.setPointerCapture(e.pointerId); } catch { /* ignore */ } seekTo(e); });
    map.addEventListener('pointermove', (e) => { if (seeking) seekTo(e); });
    const stopSeek = () => { seeking = false; };
    map.addEventListener('pointerup', stopSeek); map.addEventListener('pointercancel', stopSeek);
    map.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight') media.currentTime += 5; else if (e.key === 'ArrowLeft') media.currentTime -= 5; else if (e.key === ' ') { e.preventDefault(); playBtn.click(); } });
  }
  pane.addEventListener('wheel', () => { lastTouch = Date.now(); }, { passive: true });
  pane.addEventListener('touchstart', () => { lastTouch = Date.now(); }, { passive: true });
  pane.addEventListener('scroll', () => { lastTouch = lastTouch; }, { passive: true });

  /* ---------- menus ---------- */
  function exportSheet() {
    const it = state.items.get(id);
    const nm = title();
    const save = async (file, blob) => {
      const card = progressCard(t('tx_exporting'));
      try { await exportBlob(file, blob, (f) => card.update(Math.round(f * 100) + '%', f)); } catch (e) { console.warn(e); toast(t('exportFailed')); } finally { card.done(); }
    };
    const labels = { summary: t('tx_tab_summary'), points: t('tx_tab_points'), text: t('tx_full') };
    actionSheet(t('tx_export'), [
      { icon: 'share', label: t('tx_expOne'), hint: t('tx_expOneS'), onClick: async () => { const b = await getBlob(id); if (!b) { toast(t('fileMissing')); return; } await save(packName(it.name), packTx({ name: it.name, kind: it.kind, ext: it.ext, mime: it.mime }, tx, new Blob([b], { type: it.mime || b.type }))); } },
      { icon: 'txt', label: t('tx_expTxt'), onClick: () => save(`${nm}.txt`, new Blob([`${nm}\n\n${tx.text}\n`], { type: 'text/plain' })) },
      { icon: 'list', label: t('tx_expMd'), hint: t('tx_expMdS'), onClick: () => save(`${nm}.md`, new Blob([toMarkdown(nm, tx, labels)], { type: 'text/markdown' })) },
      timed ? { icon: 'cc', label: t('tx_expSrt'), onClick: () => save(`${nm}.srt`, new Blob([toSrt(tx.segs)], { type: 'application/x-subrip' })) } : null,
      timed ? { icon: 'cc', label: t('tx_expVtt'), onClick: () => save(`${nm}.vtt`, new Blob([toVtt(tx.segs)], { type: 'text/vtt' })) } : null,
      { icon: 'copy', label: t('tx_copyText'), onClick: async () => { toast(t((await copyText(tx.text)) ? 'tx_copied' : 'tx_copyFail')); } },
    ]);
  }
  function moreSheet() {
    actionSheet(title(), [
      { icon: 'edit', label: t('rename'), onClick: () => renameItem(id) },
      { icon: 'refresh', label: t('tx_redo'), hint: t('tx_redoS'), onClick: async () => { const m = await import('../tx/flow.js'); m.beginTranscription({ id, onDone: () => { tx = state.items.get(id).tx; paint(); paintTop(); paintMap(); } }); } },
      { icon: 'play', label: t('tx_openPlayer'), onClick: async () => { const m = await import('./index.js'); m.openItem(id, [id]); } },
      { icon: 'info', label: t('details'), onClick: () => itemActions(id, { afterDelete: () => V.close() }) },
      { icon: 'trash', label: t('tx_remove'), danger: true, onClick: async () => {
        if (!(await confirmDialog({ title: t('tx_remove'), message: t('tx_removeQ'), ok: t('tx_removeOk'), danger: true }))) return;
        updateItem(id, { tx: null }); V.close(); toast(t('tx_removed'));
      } },
    ]);
  }

  /* ---------- paint ---------- */
  function paint() {
    root.dataset.tab = tab; root.classList.toggle('editing', editing);
    tabEls.forEach((el) => { const on = el.dataset.tab === tab; el.classList.toggle('on', on); el.setAttribute('aria-selected', String(on)); });
    if (tab === 'text') paintText(); else if (tab === 'summary') paintSummary(); else paintPoints();
    paintBar();
    nowI = -1; if (media) onTime();
  }
  paintTop(); paintMap(); paint();
  return V;
}

