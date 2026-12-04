// Keeps the calculator's display from being squeezed by its keys.
// The keys' height is chosen from the room the calculator really has (measured, not guessed from the screen height, so it holds on every phone,
// upright or on its side, with the system bars and the app's own bars), the display gets a comfortable share first, and when even the smallest keys
// leave it too little the keypad scrolls instead of crushing the typed line.
const LAND = '(orientation: landscape) and (max-height: 560px)';

export function fitKeys(cs) {
  let busy = false, ro = null, raf = 0, watched = null;
  const VARS = ['--cz-h', '--ck-h', '--fk-h'];
  const clear = () => { VARS.forEach((v) => cs.style.removeProperty(v)); cs.classList.remove('ks-scroll'); };

  function run() {
    const pane = cs.parentElement;
    if (!pane || !cs.isConnected || busy) return;
    if (pane !== watched && typeof ResizeObserver !== 'undefined') {            // follows the box from now on (rotation, split screen, the board window being resized…)
      ro && ro.disconnect();
      watched = pane;
      ro = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(run); });
      ro.observe(pane);
    }
    const W = pane.clientWidth, H = pane.clientHeight;
    if (!W || !H) return;                                                      // hidden tab: it is measured when it is shown
    if (cs.closest('.bd-calcp')) return;                                       // the Board's calculator window has its own measured layout
    busy = true;
    try {
      clear();
      if (W >= 520 && H >= 450) return;                                        // tablets: the container rules in calc.css size everything
      const disp = cs.querySelector('.cs-disp');
      if (!disp) return;
      const land = matchMedia(LAND).matches, casio = cs.classList.contains('cz');
      const target = land ? 104 : Math.max(150, Math.min(Math.round(H * 0.28), 175));
      const set = casio ? (v) => cs.style.setProperty('--cz-h', v + 'px')
        : land ? (v) => cs.style.setProperty('--fk-h', v + 'px')                    // (the number keys stretch to fill their column on their side)
          : (v) => { cs.style.setProperty('--ck-h', v + 'px'); cs.style.setProperty('--fk-h', Math.max(24, Math.round(v * 0.72)) + 'px'); };
      const [lo, hi] = casio ? (land ? [24, 34] : [28, 48]) : (land ? [20, 36] : [32, 66]);
      let a = lo, b = hi, best = lo;
      while (a <= b) {                                                         // the biggest key height that still leaves the display its share
        const m = (a + b) >> 1;
        set(m);
        if (disp.getBoundingClientRect().height >= target - 0.5) { best = m; a = m + 1; } else b = m - 1;
      }
      set(best);
      if (cs.scrollHeight > cs.clientHeight + 1) cs.classList.add('ks-scroll');   // not even the smallest keys fit: scroll the keypad, never crush the screen
    } finally { busy = false; }
  }
  return { run, stop() { ro && ro.disconnect(); cancelAnimationFrame(raf); } };
}
