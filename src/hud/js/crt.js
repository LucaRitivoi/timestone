// The "CRT FX" switch in the header: scanlines, screen glow and a slow flicker. They are on by default,
// and the choice is remembered in this browser (localStorage key "timestone.crt"). When off, the page is
// plain green-on-black text: no overlay, no flicker, no glow.
import { bus } from './util.js';

const KEY = 'timestone.crt';

/** Is the effect currently on? (The class on <html> is the single source of truth.) */
export const crtIsOn = () => document.documentElement.classList.contains('crt');

export function initCrt(button) {
  const root = document.documentElement;
  let stored = null;
  try {
    stored = localStorage.getItem(KEY);
  } catch {
    // storage can be blocked: use the default
  }
  const apply = (on) => {
    root.classList.toggle('crt', on);
    button.setAttribute('aria-pressed', String(on));
    button.textContent = `CRT FX: ${on ? 'ON' : 'OFF'}`;
    bus.emit('crt', on);
  };
  apply(stored !== 'off');
  button.addEventListener('click', () => {
    const on = !crtIsOn();
    try {
      localStorage.setItem(KEY, on ? 'on' : 'off');
    } catch {
      // not remembered, but it still works for this visit
    }
    apply(on);
  });
}
