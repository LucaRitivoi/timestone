// Line-by-line differences between two texts (Myers' algorithm), for the "differences from now" view.
// Returns [{ t: 'ctx' | 'add' | 'del', text }] covering both texts in order.

const MAX_LINES = 20_000; // beyond this we don't try to be clever
const MAX_EDITS = 1500; // if the texts differ by more edits than this, we show "all removed, all added"

export function splitLines(text) {
  if (text === '') return [];
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.at(-1) === '') lines.pop(); // a trailing newline is not an extra empty line
  return lines;
}

/** @returns {{ ops: {t: string, text: string}[], approximate: boolean }} */
export function diffLines(oldText, newText) {
  const a = splitLines(oldText);
  const b = splitLines(newText);

  // trim what is the same at the start and the end: usually most of the file
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  let middle = null;
  if (midA.length + midB.length <= MAX_LINES) middle = myers(midA, midB);
  const approximate = middle === null;
  if (approximate) middle = [...midA.map((text) => ({ t: 'del', text })), ...midB.map((text) => ({ t: 'add', text }))];

  const ops = [
    ...a.slice(0, start).map((text) => ({ t: 'ctx', text })),
    ...middle,
    ...a.slice(endA).map((text) => ({ t: 'ctx', text })),
  ];
  return { ops, approximate };
}

/** The classic O(ND) shortest edit script. Returns null if it would take more than MAX_EDITS edits. */
function myers(a, b) {
  const N = a.length;
  const M = b.length;
  if (N === 0) return b.map((text) => ({ t: 'add', text }));
  if (M === 0) return a.map((text) => ({ t: 'del', text }));

  const max = Math.min(N + M, MAX_EDITS);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  let found = -1;

  search: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= N && y >= M) {
        found = d;
        break search;
      }
    }
  }
  if (found < 0) return null;

  // walk back from the end to collect the edits
  const ops = [];
  let x = N;
  let y = M;
  for (let d = found; d > 0; d--) {
    const vv = trace[d];
    const k = x - y;
    const down = k === -d || (k !== d && vv[off + k - 1] < vv[off + k + 1]);
    const prevK = down ? k + 1 : k - 1;
    const prevX = vv[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ t: 'ctx', text: a[x - 1] });
      x--;
      y--;
    }
    ops.push(down ? { t: 'add', text: b[prevY] } : { t: 'del', text: a[prevX] });
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    ops.push({ t: 'ctx', text: a[x - 1] });
    x--;
    y--;
  }
  return ops.reverse();
}
