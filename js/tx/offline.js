// "Works with no internet": what the phone can already read by itself (speech, photos), and a way to get the rest ready while connected.
// With internet the server reads speech best; without it this phone does. Nothing here is needed for the online way.
import { h } from '../util.js';
import { ic } from '../icons.js';
import { t } from '../i18n.js';
import { openSheet, toast, confirmDialog } from '../ui.js';
import { cachedQualities, ocrReady, offlinePack, prepareOffline, forgetModel, errKey, MODEL_MB, QUALITIES } from './engines.js';
import { runScreen } from './flow.js';

const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;

/** { have: Set of speech models on the phone, built: the ones inside the app itself, ocr: photos can be read offline, ocrBuilt } */
export async function readiness() {
  const [have, ocr, pk] = await Promise.all([cachedQualities(), ocrReady(), offlinePack()]);
  return { have, ocr, built: new Set(pk && pk.models ? Object.keys(pk.models) : []), ocrBuilt: !!(pk && pk.ocr && pk.ocr.lang) };
}

/** One line for the section page: what works with no internet right now. */
export const statusKey = (r) => (r.have.size && r.ocr ? 'tx_offAll' : r.have.size ? 'tx_offSpeech' : r.ocr ? 'tx_offPhoto' : 'tx_offNone');

export async function openOfflineSheet(onChange) {
  const S = openSheet({ title: t('tx_offTitle'), tall: true, className: 'tr-sheet tr-offsheet' });
  const body = S.body;

  async function get(kind, q) {
    if (!online()) { toast(t('tx_offNeedNet')); return; }
    const ac = new AbortController();
    const screen = runScreen({ src: kind === 'ocr' ? 'photo' : 'voice', engine: kind === 'ocr' ? 'ocr' : 'device', onCancel: () => ac.abort() });
    try {
      await prepareOffline({ speech: kind === 'speech' ? q : '', ocr: kind === 'ocr', signal: ac.signal, onProgress: (p) => screen.set(p) });
      screen.end();
      toast(t('tx_offDone'));
    } catch (e) {
      screen.end();
      toast(t(e && e.code === 'cancelled' ? 'tx_err_cancelled' : errKey(e) === 'tx_err_offline' ? 'tx_offNeedNet' : 'tx_offFail'));
    }
    await paint();
    onChange && onChange();
  }

  async function remove(q) {
    if (!(await confirmDialog({ title: t('tx_offRemove'), message: t('tx_offRemoveQ', { name: t('tx_q_' + q), mb: MODEL_MB[q] }), ok: t('tx_offRemove'), danger: true }))) return;
    await forgetModel(q);
    await paint();
    onChange && onChange();
  }

  // the name and what it is on top, what to do about it underneath: three things side by side left the words about 75 px to live in
  const row = ({ icon, name, sub, state, act }) => {
    const tag = state === 'built' ? h('em', { class: 'tr-off-tag' }, h('span', { html: ic('check') }), t('tx_offBuilt'))
      : state === 'ready' ? h('em', { class: 'tr-off-tag' }, h('span', { html: ic('check') }), t('tx_q_ready')) : null;
    return h('div', { class: 'tr-off-row' + (state === 'ready' || state === 'built' ? ' ready' : '') },
      h('span', { class: 'tr-off-ic', html: ic(icon) }),
      h('div', { class: 'tr-off-nm' }, h('b', null, name), h('small', null, sub)),
      tag || act ? h('div', { class: 'tr-off-act' + (tag ? '' : ' solo') }, ...[tag, act].filter(Boolean)) : null);
  };

  async function paint() {
    const r = await readiness();
    const kids = [h('p', { class: 'tr-off-lead' }, t('tx_offLead')), h('div', { class: 'tr-lab' }, t('tx_offSpeechLab'))];
    for (const q of QUALITIES) {
      const built = r.built.has(q), ready = r.have.has(q);
      kids.push(row({
        icon: 'mic', name: t('tx_q_' + q), sub: t('tx_offQ_' + q, { mb: MODEL_MB[q] }), state: built ? 'built' : ready ? 'ready' : '',
        act: built ? null : ready
          ? h('button', { class: 'btn ghost sm', type: 'button', onClick: () => remove(q) }, t('tx_offRemove'))
          : h('button', { class: 'btn primary sm tr-off-get', type: 'button', dataset: { get: q }, onClick: () => get('speech', q) }, h('span', { html: ic('download') }), t('tx_offGet', { mb: MODEL_MB[q] })),
      }));
    }
    kids.push(h('div', { class: 'tr-lab' }, t('tx_offPhotoLab')));
    kids.push(row({
      icon: 'scan', name: t('tx_offPhotoName'), sub: t('tx_offPhotoSub'), state: r.ocrBuilt ? 'built' : r.ocr ? 'ready' : '',
      act: r.ocr ? null : h('button', { class: 'btn primary sm tr-off-get', type: 'button', dataset: { get: 'ocr' }, onClick: () => get('ocr') }, h('span', { html: ic('download') }), t('tx_offGetOcr')),
    }));
    kids.push(h('p', { class: 'tr-note' }, t(online() ? 'tx_offNote' : 'tx_offNoteOffline')));
    body.replaceChildren(...kids);
  }
  await paint();
}
