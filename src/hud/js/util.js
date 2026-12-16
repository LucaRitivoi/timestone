// Small helpers shared by the HUD pages: building elements, formatting times and sizes, an event bus.
// Everything shown comes from file names and contents, so we only ever use textContent, never innerHTML.

export const $ = (selector, root = document) => root.querySelector(selector);

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n) => String(n).padStart(2, '0');

export const fmtDate = (ms) => {
  const d = new Date(ms);
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
};
export const fmtShortDate = (ms) => {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
};
export const fmtDayName = (ms) => {
  const d = new Date(ms);
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
};
export const fmtMonthYear = (ms) => {
  const d = new Date(ms);
  return `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
};
export const fmtClock = (ms, seconds = true) => {
  const d = new Date(ms);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}${seconds ? ':' + p2(d.getSeconds()) : ''}`;
};
export const fmtFull = (ms) => `${fmtDate(ms)} · ${fmtClock(ms)}`;
/** "2026-12-16 15:20:11": the readout style of the big clock. */
export const fmtIso = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${fmtClock(ms)}`;
};

/** "3 min ago", "2 h 5 min ago", "4 days ago" */
export function fmtAgo(ms, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min ago` : `${h} h ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? '1 day ago' : `${d} days ago`;
}

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n;
  let i = -1;
  do {
    v /= 1024;
    i++;
  } while (v >= 1024 && i < units.length - 1);
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

/** First index whose value is >= x (the array is sorted). */
export function lowerBound(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index whose value is > x. */
export function upperBound(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function debounce(fn, ms) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

/** A tiny publish/subscribe channel so the parts of the page don't need to know each other. */
const channel = new EventTarget();
export const bus = {
  emit: (name, detail) => channel.dispatchEvent(new CustomEvent(name, { detail })),
  on: (name, fn) => channel.addEventListener(name, (e) => fn(e.detail)),
};

export const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const shown = new WeakMap(); // element -> the number it is showing (or heading for)

/**
 * Show a number in `node`, counting up (or down) to it like a data readout. The first time it counts up from 0.
 * `format` turns the number into text, for example (n) => String(n).padStart(3, '0').
 */
export function tickTo(node, target, format = String, ms = 450) {
  const state = shown.get(node) ?? { value: 0, frame: 0, first: true };
  shown.set(node, state);
  cancelAnimationFrame(state.frame);
  const from = state.first ? 0 : state.value;
  state.first = false;
  if (from === target || prefersReducedMotion() || ms === 0) {
    state.value = target;
    node.textContent = format(target);
    return;
  }
  const start = performance.now();
  const step = (now) => {
    const k = Math.min(1, (now - start) / ms);
    state.value = Math.round(from + (target - from) * (1 - Math.pow(1 - k, 2)));
    node.textContent = format(state.value);
    if (k < 1) state.frame = requestAnimationFrame(step);
    else state.value = target;
  };
  state.frame = requestAnimationFrame(step);
}
