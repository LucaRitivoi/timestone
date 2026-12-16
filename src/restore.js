// Restoring: one file, or the whole folder, back to a moment. The rule that matters most:
// NOTHING IS EVER LOST. Before a restore overwrites or moves anything, the current contents are
// saved as a version, so the moment just before a restore is always on the timeline (= undo).
// Files that exist now but didn't then are moved to .timestone/trash/, never deleted.
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { toAbs } from './paths.js';
import { TimestoneError, formatDateTime, sleep } from './util.js';

const folderLocks = new WeakMap(); // one whole-folder restore at a time per engine

/** Clean up a path typed by a person (or sent by the HUD) and make sure it stays inside the folder. */
export function normalizeRel(ts, input) {
  let text = String(input ?? '');
  if (path.sep === '\\') text = text.replace(/\\/g, '/');
  const parts = text.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.includes('..') || /^[a-zA-Z]:$/.test(parts[0])) {
    throw new TimestoneError(`"${input}" is not a file inside the watched folder.`, 'ERESTORE');
  }
  const rel = parts.join('/');
  if (ts.isIgnored(rel)) throw new TimestoneError(`timestone doesn't keep versions of ${rel} (it is on the ignore list).`, 'ERESTORE');
  return rel;
}

function assertHistoryReaches(ts, timeMs) {
  const { oldestMs } = ts.db.stats();
  if (oldestMs === null || timeMs < oldestMs) {
    throw new TimestoneError(
      oldestMs === null
        ? 'timestone has no saved versions yet.'
        : `That is before timestone started saving (the earliest version is from ${formatDateTime(oldestMs)}).`,
      'ERESTORE',
    );
  }
}

/** Write contents next to the destination (inside .timestone/tmp), then rename over it. */
async function writeAtomically(ts, rel, buf) {
  const abs = toAbs(ts.root, rel);
  try {
    await fsp.mkdir(path.dirname(abs), { recursive: true });
  } catch (err) {
    throw new TimestoneError(`Can't recreate the folder for ${rel}: ${err.message}`, 'ERESTORE');
  }
  const tmp = path.join(ts.dir, 'tmp', `restore-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fsp.writeFile(tmp, buf, { flush: true });
    for (let attempt = 0; ; attempt++) {
      try {
        await fsp.rename(tmp, abs);
        return;
      } catch (err) {
        const locked = ['EBUSY', 'EPERM', 'EACCES'].includes(err.code);
        if (!locked) throw err;
        if (attempt >= 8) {
          throw new TimestoneError(`Can't replace ${rel}: another program (Word? Excel?) has it open. Close it and try again.`, 'ERESTORE');
        }
        await sleep(250);
      }
    }
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}

/**
 * Put one old version of a file on disk. Saves the current contents first. Returns
 * { changed: false } if the file already has exactly those contents.
 */
async function applyVersion(ts, rel, version, buf, { afterMs, alwaysMark }) {
  return ts.exclusive(rel, async () => {
    const cur = await ts.readCurrent(rel);
    if (cur.status === 'folder') throw new TimestoneError(`Can't restore ${rel}: there is a folder with that name now.`, 'ERESTORE');
    if (cur.status === 'skipped') {
      throw new TimestoneError(`Not touching ${rel}: its current version can't be saved first (${cur.reason}).`, 'ERESTORE');
    }
    if (cur.status === 'ok' && cur.hash === version.hash) return { changed: false };

    // 1. save what is there now
    let marker = null;
    const latest = ts.db.latest(rel);
    if (cur.status === 'ok') {
      await ts.store.put(cur.buf, cur.hash);
      if (alwaysMark || !latest || latest.kind === 'delete' || latest.hash !== cur.hash) {
        marker = ts.record({ path: rel, hash: cur.hash, size: cur.buf.length, kind: 'restore' });
      }
    } else if (latest && latest.kind !== 'delete') {
      marker = ts.record({ path: rel, kind: 'delete' });
    }

    // 2. put the old contents there
    await writeAtomically(ts, rel, buf);
    const row = ts.record({ path: rel, hash: version.hash, size: buf.length, kind: 'restore', time_ms: afterMs });
    return { changed: true, marker, row };
  });
}

/**
 * Restore one file to how it was at `timeMs`.
 * @returns {Promise<{path, unchanged?: boolean, from?: object, beforeMs?: number, restoredMs?: number}>}
 */
export async function restoreFile(ts, input, timeMs) {
  const rel = normalizeRel(ts, input);
  assertHistoryReaches(ts, timeMs);
  const version = ts.db.versionAt(rel, timeMs);
  if (!version) {
    throw new TimestoneError(`${rel} didn't exist yet at ${formatDateTime(timeMs)}, so there is nothing to restore.`, 'ERESTORE');
  }
  if (version.kind === 'delete') {
    throw new TimestoneError(`${rel} didn't exist at ${formatDateTime(timeMs)} (it had been deleted), so there is nothing to restore.`, 'ERESTORE');
  }
  const buf = await ts.store.get(version.hash); // checks the stored copy is intact before we touch anything

  const result = await applyVersion(ts, rel, version, buf, { alwaysMark: true });
  if (!result.changed) return { path: rel, unchanged: true, from: version };
  return {
    path: rel,
    from: version,
    beforeMs: result.marker ? result.marker.time_ms : result.row.time_ms - 1,
    restoredMs: result.row.time_ms,
  };
}

