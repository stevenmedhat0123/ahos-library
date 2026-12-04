// "Translate" on a piece the person cut out of a board or a book: a sheet opens, reads the text in the picture (on the phone, no internet needed), and translates it.
// "Open in Translation section" carries the text over to the section to work on it there.
import { h } from '../util.js';
import { t } from '../i18n.js';
import { openSheet } from '../ui.js';
import { createTranslatePanel, setDraft } from './transpanel.js';

/** openTranslateSheet({ blob, text, from }) – a picture (blob) and/or text. */
export function openTranslateSheet({ blob = null, text = '', from = '' } = {}) {
  let panel = null;
  const S = openSheet({ title: t('trn_sheetT'), tall: true, className: 'trn-sheet', onClose: () => panel && panel.destroy() });
  panel = createTranslatePanel({ text, from, ocrBlob: blob });
  const open = h('button', { class: 'btn ghost lg', type: 'button', dataset: { act: 'open' }, onClick: async () => {
    setDraft({ text: panel.input(), from: '', to: '' });
    S.close && S.close();
    const m = await import('../app.js');
    m.openSection('translate', { fromHub: false });
  } }, t('trn_openSec'));
  S.body.append(panel.el, open);
  return S;
}
