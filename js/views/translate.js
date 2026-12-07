// The Translation section: translate text or a photo of text, online or on the phone with no internet; tap a word to hear how it is said; keep what you
// translated in the Convert-to-text section. Below it, the language files and voices that can be downloaded once to work with no internet.
import { h, fmtBytes } from '../util.js';
import { ic } from '../icons.js';
import { t } from '../i18n.js';
import { state, setSetting } from '../store.js';
import { toast } from '../ui.js';
import { loadCss } from '../lazycss.js';
import { cachedModels, forgetModelId, loadPipeline, errKey } from '../tx/engines.js';
import { TR_NAME, NLLB_MODEL, OPUS_PAIRS, opusModel, prepareTranslator } from '../tx/translate.js';
import { mmsModel, phoneVoices } from '../tx/speak.js';
import { createTranslatePanel, takeDraft } from '../tx/transpanel.js';

const VOICE_LANGS = ['ar', 'en', 'fr', 'de', 'es', 'tr', 'ru', 'hi', 'pt', 'nl', 'pl', 'uk', 'fa', 'ur', 'id', 'ko'];

export async function renderTranslate() {
  await loadCss('css/translate.css');
  const root = h('div', { class: 'trs' });
  root.refresh = () => {};            // a change elsewhere (a setting, a kept translation) must not rebuild this page and wipe what is being typed: the page repaints its own parts
  const d = takeDraft() || {};
  const panel = createTranslatePanel({ text: d.text || '', from: d.from || '', to: d.to || '', ocrBlob: d.blob || null, onDone: () => paintPacks() });      // (a translation may have downloaded a language file: the list below shows it)
  const packs = h('div', { class: 'trs-packs' });
  root.append(h('div', { class: 'trs-card' }, panel.el), packs);

  /** one downloadable file: a row with its state and a button to download or delete it */
  function row({ title, sub, id, mb, get, drop, have }) {
    const state2 = h('small', null, have ? t('trn_ready') : t('trn_download', { size: fmtBytes(mb * 1048576) }));
    const bar = h('i', { class: 'trs-bar', hidden: true });
    const btn = h('button', { class: 'btn ' + (have ? 'ghost' : 'primary') + ' sm', type: 'button', dataset: { pack: id, have: String(!!have) } }, have ? t('trn_delete') : t('trn_get'));
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        if (btn.dataset.have === 'true') { await forgetModelId(id); toast(t('trn_deleted')); }
        else { bar.hidden = false; await get((p) => { if (p && p.pct != null) bar.style.width = Math.round(p.pct * 100) + '%'; }); toast(t('trn_downloaded')); }
      } catch (e) { toast(t(errKey(e)) + (e && e.detail ? ' — ' + e.detail : '')); }
      paintPacks();
    });
    return h('div', { class: 'trs-row', dataset: { row: id } }, h('div', { class: 'trs-rt' }, h('b', null, title), sub ? h('small', null, sub) : null, state2, bar), btn);
  }

  async function paintPacks() {
    const pairs = OPUS_PAIRS.map((k) => k.split('>'));
    const ids = [NLLB_MODEL.id, ...pairs.map(([a, b]) => opusModel(a, b).id), ...VOICE_LANGS.map((l) => mmsModel(l)).filter(Boolean).map((m) => m.id)];
    const have = await cachedModels(ids);
    const allVoices = await phoneVoices('');
    const vcount = new Map(VOICE_LANGS.map((l) => [l, allVoices.filter((v) => String(v.lang || '').toLowerCase().replace('_', '-').startsWith(l)).length]));
    const tts = (l) => async (onP) => { const m = mmsModel(l); try { await loadPipeline('text-to-speech', m.id, { dtype: 'q8', onProgress: onP }); } catch (e) { if (e && e.code === 'offline') throw e; await loadPipeline('text-to-speech', m.id, { dtype: 'fp32', onProgress: onP }); } };
    const pref = state.settings.ttsEngine || 'auto';
    packs.replaceChildren(
      h('div', { class: 'trs-card' }, h('h3', null, h('span', { html: ic('download') }), t('trn_packsT')), h('p', { class: 'trs-note' }, t('trn_packsS')),
        row({ title: t('trn_allLangs'), sub: t('trn_allLangsS'), id: NLLB_MODEL.id, mb: NLLB_MODEL.mb, have: have.has(NLLB_MODEL.id), get: (onP) => prepareTranslator('ar', 'en', 'best', onP) }),
        h('details', { class: 'trs-more' }, h('summary', null, t('trn_pairs')),
          pairs.map(([a, b]) => { const m = opusModel(a, b); return row({ title: `${TR_NAME[a]} → ${TR_NAME[b]}`, id: m.id, mb: m.mb, have: have.has(m.id), get: (onP) => prepareTranslator(a, b, 'fast', onP) }); }))),
      h('div', { class: 'trs-card' }, h('h3', null, h('span', { html: ic('speaker') }), t('trn_voicesT')), h('p', { class: 'trs-note' }, t('trn_voicesS')),
        h('div', { class: 'trn-engs', role: 'radiogroup', 'aria-label': t('trn_voicesT') }, ['auto', 'phone', 'neural', 'cloud'].map((k) => h('button', { class: 'trn-eng' + (pref === k ? ' on' : ''), type: 'button', role: 'radio', 'aria-checked': String(pref === k), dataset: { tts: k }, onClick: () => { setSetting('ttsEngine', k); paintPacks(); } }, h('span', null, h('b', null, t('trn_tts_' + k)), h('small', null, t('trn_tts_' + k + 'S')))))),
        h('div', { class: 'trn-chips' }, [0.8, 1, 1.25, 1.5].map((r) => h('button', { class: 'tb-chip' + (Number(state.settings.ttsRate || 1) === r ? ' on' : ''), type: 'button', dataset: { rate: String(r) }, onClick: () => { setSetting('ttsRate', r); paintPacks(); } }, r + '×'))),
        VOICE_LANGS.map((l) => { const m = mmsModel(l); return row({ title: TR_NAME[l], sub: vcount.get(l) ? t('trn_phoneVoice', { n: vcount.get(l) }) : t('trn_noPhoneVoice'), id: m.id, mb: m.mb, have: have.has(m.id), get: tts(l) }); })));
  }
  paintPacks();
  return root;
}