/** What a whole-folder restore to `timeMs` would do. Reads only the database, so it is instant. */
export function planFolderRestore(ts, timeMs) {
  assertHistoryReaches(ts, timeMs);
  const target = new Map();
  for (const row of ts.db.stateAt(timeMs)) {
    if (row.kind !== 'delete' && !ts.isIgnored(row.path)) target.set(ts.key(row.path), row);
  }
  const current = new Map(ts.db.liveFiles().map((row) => [ts.key(row.path), row]));

  const restore = [];
  const trash = [];
  let unchanged = 0;
  for (const [k, row] of target) {
    const now = current.get(k);
    if (!now) restore.push({ path: row.path, action: 'bring back', size: row.size, version: row });
    else if (now.hash !== row.hash) restore.push({ path: row.path, action: 'revert', size: row.size, version: row });
    else unchanged++;
  }
  for (const [k, row] of current) {
    if (!target.has(k)) trash.push({ path: row.path, size: row.size });
  }
  const byPath = (a, b) => a.path.localeCompare(b.path);
  return { timeMs, restore: restore.sort(byPath), trash: trash.sort(byPath), unchanged };
}

const stamp = (ms) => {
  const d = new Date(ms);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
};

/**
 * Restore the whole folder to `timeMs`. Safe by construction:
 *  1. every current file is saved first (if anything can't be saved, we stop before changing anything)
 *  2. files that didn't exist then are moved to .timestone/trash/<time>/
 *  3. each file's old version is written (atomically)
 * The moment just before is labelled on the timeline, so restoring to it undoes everything.
 */
export function restoreFolder(ts, timeMs) {
  const previous = folderLocks.get(ts) ?? Promise.resolve();
  const run = previous.then(() => restoreFolderNow(ts, timeMs));
  folderLocks.set(ts, run.catch(() => {}));
  return run;
}

async function restoreFolderNow(ts, timeMs) {
  assertHistoryReaches(ts, timeMs);
  const problems = [];
  const fail = (rel, err) => problems.push({ path: rel, message: err.message ?? String(err) });

  // Step 1: make the database match the disk exactly, so nothing unsaved can be overwritten.
  let preMs = ts.now();
  const onDisk = await ts.walk('');
  const paths = new Map();
  for (const rel of [...onDisk, ...ts.db.liveFiles().map((r) => r.path)]) paths.set(ts.key(rel), rel);
  for (const rel of paths.values()) {
    await ts.exclusive(rel, async () => {
      const cur = await ts.readCurrent(rel);
      const latest = ts.db.latest(rel);
      const tracked = latest && latest.kind !== 'delete';
      if (cur.status === 'ok') {
        if (!tracked || latest.hash !== cur.hash) {
          await ts.store.put(cur.buf, cur.hash);
          const row = ts.record({ path: rel, hash: cur.hash, size: cur.buf.length, kind: 'restore' });
          preMs = Math.max(preMs, row.time_ms);
        }
      } else if (cur.status === 'skipped') {
        if (tracked) fail(rel, new Error(`its current version can't be saved (${cur.reason})`));
      } else if (tracked) {
        const row = ts.record({ path: rel, kind: 'delete' });
        preMs = Math.max(preMs, row.time_ms);
      }
    });
  }
  if (problems.length > 0) {
    const list = problems.slice(0, 5).map((p) => `${p.path}: ${p.message}`).join('\n  ');
    const err = new TimestoneError(
      `Nothing was changed. Some files can't be saved first, so restoring could lose them:\n  ${list}` +
        (problems.length > 5 ? `\n  ...and ${problems.length - 5} more` : ''),
      'ERESTORE',
    );
    err.problems = problems;
    throw err;
  }

  const plan = planFolderRestore(ts, timeMs);
  const summary = { noop: false, timeMs, preMs, afterMs: preMs + 1, restored: 0, trashed: 0, unchanged: plan.unchanged, problems, trashDir: null };
  if (plan.restore.length === 0 && plan.trash.length === 0) return { ...summary, noop: true };

  ts.db.addLabel(preMs, `Before restore to ${formatDateTime(timeMs)}`);
  const afterMs = summary.afterMs;

  // Step 2: files that didn't exist then go to the trash (they stay recoverable).
  if (plan.trash.length > 0) {
    let dirName = stamp(preMs);
    for (let n = 2; await exists(path.join(ts.dir, 'trash', dirName)); n++) dirName = `${stamp(preMs)}-${n}`;
    const trashRoot = path.join(ts.dir, 'trash', dirName);
    summary.trashDir = path.join('.timestone', 'trash', dirName);
    for (const { path: rel } of plan.trash) {
      try {
        await ts.exclusive(rel, async () => {
          const cur = await ts.readCurrent(rel);
          if (cur.status === 'ok') {
            const latest = ts.db.latest(rel);
            await ts.store.put(cur.buf, cur.hash);
            if (!latest || latest.hash !== cur.hash) ts.record({ path: rel, hash: cur.hash, size: cur.buf.length, kind: 'restore' });
            const dest = toAbs(trashRoot, rel);
            await fsp.mkdir(path.dirname(dest), { recursive: true });
            await fsp.rename(toAbs(ts.root, rel), dest);
          } else if (cur.status === 'skipped') {
            throw new Error(`its current version can't be saved (${cur.reason})`);
          }
          const latest = ts.db.latest(rel);
          if (latest && latest.kind !== 'delete') ts.record({ path: rel, kind: 'delete', time_ms: afterMs });
          summary.trashed++;
        });
      } catch (err) {
        fail(rel, err.code === 'EBUSY' || err.code === 'EPERM' ? new Error('another program has it open') : err);
      }
    }
  }

  // Step 3: write the old versions.
  for (const { path: rel, version } of plan.restore) {
    try {
      const buf = await ts.store.get(version.hash);
      const result = await applyVersion(ts, rel, version, buf, { afterMs, alwaysMark: false });
      if (result.changed) summary.restored++;
    } catch (err) {
      fail(rel, err);
    }
  }
  return summary;
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}
