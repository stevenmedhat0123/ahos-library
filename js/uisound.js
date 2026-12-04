// Interface sounds everywhere (not only on the Home screen): a soft tick for tabs, chips, menus and buttons inside sheets, a chime when a sheet opens and a
// falling note when it closes. They follow the sounds switch and volume in Settings (sound.js decides). One delegated listener – nothing is added to each button.
import { sfx } from './sound.js';

const IN = '.sheet, .dlg-actions, .act, [role=tablist], [role=radiogroup], .tr-chip, .tb-chip, .chips, .chip, .pdf-tools, .pdf-bookctl, .trn, .trs, .nf-sheet, .tb-bar, .tb-tabs, .ks-tabs, .docks, .dock';
let last = 0, installed = false;

export function installUiSounds() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  document.addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('button, [role=tab], [role=radio], [role=checkbox], [role=switch], .act') : null;
    if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true' || !b.closest(IN)) return;
    const now = performance.now();
    if (now - last < 70) return;
    last = now;
    const role = b.getAttribute('role');
    if (role === 'radio' || role === 'checkbox' || role === 'switch') sfx(b.getAttribute('aria-checked') === 'true' ? 'off' : 'on');   // (the click happens before the state flips)
    else sfx(role === 'tab' ? 'tab' : 'tab');
  }, true);
  // a sheet or dialog opening / closing
  new MutationObserver((list) => {
    for (const m of list) {
      for (const n of m.addedNodes) if (n.nodeType === 1 && n.classList && n.classList.contains('layer')) sfx('open');
      for (const n of m.removedNodes) if (n.nodeType === 1 && n.classList && n.classList.contains('layer')) sfx('back');
    }
  }).observe(document.body, { childList: true });
}
