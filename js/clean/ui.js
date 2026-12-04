// The small "Noise" choice that Transcribe and Voice Studio show in their "what with" sheets: Auto / Off / Light / Normal / Strong and one line saying what the chosen one does.
import { h } from '../util.js';
import { t } from '../i18n.js';
import { CHOICES, asChoice } from './auto.js';

/** cleanChoice({ value, onChange(choice) }) -> element. The element repaints itself when a chip is tapped. */
export function cleanChoice({ value = 'auto', onChange } = {}) {
  let cur = asChoice(value);
  const chips = h('div', { class: 'tr-chips wrap' });
  const hint = h('small', { class: 'cl-hint' });
  const root = h('div', { class: 'cl-choice' }, h('div', { class: 'tr-lab' }, t('cl_label')), chips, hint);
  const paint = () => {
    chips.replaceChildren(...CHOICES.map((c) => h('button', { class: 'tr-chip sm' + (cur === c ? ' on' : ''), type: 'button', dataset: { clean: c }, 'aria-pressed': String(cur === c), onClick: () => { cur = c; paint(); if (onChange) onChange(c); } }, t('cl_c_' + c))));
    hint.textContent = t('cl_hint_' + cur);
  };
  paint();
  return root;
}
