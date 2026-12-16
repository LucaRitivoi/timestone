// Retention: thins out old versions so .timestone doesn't grow forever (rules in docs/SPEC.md).
// Everything from the last day is kept; older than that, one version per file per hour, then per day, then per week.
// SAFETY: these are never removed -- the newest version of each file, baselines, restores and the
// versions right next to them, and the files as they were at a labelled moment. Only rows in the
// index and contents nothing points to any more are deleted, and only inside .timestone.
// The owner's own files are never touched.

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const GRACE_MS = 10 * 60_000; // an object used in the last 10 minutes may be about to get a version: leave it

const p2 = (n) => String(n).padStart(2, '0');

/** Which "slot" (hour / day / week) an old version belongs to; only one version per file per slot survives. */
function slotOf(timeMs, ageMs, rules) {
  if (ageMs < rules.keepAllHours * HOUR) return null; // recent: keep everything
  const d = new Date(timeMs);
  if (ageMs < rules.hourlyDays * DAY) return `h${Math.floor(timeMs / HOUR)}`;
  if (ageMs < rules.dailyDays * DAY) return `d${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // back to that week's Monday
  return `w${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/** Work out which version rows would be removed. Changes nothing. */
export function planPrune(ts, { now = ts.now() } = {}) {
  const rules = ts.config.retention;
  const rows = ts.db.allVersions(); // grouped by file, oldest first
  const keep = new Set();

  // never remove: baselines, restores and their neighbours, the newest version of each file
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const sameFile = (other) => other !== undefined && ts.key(other.path) === ts.key(row.path);
    const prev = rows[i - 1];
    const next = rows[i + 1];
    if (row.kind === 'baseline') keep.add(row.id);
    if (!sameFile(next)) keep.add(row.id); // the newest row of this file
    if (!next || next.path !== row.path) keep.add(row.id); // ...and of each exact spelling of the path (case-only renames)
    if (row.kind === 'restore') {
      keep.add(row.id);
      if (sameFile(prev)) keep.add(prev.id);
      if (sameFile(next)) keep.add(next.id);
    }
  }
  // never remove: how every file looked at a labelled moment
  for (const label of ts.db.labels()) for (const row of ts.db.stateAt(label.time_ms)) keep.add(row.id);

  // everything else: the newest version of each file in each hour / day / week survives.
  // A delete must never replace the contents before it: if the survivor of a slot is a delete, the newest
  // row with contents in that slot survives too (otherwise "edit, then delete within the same hour" would
  // lose the file's last contents for good).
  const newestInSlot = new Map(); // "file|slot" -> newest row
  const newestContentInSlot = new Map(); // "file|slot" -> newest row that has contents
  for (const row of rows) {
    const slot = slotOf(row.time_ms, now - row.time_ms, rules);
    if (slot === null) {
      keep.add(row.id);
      continue;
    }
    const k = `${row.path}|${slot}`; // exact spelling: never merges two paths that merely look alike
    newestInSlot.set(k, row); // rows come oldest first, so the last one wins
    if (row.hash) newestContentInSlot.set(k, row);
  }
  for (const [k, row] of newestInSlot) {
    keep.add(row.id);
    if (!row.hash) keep.add(newestContentInSlot.get(k)?.id ?? row.id);
  }

  const remove = rows.filter((r) => !keep.has(r.id));
  return { total: rows.length, remove, keptCount: rows.length - remove.length };
}

/**
 * Apply the retention rules.
 * @param {import('./engine.js').Timestone} ts
 * @param {{ now?: number, dryRun?: boolean }} [opts]
 */
export async function prune(ts, { now = ts.now(), dryRun = false } = {}) {
  const plan = planPrune(ts, { now });
  const result = {
    dryRun,
    totalVersions: plan.total,
    removedVersions: plan.remove.length,
    keptVersions: plan.keptCount,
    removedObjects: 0,
    freedBytes: 0,
  };

  if (dryRun) {
    // what the contents of those rows would free: objects that would be left with no version
    const gone = new Set(plan.remove.map((r) => r.id));
    const stillUsed = new Set();
    for (const row of ts.db.allVersions()) if (row.hash && !gone.has(row.id)) stillUsed.add(row.hash);
    for (const obj of ts.store.list()) {
      if (!stillUsed.has(obj.hash) && Date.now() - obj.mtimeMs > GRACE_MS) {
        result.removedObjects++;
        result.freedBytes += obj.size;
      }
    }
    return result;
  }

  if (plan.remove.length > 0) ts.db.deleteVersions(plan.remove.map((r) => r.id));

  // Now delete contents nothing points to. The index was updated first, so a crash in between only leaves
  // some unused files behind (the next prune removes them), never a version pointing at missing contents.
  const referenced = ts.db.referencedHashes();
  for (const obj of ts.store.list()) {
    if (referenced.has(obj.hash) || Date.now() - obj.mtimeMs <= GRACE_MS) continue;
    // look again right before deleting: a watcher in another process may have started using it a moment ago
    if (ts.db.isReferenced(obj.hash) || Date.now() - ts.store.mtimeOf(obj.hash) <= GRACE_MS) continue;
    ts.store.remove(obj.hash);
    result.removedObjects++;
    result.freedBytes += obj.size;
  }

  ts.db.setMeta('last_prune_ms', now);
  if (result.removedVersions > 0 || result.removedObjects > 0) {
    ts.note('info', `pruned ${result.removedVersions} old version(s) and ${result.removedObjects} unused stored file(s)`);
  }
  return result;
}
