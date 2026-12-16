// Runs before the page is drawn: if the person turned the CRT effects off last time, switch them off
// right away so the screen never flashes with scanlines first. (crt.js does the rest once the page is up.)
try {
  if (localStorage.getItem('timestone.crt') === 'off') document.documentElement.classList.remove('crt');
} catch {
  // storage can be blocked: the effects simply stay on
}
