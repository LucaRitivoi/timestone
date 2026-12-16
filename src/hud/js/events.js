// What happened to a file, in plain words. Turns a file's list of versions into named events
// ("CREATED", "CHANGED +21 B", "DELETED"...) that the history list, the preview header and the
// timeline markers all share, so they always agree on the words and the colours.
import { fmtBytes, fmtClock, fmtDayName } from './util.js';

/** Words and colour for each kind of version the database knows. */
const KINDS = {
  add: { name: 'CREATED', css: 'created', hint: 'The file was created.' },
  modify: { name: 'CHANGED', css: 'changed', hint: 'The file was saved with different contents.' },
  delete: { name: 'DELETED', css: 'deleted', hint: 'The file was deleted. Its last contents are still saved.' },
  restore: { name: 'RESTORED', css: 'restored', hint: 'The file was put back to an older version by a restore.' },
  baseline: { name: 'FIRST SEEN', css: 'created', hint: 'timestone saw this file for the first time.' },
};
const PRE_RESTORE_MS = 5000; // a "restore" row right before another one is the safety copy, not the restore itself

/**
 * @param {{id: number, time_ms: number, kind: string, size: number}[]} versions one file's versions, oldest first
 * @returns {{v: object, name: string, css: string, hint: string, delta: number|null}[]} same order
 */
export function describeEvents(versions) {
  return versions.map((v, i) => {
    const info = KINDS[v.kind] ?? { name: String(v.kind).toUpperCase(), css: 'changed', hint: '' };
    const prev = versions[i - 1];
    const next = versions[i + 1];
    let { name, hint } = info;
    if (v.kind === 'restore' && next?.kind === 'restore' && next.time_ms - v.time_ms <= PRE_RESTORE_MS) {
      name = 'SAVED BEFORE RESTORE';
      hint = 'timestone saved the file as it was, just before a restore, so the restore can always be undone.';
    }
    const sizeChange = (v.kind === 'modify' || v.kind === 'restore') && name !== 'SAVED BEFORE RESTORE' && prev && prev.kind !== 'delete';
    return { v, name, css: info.css, hint, delta: sizeChange ? v.size - prev.size : null };
  });
}

/** "+21 B", "-3 B" or "same size". */
export function fmtDelta(n) {
  if (n === 0) return 'same size';
  return `${n > 0 ? '+' : '-'}${fmtBytes(Math.abs(n))}`;
}

/** Index of the version in force at moment `t` (null = the present): the last one at or before it, or -1. */
export function activeIndex(versions, t) {
  if (t === null || t === undefined) return versions.length - 1;
  let i = -1;
  while (i + 1 < versions.length && versions[i + 1].time_ms <= t) i++;
  return i;
}

/** The first event after moment `t`, or null if the file does not change again (so it is the current version). */
export function nextEvent(versions, events, t) {
  const i = activeIndex(versions, t);
  return i + 1 < versions.length ? events[i + 1] : null;
}

/** "DELETED · essay.md · Wed 16 Dec 15:20:11": the tooltip for a marker on the timeline. */
export function eventTip(event, path) {
  return `${event.name} · ${path} · ${fmtDayName(event.v.time_ms)} ${fmtClock(event.v.time_ms)}`;
}
