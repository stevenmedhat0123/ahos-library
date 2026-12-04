// PDF reader: continuous scroll, lazy page rendering, pinch / button zoom, night mode, outline, resume.
import { h, clamp, debounce, stripExt, canvasToBlob } from '../util.js';
import { ic } from '../icons.js';
import { t } from '../i18n.js';
import { state, getBlob, setSetting, trashItems } from '../store.js';
import { toast, openSheet, promptDialog, actionSheet, confirmDialog, progressCard } from '../ui.js';
import { importFiles } from '../import.js';
import { mountViewer, touchOpened, saveProgress, barBtn } from './common.js';
import { loadPdfjs, pdfParams } from '../pdf-loader.js';
import { itemActions } from '../actions.js';
import { marksSheet } from '../marks.js';
import { createFlipBook } from './flipbook.js';
import { viewSheet, validView } from './bookviews.js';
import { createBookInk } from './bookink.js';
import { startBookCut, cutToBoard } from './bookcut.js';
import { createHd } from './hdlayer.js';

export async function openPdf(id) {
  const item = state.items.get(id);
  if (!item) return;
  touchOpened(id);

  let doc = null, task = null;
  let zoom = 1;
  let curPage = 1;
  const sizes = new Map(); // page -> [w,h] at scale 1
  const pageEls = [];
  const rendered = new Map(); // n -> {task}
  const visible = new Set();
  let io = null;
  let destroyed = false;
  let book = null, bookOn = false, ink = null, writeOn = false;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  const V = mountViewer('pdfv', { onClose: cleanup });
  const root = V.el;
  const scroller = h('div', { class: 'pdf-scroll' + (state.settings.pdfNight ? ' night' : '') });
  const pagesBox = h('div', { class: 'pdf-pages' });
  scroller.append(pagesBox);
  const loader = h('div', { class: 'viewer-loading' }, h('div', { class: 'spinner' }), h('span', null, t('opening')));
  const pill = h('button', { class: 'pdf-pill', onClick: () => gotoDialog() }, '–');
  const slider = h('input', { class: 'pdf-slider', type: 'range', min: 1, max: 1, value: 1, 'aria-label': t('page'), dir: 'ltr' });
  const nightBtn = barBtn('moon', t('nightMode'), () => { scroller.classList.toggle('night'); const on = scroller.classList.contains('night'); setSetting('pdfNight', on); nightBtn.classList.toggle('on', on); book?.setNight(on); });
  const bookBtn = barBtn('bookOpen', t('pdfBookMode'), () => setBookMode(!bookOn));
  nightBtn.classList.toggle('on', !!state.settings.pdfNight);
  const zoomOutBtn = barBtn('zoomOut', t('zoomOut'), () => (book ? book.zoomBy(1 / 1.4) : setZoom(zoom / 1.25)), 'zbtn'), zoomInBtn = barBtn('zoomIn', t('zoomIn'), () => (book ? book.zoomBy(1.4) : setZoom(zoom * 1.25)), 'zbtn');
  const lensBtn = barBtn('lens', t('lens_title'), () => toggleLens(), 'rv-lens');
  const top = h('div', { class: 'rv-top' },
    h('button', { class: 'vbtn', 'aria-label': t('back'), onClick: () => V.close(), html: ic('back', 'flip-rtl') }),
    h('div', { class: 'rv-title', dir: 'auto' }, item.meta?.title || item.name.replace(/\.pdf$/i, '')),
    bookBtn, barBtn('toc', t('outline'), () => outlineSheet()), nightBtn,
    barBtn('scissors', t('bk_cut'), () => startCut(), 'rv-cut'),
    barBtn('bdPen', t('bd_drawOnPdf'), () => drawOnPdf()),
    zoomOutBtn, zoomInBtn,
    barBtn('more', t('more'), () => itemActions(id, { afterDelete: () => V.close() })));
  async function drawOnPdf() {
    try {
      await ink?.flush();                                         // what was written in the book is in the board before the board opens
      const { openOrCreatePdfBoard } = await import('../board/io.js');
      const bid = await openOrCreatePdfBoard(item);
      await (await import('./board.js')).openBoard(bid);
      if (ink) {                                                  // back from the board: its writing shows in the book too
        const iv = setInterval(async () => {
          if (destroyed || !ink) { clearInterval(iv); return; }
          if (document.querySelector('.viewer.bdv')) return;
          clearInterval(iv);
          if (await ink.fresh()) book?.refreshAll();
        }, 500);
      }
    } catch (e) { console.error(e); toast(t('bd_failed')); }
  }
  /* ---------- cut a piece out of the book ---------- */
  let cut = null;
  /** where every page that is on show lies on the screen right now (the book's two pages, or the scrolled pages) */
  function pagesOnScreen() {
    const out = [];
    if (bookOn && book) {
      const ratio = vp1.width / vp1.height;
      for (const pg of bookHost.querySelectorAll('.fb-pg')) {
        const n = parseInt(String(pg.dataset.n || '0'), 10);
        if (pg.classList.contains('none') || !n || n > N) continue;
        const r = pg.getBoundingClientRect(), [w, hh] = sizeOf(n), a = w / hh;
        const fw = a >= ratio ? 1 : a / ratio, fh = a >= ratio ? ratio / a : 1;       // the page sits inside the book's frame (same rule as the writing layer)
        out.push({ n, x: r.left + ((1 - fw) / 2) * r.width, y: r.top + ((1 - fh) / 2) * r.height, w: fw * r.width, h: fh * r.height });
      }
    } else {
      for (const el of pageEls) {
        const r = el.getBoundingClientRect();
        if (r.bottom < 0 || r.top > innerHeight || r.width < 4) continue;
        out.push({ n: Number(el.dataset.page), x: r.left, y: r.top, w: r.width, h: r.height });
      }
    }
    return out;
  }
  async function startCut() {
    if (cut?.on || destroyed) return;
    if (writeOn) setWrite(false);
    // a tilted view cannot be measured like a flat page: the book stands up flat while the area is placed, then goes back to the view it had
    const view = (bookHost.querySelector('.fb')?.className.match(/\bbv-(\w+)/) || [])[1] || bs.view;
    const flat = bookOn && book && view !== 'classic';
    if (flat) { book.setView('classic'); await new Promise((r) => setTimeout(r, 700)); if (destroyed || !book) return; }
    const back = () => { if (flat && book && !destroyed) book.setView(view); };
    cut = startBookCut({
      host: root, pages: pagesOnScreen,
      onCancel: back,
      onTake: async (list) => {
        back();
        const toBoard = async () => {
          try {
            const base = item.meta?.title || stripExt(item.name);
            const bid = await cutToBoard({ item, list, sizeOf, title: `${base} · ${t('bk_pieceSuffix')}` });
            await (await import('./board.js')).openBoard(bid);
            toast(t('bk_cutDone'), { ms: 4200 });
          } catch (e) { console.error(e); toast(t('bd_failed')); }
        };
        const translate = async () => {
          try { (await import('../tx/transflow.js')).openTranslateSheet({ blob: await regionBlob(list) }); } catch (e) { console.error(e); toast(t('bd_failed')); }
        };
        actionSheet(t('bk_cutWhat'), [
          { icon: 'globe', label: t('trn_cutTranslate'), hint: t('trn_cutTranslateS'), onClick: translate },
          { icon: 'bdPen', label: t('bk_cutToBoard'), hint: t('bk_cutToBoardS'), onClick: toBoard },
        ]);
      },
    });
  }
  const markBtn = barBtn('bookmark', t('bookmarks'), () => marksSheet(item, { getHere: () => ({ pos: curPage }), onGo: (m) => goto(Number(m.pos) || 1) }));
  const bottom = h('div', { class: 'rv-bot', dir: 'ltr' }, markBtn, slider, pill, lensBtn);       // (the top bar is already full on a phone)
  const bookHost = h('div', { class: 'pdf-book' });
  const focusBtns = ['left', 'both', 'right'].map((f) => h('button', { class: 'fbc-b' + (f === 'both' ? ' on' : ''), type: 'button', 'aria-label': t('pbFocus_' + f), title: t('pbFocus_' + f), dataset: { f }, html: ic(f === 'left' ? 'focusL' : f === 'right' ? 'focusR' : 'focusB'), onClick: () => setFocus(f) }));
  const fitBtn = h('button', { class: 'fbc-b fbc-fit', type: 'button', hidden: true, 'aria-label': t('bi_fit'), title: t('bi_fit'), html: ic('fit'), onClick: () => book?.resetZoom() });
  const zoomBtn = h('button', { class: 'fbc-b fbc-zoom', type: 'button', 'aria-label': t('zoomIn'), title: t('zoomIn'), html: ic('zoomIn'), onClick: () => book?.zoomBy(1.6) });
  const lensBtn2 = h('button', { class: 'fbc-b fbc-lens', type: 'button', 'aria-label': t('lens_title'), title: t('lens_title'), html: ic('lens'), onClick: () => toggleLens() });
  const cutBtn = h('button', { class: 'fbc-b fbc-cut', type: 'button', 'aria-label': t('bk_cut'), title: t('bk_cut'), html: ic('scissors'), onClick: () => startCut() });
  const writeBtn = h('button', { class: 'fbc-b fbc-write', type: 'button', 'aria-label': t('bi_write'), title: t('bi_write'), html: ic('bdPen'), onClick: () => setWrite(!writeOn) });
  const bookCtl = h('div', { class: 'pdf-bookctl', dir: 'ltr' }, focusBtns, h('button', { class: 'fbc-b', type: 'button', 'aria-label': t('bv_title'), title: t('bv_title'), html: ic('bookView'), onClick: () => pickView() }), h('button', { class: 'fbc-b', type: 'button', 'aria-label': t('pdfBookOpts'), title: t('pdfBookOpts'), html: ic('settings'), onClick: () => bookOptions() }), lensBtn2, zoomBtn, fitBtn, cutBtn);
  // The tools: what a finger does on the book. Flip turns pages (swipe / tap). Zoom moves and enlarges and never turns a page by accident. Write draws.
  // Rotate turns the book round (drag, or twist two fingers) and leans it back. One tap on the rail switches between them.
  const TOOLS = [['flip', 'bookOpen'], ['zoom', 'zoomIn'], ['write', 'bdPen'], ['rotate', 'rotate']];
  const toolBtns = TOOLS.map(([id, icon]) => h('button', { class: 'bt-b' + (id === 'flip' ? ' on' : ''), type: 'button', role: 'radio', 'aria-checked': String(id === 'flip'), 'aria-label': t('bt_' + id), title: t('bt_' + id), dataset: { tool: id }, onClick: () => setTool(id) },
    h('span', { html: ic(icon) }), h('small', null, t('bt_' + id + 'S'))));
  const turnBtn = (key, icon, fn) => h('button', { class: 'bt-b bt-q', type: 'button', hidden: true, 'aria-label': t(key), title: t(key), dataset: { turn: key }, onClick: fn }, h('span', { html: ic(icon) }), h('small', null, t(key + 'S')));
  const turnL = turnBtn('bt_turnL', 'undo', () => book?.rotateBy(-90)), turnR = turnBtn('bt_turnR', 'redo', () => book?.rotateBy(90)), turnZ = turnBtn('bt_turnZ', 'fit', () => book?.resetRotation());
  const lockBtn = h('button', { class: 'bt-b bt-x', type: 'button', 'aria-pressed': 'false', 'aria-label': t('bt_lock'), title: t('bt_lock'), dataset: { act: 'lock' }, onClick: () => book?.setLock(!book.locked) }, h('span', { html: ic('lock') }), h('small', null, t('bt_lockS')));
  const readBtn = h('button', { class: 'bt-b bt-x', type: 'button', 'aria-pressed': 'false', 'aria-label': t('rd_read'), title: t('rd_read'), dataset: { act: 'read' }, onClick: () => readAloud() }, h('span', { html: ic('speaker') }), h('small', null, t('rd_readS')));
  const saveBtn = h('button', { class: 'bt-b bt-x', type: 'button', 'aria-label': t('ed_title'), title: t('ed_title'), dataset: { act: 'saveink' }, onClick: () => saveWithInk() }, h('span', { html: ic('download') }), h('small', null, t('ed_saveS')));
  const toolRail = h('div', { class: 'pdf-tools', role: 'radiogroup', 'aria-label': t('bt_title'), dir: 'ltr' }, toolBtns, turnL, turnR, turnZ, lockBtn, readBtn, saveBtn);
  root.append(scroller, bookHost, bookCtl, toolRail, top, bottom, loader);

  // tap toggles chrome
  let tapStart = 0, tx0 = 0, ty0 = 0;
  scroller.addEventListener('pointerdown', (e) => { tapStart = performance.now(); tx0 = e.clientX; ty0 = e.clientY; });
  scroller.addEventListener('pointerup', (e) => { if (performance.now() - tapStart < 250 && Math.hypot(e.clientX - tx0, e.clientY - ty0) < 8) root.classList.toggle('chrome-off'); });

  try {
    const blob = await getBlob(id);
    if (!blob) throw new Error(t('fileMissing'));
    const pdfjs = await loadPdfjs();
    task = pdfjs.getDocument(pdfParams(new Uint8Array(await blob.arrayBuffer())));
    task.onPassword = (update, reason) => {
      promptDialog({ title: reason === 2 ? t('wrongPassword') : t('pdfPassword'), type: 'password', ok: t('open') }).then((p) => { if (p) update(p); else V.close(); });
    };
    doc = await task.promise;
  } catch (e) {
    console.warn(e);
    if (!destroyed) { loader.replaceChildren(h('div', { class: 've-ic', html: ic('info') }), h('p', null, t('cannotOpenPdf')), h('button', { class: 'btn ghost', onClick: () => V.close() }, t('back'))); }
    return;
  }
  if (destroyed) { try { task.destroy(); } catch { /* ignore */ } return; }

  const first = await doc.getPage(1);
  const vp1 = first.getViewport({ scale: 1 });
  sizes.set(1, [vp1.width, vp1.height]);
  const N = doc.numPages;
  slider.max = N;

  const PAD = 12;
  const baseScale = () => Math.max(0.2, (scroller.clientWidth - PAD * 2) / vp1.width);
  const sizeOf = (n) => sizes.get(n) || sizes.get(1);
  /** The cut pieces as one picture (pages drawn sharp, each cropped to the area, stacked top to bottom) for reading its text. */
  async function regionBlob(list) {
    const parts = [];
    for (const p of list) {
      const page = await doc.getPage(p.n);
      const base = page.getViewport({ scale: 1 });
      const sc = Math.min(4, Math.max(1.5, 1900 / (base.width * Math.max(0.2, p.f[2] - p.f[0]))));
      const vp = page.getViewport({ scale: sc });
      const full = document.createElement('canvas'); full.width = Math.ceil(vp.width); full.height = Math.ceil(vp.height);
      await page.render({ canvasContext: full.getContext('2d'), viewport: vp }).promise;
      const sx = Math.floor(p.f[0] * full.width), sy = Math.floor(p.f[1] * full.height), sw = Math.max(1, Math.floor((p.f[2] - p.f[0]) * full.width)), sh = Math.max(1, Math.floor((p.f[3] - p.f[1]) * full.height));
      const c = document.createElement('canvas'); c.width = sw; c.height = sh;
      c.getContext('2d').drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh);
      parts.push(c);
    }
    const W = Math.max(...parts.map((c) => c.width)), H = parts.reduce((a, c) => a + c.height + 12, 0);
    const out = document.createElement('canvas'); out.width = W; out.height = H;
    const g = out.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
    let y = 0; for (const c of parts) { g.drawImage(c, 0, y); y += c.height + 12; }
    return canvasToBlob(out, 'image/png');
  }

  function layout() {
    const s = baseScale() * zoom;
    const maxW = Math.max(...[...sizes.values()].map((x) => x[0]));
    pagesBox.style.width = Math.max(scroller.clientWidth, Math.ceil(maxW * s + PAD * 2)) + 'px';
    pageEls.forEach((el, i) => {
      const [w, hh] = sizeOf(i + 1);
      el.style.width = Math.round(w * s) + 'px';
      el.style.height = Math.round(hh * s) + 'px';
    });
  }

  for (let n = 1; n <= N; n++) {
    const el = h('div', { class: 'pdf-page', dataset: { page: n } });
    pageEls.push(el); pagesBox.append(el);
  }
  layout();

  io = new IntersectionObserver((entries) => {
    for (const en of entries) {
      const n = Number(en.target.dataset.page);
      if (en.isIntersecting) { visible.add(n); renderPage(n); } else visible.delete(n);
    }
    evict();
  }, { root: scroller, rootMargin: '120% 0px' });
  pageEls.forEach((el) => io.observe(el));

  async function renderPage(n) {
    const el = pageEls[n - 1];
    const scale = baseScale() * zoom;
    const key = scale.toFixed(3);
    if (el.dataset.key === key && (rendered.has(n) || el.firstChild)) return;
    rendered.get(n)?.task?.cancel();
    try {
      const page = await doc.getPage(n);
      if (destroyed) return;
      const vp = page.getViewport({ scale });
      if (!sizes.has(n)) { sizes.set(n, [vp.width / scale, vp.height / scale]); }
      el.style.width = Math.round(vp.width) + 'px'; el.style.height = Math.round(vp.height) + 'px';
      const canvas = document.createElement('canvas');
      // a page enlarged a lot is drawn a little softer as a whole (a canvas of tens of millions of pixels is refused by phones); the sharp layer adds the detail where it is looked at
      const eff = Math.max(0.5, Math.min(dpr, Math.sqrt(6e6 / Math.max(1, vp.width * vp.height))));
      canvas.width = Math.floor(vp.width * eff); canvas.height = Math.floor(vp.height * eff);
      canvas.style.width = '100%'; canvas.style.height = '100%';
      const rt = page.render({ canvasContext: canvas.getContext('2d'), viewport: page.getViewport({ scale: scale * eff }) });
      rendered.set(n, { task: rt });
      await rt.promise;
      if (destroyed) return;
      el.replaceChildren(canvas);
      el.dataset.key = key;
      el.classList.add('ready');
      hdSoon(160);
    } catch (e) {
      if (e && e.name === 'RenderingCancelledException') return;
      console.warn('render page', n, e);
    }
  }

  function evict() {
    if (rendered.size <= 9) return;
    const far = [...rendered.keys()].filter((n) => !visible.has(n)).sort((a, b) => Math.abs(b - curPage) - Math.abs(a - curPage));
    while (rendered.size > 9 && far.length) {
      const n = far.shift();
      rendered.get(n)?.task?.cancel(); rendered.delete(n);
      const el = pageEls[n - 1];
      el.replaceChildren(); delete el.dataset.key; el.classList.remove('ready');
    }
  }

  /* ---------- current page + progress ---------- */
  const persist = debounce(() => {
    const off = bookOn ? 0 : pageFraction();
    saveProgress(id, ((curPage - 1) + off) / Math.max(1, N), { p: curPage, off });
  }, 900);
  function pageFraction() {
    const el = pageEls[curPage - 1];
    return el ? clamp((scroller.scrollTop - el.offsetTop + PAD) / Math.max(1, el.offsetHeight), 0, 1) : 0;
  }
  function updateCurrent() {
    // the page under 40 % of the screen height, found by position (pages are stacked in order, so a binary search is enough);
    // it must not depend on which pages the observer has reported yet, or after a far jump the number shown lags one jump behind
    const mid = scroller.scrollTop + scroller.clientHeight * 0.4;
    let lo = 0, hi = pageEls.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (pageEls[m].offsetTop <= mid) lo = m; else hi = m - 1; }
    const best = lo + 1;
    if (best !== curPage) curPage = best;
    pill.textContent = `${curPage} / ${N}`;
    slider.value = curPage;
    persist();
  }
  let ticking = false;
  scroller.addEventListener('scroll', () => { hdSoon(220); lens?.refresh(); if (ticking) return; ticking = true; requestAnimationFrame(() => { ticking = false; updateCurrent(); }); }, { passive: true });
  slider.addEventListener('input', () => { pill.textContent = `${slider.value} / ${N}`; });
  slider.addEventListener('change', () => goto(Number(slider.value)));
  slider.addEventListener('keydown', (e) => { if (bookOn && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) e.stopPropagation(); });

  function goto(n, off = 0) {
    n = clamp(n, 1, N);
    if (bookOn) { book?.goto(n, true); return; }
    const el = pageEls[n - 1];
    scroller.scrollTop = el.offsetTop - PAD + off * el.offsetHeight;
    curPage = n; updateCurrent();
  }
  async function gotoDialog() {
    const v = await promptDialog({ title: t('goToPage'), message: `1 – ${N}`, type: 'number', inputmode: 'numeric', value: String(curPage), ok: t('go') });
    const n = parseInt(v, 10);
    if (n) goto(n);
  }

  /* ---------- zoom ---------- */
  function setZoom(z, focus) {
    z = clamp(z, 0.6, 5);
    if (Math.abs(z - zoom) < 0.01) return;
    const cx = focus?.x ?? scroller.clientWidth / 2, cy = focus?.y ?? scroller.clientHeight / 2;
    const oldH = scroller.scrollHeight, oldW = scroller.scrollWidth;
    const ry = (scroller.scrollTop + cy) / oldH, rx = (scroller.scrollLeft + cx) / oldW;
    zoom = z;
    layout();
    scroller.scrollTop = ry * scroller.scrollHeight - cy;
    scroller.scrollLeft = rx * scroller.scrollWidth - cx;
    visible.forEach((n) => renderPage(n));
    updateCurrent(); hdSoon(300); lens?.refresh();
  }
  // pinch (touch events so we can keep scrolling natively with one finger)
  let pz = null;
  const dist = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  scroller.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {
      const r = scroller.getBoundingClientRect();
      pz = { d: dist(e.touches[0], e.touches[1]), z: zoom, x: (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left, y: (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top, f: 1 };
    }
  }, { passive: true });
  scroller.addEventListener('touchmove', (e) => {
    if (pz && e.touches.length === 2) {
      if (e.cancelable) e.preventDefault();
      pz.f = dist(e.touches[0], e.touches[1]) / pz.d;
      pagesBox.style.transformOrigin = `${scroller.scrollLeft + pz.x}px ${scroller.scrollTop + pz.y}px`;
      pagesBox.style.transform = `scale(${clamp(pz.z * pz.f, 0.6, 5) / pz.z})`;
    }
  }, { passive: false });
  scroller.addEventListener('touchend', () => {
    if (pz) {
      const p = pz; pz = null;
      pagesBox.style.transform = ''; pagesBox.style.transformOrigin = '';
      setZoom(p.z * p.f, { x: p.x, y: p.y });
    }
  });
  scroller.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const r = scroller.getBoundingClientRect();
    setZoom(zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), { x: e.clientX - r.left, y: e.clientY - r.top });
  }, { passive: false });

  let rz;
  const onResize = () => { clearTimeout(rz); rz = setTimeout(() => { layout(); visible.forEach((n) => renderPage(n)); hdSoon(300); lens?.refresh(); }, 150); };
  window.addEventListener('resize', onResize);

  /* ---------- outline ---------- */
  async function resolveDest(dest) {
    try {
      const d = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
      if (!d) return null;
      const ref = d[0];
      return typeof ref === 'object' ? (await doc.getPageIndex(ref)) + 1 : ref + 1;
    } catch { return null; }
  }
  async function outlineSheet() {
    const out = await doc.getOutline().catch(() => null);
    if (!out || !out.length) { toast(t('noOutline')); return; }
    const s = openSheet({ title: t('outline'), tall: true });
    const walk = (nodes, lvl) => nodes.forEach((n) => {
      s.body.append(h('button', { class: 'toc-row', style: { paddingInlineStart: 16 + lvl * 16 + 'px' }, dir: 'auto', onClick: async () => { const p = await resolveDest(n.dest); s.close(); if (p) setTimeout(() => goto(p), 80); } }, n.title));
      if (n.items?.length) walk(n.items, lvl + 1);
    });
    walk(out, 0);
  }

  /* ---------- flip-book mode ---------- */
  const bs = { mode: state.settings.pdfBookMode === 'single' ? 'single' : 'spread', rtl: !!state.settings.pdfBookRtl, cover: state.settings.pdfBookCover !== false, view: validView(state.settings.pdfBookView), jump: state.settings.pdfJump === 'fan' ? 'fan' : 'instant' };
  function pickView() { if (book) viewSheet({ current: bs.view, onPick: (v) => { bs.view = v; setSetting('pdfBookView', v); book?.setView(v); } }); }
  const baseCache = new Map();                                   // the plain PDF pictures: writing on a page redraws only the ink, not the PDF
  async function getBase(n, w) {
    const k = n + ':' + w;
    if (baseCache.has(k)) { const v = baseCache.get(k); baseCache.delete(k); baseCache.set(k, v); return v; }
    const page = await doc.getPage(n);
    const v1 = page.getViewport({ scale: 1 });
    sizes.set(n, [v1.width, v1.height]);
    const vp = page.getViewport({ scale: w / v1.width });
    const cv = document.createElement('canvas'); cv.width = Math.max(1, Math.round(vp.width)); cv.height = Math.max(1, Math.round(vp.height));
    await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
    if (!destroyed) { baseCache.set(k, cv); while (baseCache.size > 3) baseCache.delete(baseCache.keys().next().value); }
    return cv;
  }
  async function getBitmap(n, w) {
    const base = await getBase(n, w);
    if (!ink) return base;
    await ink.ready;
    if (!ink || !ink.hasInk(n)) return base;
    const cv = document.createElement('canvas'); cv.width = base.width; cv.height = base.height;
    const c = cv.getContext('2d'); c.drawImage(base, 0, 0);
    ink.paintInk(c, n, cv.width);
    return cv;
  }
  /* ---------- the part of a page that is on the screen, drawn again as sharp as the screen can show (book and scroll view) ---------- */
  const regionTasks = new Map();                                 // page -> the drawing in progress (a newer wish for the same page replaces it)
  async function getRegion(n, box, full, bookPaper) {
    const page = await doc.getPage(n);
    const v1 = page.getViewport({ scale: 1 });
    sizes.set(n, [v1.width, v1.height]);
    const k = full / v1.width, x0 = box.u0 * v1.width * k, y0 = box.v0 * v1.height * k;
    const w = Math.max(1, Math.round((box.u1 - box.u0) * v1.width * k)), hh = Math.max(1, Math.round((box.v1 - box.v0) * v1.height * k));
    const cv = document.createElement('canvas'); cv.width = w; cv.height = hh;
    const c = cv.getContext('2d');
    c.fillStyle = bookPaper ? '#fbfaf6' : '#fff'; c.fillRect(0, 0, w, hh);
    regionTasks.get(n)?.cancel();
    const rt = page.render({ canvasContext: c, viewport: page.getViewport({ scale: k, offsetX: -x0, offsetY: -y0 }) });
    regionTasks.set(n, rt);
    try { await rt.promise; } catch (e) { if (e && e.name === 'RenderingCancelledException') return null; throw e; }
    if (regionTasks.get(n) === rt) regionTasks.delete(n);
    if (bookPaper && ink && ink.hasInk(n)) ink.paintInk(c, n, v1.width * k, -x0, -y0);
    if (bookPaper && scroller.classList.contains('night')) nightBake(c, w, hh);
    return cv;
  }
  const nightBake = (c, w, hh) => { c.globalCompositeOperation = 'difference'; c.fillStyle = '#fff'; c.fillRect(0, 0, w, hh); c.globalCompositeOperation = 'source-over'; c.fillStyle = 'rgba(0,0,0,.18)'; c.fillRect(0, 0, w, hh); };
  const hdS = createHd({ getRegion: (n, box, full) => getRegion(n, box, full, false) });
  let hdT = 0;
  const hdSoon = (ms = 200) => { clearTimeout(hdT); hdT = setTimeout(wantHdScroll, ms); };
  function wantHdScroll() {
    if (destroyed || bookOn || pz) return;
    const fr = scroller.getBoundingClientRect();
    for (const n of visible) {
      const el = pageEls[n - 1], cvs = el && el.querySelector(':scope > canvas:not(.hd-cv)');
      if (!cvs || !el.classList.contains('ready')) continue;
      if (el.getBoundingClientRect().width * dpr <= cvs.width * 1.05) hdS.clear(el); else hdS.update(el, n, fr);
    }
    pageEls.forEach((el, i) => { if (!visible.has(i + 1) && hdS.has(el)) hdS.clear(el); });
  }

  /* ---------- the magnifier lens ---------- */
  let lens = null, lensOpening = false;
  async function toggleLens() {
    if (lens) { lens.close(); return; }
    if (lensOpening || destroyed) return;
    lensOpening = true;
    try {
      const { openLens } = await import('../lens.js');
      if (destroyed) return;
      lens = await openLens({
        host: root, render: lensRender, night: () => scroller.classList.contains('night'),
        onClose: () => { lens = null; lensBtn.classList.remove('on'); lensBtn2.classList.remove('on'); },
      });
      lensBtn.classList.add('on'); lensBtn2.classList.add('on');
      if (!state.settings.lensHinted) { toast(t('lens_hint'), { ms: 4200 }); setSetting('lensHinted', true); }
    } finally { lensOpening = false; }
  }
  /** draws the pages under the glass again, magnified, straight from the PDF (so it is sharp, not a stretched picture) */
  async function lensRender(c, { x, y, D, mag, dpr: ld, night }) {
    const W = c.canvas.width, k = mag * ld;
    c.fillStyle = night ? '#e6e8f2' : '#3b3f52'; c.fillRect(0, 0, W, W);                   // what is outside any page
    const half = D / 2 / mag;
    for (const p of pagesOnScreen()) {
      if (p.x > x + half || p.x + p.w < x - half || p.y > y + half || p.y + p.h < y - half) continue;
      const page = await doc.getPage(p.n);
      const v1 = page.getViewport({ scale: 1 });
      const sc = (p.w / v1.width) * k;                                                      // device pixels per PDF unit inside the glass
      const ox = W / 2 + (p.x - x) * k, oy = W / 2 + (p.y - y) * k, pw2 = p.w * k, ph2 = p.h * k;
      c.save(); c.beginPath(); c.rect(ox, oy, pw2, ph2); c.clip();
      c.fillStyle = scroller.classList.contains('night') && bookOn ? '#fbfaf6' : '#fff'; c.fillRect(ox, oy, pw2, ph2);
      await page.render({ canvasContext: c, viewport: page.getViewport({ scale: sc, offsetX: ox, offsetY: oy }) }).promise;
      if (bookOn && ink && ink.hasInk(p.n)) ink.paintInk(c, p.n, pw2, ox, oy);
      c.restore();
    }
  }

  function setBookMode(on) {
    if (on === bookOn || destroyed) return;
    bookOn = on;
    root.classList.toggle('bookmode', on); bookBtn.classList.toggle('on', on);
    if (on) {
      ink = createBookInk({ item, N, ratio: vp1.width / vp1.height, sizeOf: (n) => sizeOf(n), getBook: () => book,
        onPrev: () => book?.prev(), onNext: () => book?.next(), onBoard: () => drawOnPdf(), onDone: () => setWrite(false) });
      root.append(ink.bar);
      book = createFlipBook({ host: bookHost, N, ratio: vp1.width / vp1.height, page: curPage, rtl: bs.rtl, cover: bs.cover, backCover: bs.cover, mode: bs.mode, view: bs.view, jump: bs.jump, focus: 'both', night: scroller.classList.contains('night'), getBitmap, getRegion: (n, box, full) => getRegion(n, box, full, true),
        onInk: (ev) => ink?.onInk(ev),
        onMove: () => lens?.refresh(),
        onTool: () => syncTools(),
        onLock: (on) => { lockBtn.classList.toggle('on', on); lockBtn.setAttribute('aria-pressed', String(on)); toast(t(on ? 'bt_locked' : 'bt_unlocked'), { ms: 1800 }); },
        onRotate: () => syncTools(),
        onZoom: (k) => { fitBtn.hidden = k < 1.02; lens?.refresh(); },
        onPage: (n) => { curPage = n; pill.textContent = `${n} / ${N}`; slider.value = n; persist(); lens?.refresh(); ink?.fresh().then((ch) => { if (ch) book?.refreshAll(); }); } });
      root.__book = book; root.__ink = ink;
      setFocusUi('both');
    } else {
      const p = curPage;
      setWrite(false);
      ink?.bar.remove(); ink?.destroy(); ink = null; root.__ink = null;
      baseCache.clear(); fitBtn.hidden = true;
      book?.destroy(); book = null; root.__book = null;
      requestAnimationFrame(() => { goto(p); hdSoon(500); });
    }
    lens?.refresh();
  }
  /** writing on the pages: one finger / the pen writes, two fingers still zoom and move the book */
  function setWrite(on) {
    on = !!on && !!book;
    if (on === writeOn) return;
    writeOn = on;
    root.classList.toggle('inking', on); writeBtn.classList.toggle('on', on);
    book?.setWrite(on);
    if (on) { ink?.ui(); toast(t('bi_hint')); }
    syncTools();
  }
  /** Keeps what was written on the book: as a new PDF next to the original, or in place of it (the original then waits in the Trash). Every page becomes a picture with the writing on it. */
  async function saveWithInk() {
    const { boardForPdf, loadDoc, exportPdf } = await import('../board/io.js');
    const { createAssets } = await import('../board/assets.js');
    const b = boardForPdf(item);
    if (!b) { toast(t('ed_nothing')); return; }
    actionSheet(t('ed_title'), [
      { icon: 'copy', label: t('ed_copy'), hint: t('ed_copyS'), onClick: () => doSave(false) },
      { icon: 'swap', label: t('ed_replace'), hint: t('ed_replaceS'), onClick: () => doSave(true) },
    ]);
    async function doSave(replace) {
      if (replace && !(await confirmDialog({ title: t('ed_replaceQ'), message: t('ed_replaceMsg'), ok: t('ed_replace'), danger: true }))) return;
      const card = progressCard(t('ed_saving'));
      const assets = createAssets(null);
      try {
        const d = await loadDoc(b.id);
        const blob = await exportPdf(d, d.pages.map((_, i) => i), assets, (f) => card.update(Math.round(f * 100) + '%', f));
        const base = stripExt(item.name);
        const file = new File([blob], `${base}${replace ? '' : ' ' + t('ed_suffix')}.pdf`, { type: 'application/pdf' });
        const res = await importFiles([file], item.folderId || null);
        const newId = res && res.ids && res.ids[0];
        if (replace && newId) await trashItems([item.id]);                 // the original is not lost: it waits in the Trash
        card.done(); toast(t(replace ? 'ed_replaced' : 'ed_saved'));
      } catch (e) { console.error(e); card.done(); toast(t('bd_failed')); } finally { assets.destroy(); }
    }
  }
  /** Reads the book aloud page after page (the page that is open first, then the next ones) with the best voice that works now – the phone's own works with no internet. Tap again to stop. */
  let reader = null, reading = false;
  const syncRead = () => { readBtn.classList.toggle('on', reading); readBtn.setAttribute('aria-pressed', String(reading)); };
  async function readAloud() {
    if (reading) { reading = false; reader && reader.stop(); reader = null; syncRead(); return; }
    if (!book || destroyed) return;
    reading = true; syncRead();
    const { createSpeaker, bestVoice, speechPieces } = await import('../tx/speak.js');
    const { guessLang, TR_NAME } = await import('../tx/translate.js');
    try {
      for (let n = book.page; reading && !destroyed && n <= N; n++) {
        const pg = await doc.getPage(n);
        const tc = await pg.getTextContent();
        const text = tc.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim();
        if (!text) { if (n === book.page) { toast(t('rd_noText')); } continue; }
        const lang = guessLang(text), engine = await bestVoice(lang);
        if (!engine) { toast(t('trn_noVoice', { lang: TR_NAME[lang] || lang })); break; }
        if (book.page !== n) await book.goto(n, true);
        await new Promise((res) => {
          reader = createSpeaker({ engine, lang, rate: Number(state.settings.ttsRate) || 1, voice: state.settings.ttsVoice || '', onState: (st2) => { if (st2 === 'idle' || st2 === 'error') res(); }, onError: (e) => toast(t('tx_err_' + ((e && e.code) || 'other'))) });
          reader.play(speechPieces(text));
        });
      }
    } catch (e) { console.warn('read aloud', e); }
    reading = false; reader = null; syncRead();
  }
  /** one of the four tools: flip · zoom · write · rotate */
  function setTool(id) {
    if (!book || destroyed) return;
    if (id === book.tool) { if (id === 'rotate') book.resetRotation(); return; }
    if (id === 'write') { setWrite(true); return; }
    if (writeOn) setWrite(false);
    book.setTool(id);
    toast(t('bt_hint_' + id), { ms: 2600 });
  }
  function syncTools() {
    const cur = book ? book.tool : 'flip', turned = !!(book && (book.rotation.spin || book.rotation.tilt));
    toolBtns.forEach((b) => { const on = b.dataset.tool === cur; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); });
    turnL.hidden = turnR.hidden = cur !== 'rotate';
    turnZ.hidden = !(cur === 'rotate' || turned);
  }
  function setFocusUi(f) { focusBtns.forEach((b) => b.classList.toggle('on', b.dataset.f === f)); bookCtl.classList.toggle('single', bs.mode === 'single'); }
  function setFocus(f) { if (!book) return; book.setFocus(f); setFocusUi(f); }
  function bookOptions() {
    if (!book) return;
    const sh = openSheet({ title: t('pdfBookOpts') });
    const seg = (opts, val, onPick) => h('div', { class: 'seg' }, opts.map(([v, label]) => h('button', { class: 'seg-b' + (val === v ? ' on' : ''), type: 'button', onClick: () => { onPick(v); sh.close(); } }, label)));
    const rowEl = (title, sub, ctl) => h('div', { class: 'row col' }, h('span', { class: 'row-tx' }, h('b', null, title), sub ? h('small', null, sub) : null), ctl);
    sh.body.append(
      rowEl(t('pdfBookLayout'), null, seg([['spread', t('pdfBookTwo')], ['single', t('pdfBookOne')]], bs.mode, (v) => { bs.mode = v; setSetting('pdfBookMode', v); book.setMode(v); setFocusUi('both'); })),
      rowEl(t('pdfBookDir'), t('pdfBookDirSub'), seg([[false, t('pdfBookLtr')], [true, t('pdfBookRtl')]], bs.rtl, (v) => { bs.rtl = v; setSetting('pdfBookRtl', v); book.setRtl(v); })),
      rowEl(t('bk_jump'), t('pdfJumpSub'), seg([['instant', t('pdfJumpNow')], ['fan', t('bk_jFan')]], bs.jump, (v) => { bs.jump = v; setSetting('pdfJump', v); book.setJump(v); })),
      rowEl(t('pdfBookCovers'), t('pdfBookCoversSub'), seg([[true, t('on')], [false, t('off')]], bs.cover, (v) => { bs.cover = v; setSetting('pdfBookCover', v); book.setCover(v); book.setBackCover(v); })),
      h('div', { class: 'row col' }, h('div', { class: 'chips' },
        h('button', { class: 'chip', type: 'button', onClick: () => { sh.close(); book?.gotoSpread(0, true); } }, t('pdfBookToStart')),
        h('button', { class: 'chip', type: 'button', onClick: () => { sh.close(); book?.gotoSpread(book.last, true); } }, t('pdfBookToEnd')))));
  }

  /* ---------- go ---------- */
  loader.remove();
  const resume = item.progress?.pos;
  updateCurrent();
  if (resume && resume.p > 1) { curPage = clamp(resume.p, 1, N); if (!state.settings.pdfBook) requestAnimationFrame(() => goto(resume.p, resume.off || 0)); }
  if (state.settings.pdfBook) setBookMode(true);
  setTimeout(() => root.classList.add('chrome-hint'), 50);

  const onKey = (e) => {
    if (cut?.on) return;
    if (bookOn) {
      if (e.key === 'ArrowRight') { bs.rtl ? book?.prev() : book?.next(); return; }
      if (e.key === 'ArrowLeft') { bs.rtl ? book?.next() : book?.prev(); return; }
      if (e.key === 'Escape') { if (writeOn) setWrite(false); else V.close(); return; }
      if (e.key === '+' || e.key === '=') { book?.zoomBy(1.3); return; }
      if (e.key === '-') { book?.zoomBy(1 / 1.3); return; }
      if (e.key === '0') { book?.resetZoom(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && writeOn) { e.preventDefault(); e.shiftKey ? ink?.redo() : ink?.undo(); return; }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'PageDown') scroller.scrollBy({ top: scroller.clientHeight * 0.85, behavior: 'smooth' });
    else if (e.key === 'ArrowUp' || e.key === 'PageUp') scroller.scrollBy({ top: -scroller.clientHeight * 0.85, behavior: 'smooth' });
    else if (e.key === 'Escape') V.close();
    else if (e.key === '+') setZoom(zoom * 1.2);
    else if (e.key === '-') setZoom(zoom / 1.2);
  };
  document.addEventListener('keydown', onKey);

  function cleanup() {
    reading = false; if (reader) { try { reader.stop(); } catch { /* gone */ } reader = null; }       // the voice stops with the book
    destroyed = true;
    persist.flush?.();
    document.removeEventListener('keydown', onKey);
    cut?.close(); cut = null; lens?.close(); lens = null;
    clearTimeout(hdT); hdS.clearAll();
    ink?.destroy(); ink = null;
    book?.destroy(); book = null;
    window.removeEventListener('resize', onResize);
    io?.disconnect();
    rendered.forEach((r) => r.task?.cancel());
    try { task?.destroy(); } catch { /* ignore */ }
  }
}
