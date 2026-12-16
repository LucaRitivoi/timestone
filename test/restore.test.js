// Tests for restoring: round trips, "nothing is ever lost", undo, deleted files, trash, safety checks.
// They use a fake clock so every moment on the timeline is exactly where the test puts it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { restoreFile, restoreFolder, planFolderRestore } from '../src/restore.js';
import { tempFolder, write, remove, open, history, kinds, makeClock, folderContents } from './helpers.js';

/** A folder + engine + fake clock, cleaned up afterwards. */
function restoreTest(name, body, openOpts = {}) {
  test(name, async () => {
    const { dir, cleanup } = tempFolder('ts-restore');
    const clock = makeClock();
    const ts = open(dir, { now: clock.now, ...openOpts });
    try {
      await body({ dir, ts, clock });
    } finally {
      await ts.close().catch(() => {});
      cleanup();
    }
  });
}

/** Write a file and record it as a version, one minute after the previous step. Returns that moment. */
async function save(ts, dir, clock, rel, content) {
  clock.advance(60_000);
  write(dir, rel, content);
  await ts.snapshotPath(rel);
  return clock.t;
}
const read = (dir, rel) => fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8');
const storedText = async (ts, hash) => (await ts.store.get(hash)).toString();

// ------------------------------------------------------------------ one file

restoreTest('restoring a file brings back the old contents and saves the current version first', async ({ dir, ts, clock }) => {
  write(dir, 'essay.txt', 'v1');
  await ts.scan();
  const t1 = clock.t;
  await save(ts, dir, clock, 'essay.txt', 'v2');
  await save(ts, dir, clock, 'essay.txt', 'v3');
  clock.advance(60_000);

  const r = await restoreFile(ts, 'essay.txt', t1);
  assert.equal(read(dir, 'essay.txt'), 'v1');
  assert.deepEqual(kinds(ts, 'essay.txt'), ['baseline', 'modify', 'modify', 'restore', 'restore']);

  const rows = history(ts, 'essay.txt');
  assert.equal(await storedText(ts, rows[3].hash), 'v3', 'the version that was replaced is saved');
  assert.equal(await storedText(ts, rows[4].hash), 'v1');
  assert.equal(r.beforeMs, rows[3].time_ms);
  assert.equal(r.restoredMs, rows[4].time_ms);
  assert.ok(r.beforeMs < r.restoredMs, 'the moment just before is distinct from the restored moment');
});

restoreTest('undoing a restore (going back to the moment just before) gives back exactly what was replaced', async ({ dir, ts, clock }) => {
  write(dir, 'a.txt', 'one');
  await ts.scan();
  const t1 = clock.t;
  await save(ts, dir, clock, 'a.txt', 'two');
  clock.advance(1000);

  const r = await restoreFile(ts, 'a.txt', t1);
  assert.equal(read(dir, 'a.txt'), 'one');
  clock.advance(1000);
  await restoreFile(ts, 'a.txt', r.beforeMs); // undo
  assert.equal(read(dir, 'a.txt'), 'two');
});

restoreTest('a time between two versions restores the one that was current then', async ({ dir, ts, clock }) => {
  write(dir, 'a.txt', 'v1');
  await ts.scan();
  const t2 = await save(ts, dir, clock, 'a.txt', 'v2');
  await save(ts, dir, clock, 'a.txt', 'v3');
  await restoreFile(ts, 'a.txt', t2 + 30_000);
  assert.equal(read(dir, 'a.txt'), 'v2');
});

restoreTest('unsaved changes are saved before they are overwritten', async ({ dir, ts, clock }) => {
  write(dir, 'a.txt', 'recorded');
  await ts.scan();
  const t1 = clock.t;
  clock.advance(60_000);
  write(dir, 'a.txt', 'typed a second ago, timestone has not saved it yet');
  await restoreFile(ts, 'a.txt', t1);
  assert.equal(read(dir, 'a.txt'), 'recorded');
  const texts = await Promise.all(history(ts, 'a.txt').filter((r) => r.hash).map((r) => storedText(ts, r.hash)));
  assert.ok(texts.includes('typed a second ago, timestone has not saved it yet'));
});

restoreTest('restoring a deleted file brings it back, even into a folder that is gone', async ({ dir, ts, clock }) => {
  write(dir, 'docs/old/notes.txt', 'precious');
  await ts.scan();
  const t1 = clock.t;
  clock.advance(60_000);
  remove(dir, 'docs');
  await ts.snapshotPath('docs');
  assert.deepEqual(kinds(ts, 'docs/old/notes.txt'), ['baseline', 'delete']);
  clock.advance(60_000);

  await restoreFile(ts, 'docs/old/notes.txt', t1);
  assert.equal(read(dir, 'docs/old/notes.txt'), 'precious');
  assert.deepEqual(kinds(ts, 'docs/old/notes.txt'), ['baseline', 'delete', 'restore']);
});

restoreTest('restoring a file that already has those contents does nothing', async ({ dir, ts, clock }) => {
  write(dir, 'a.txt', 'same');
  await ts.scan();
  const before = history(ts, 'a.txt').length;
  const r = await restoreFile(ts, 'a.txt', clock.t);
  assert.equal(r.unchanged, true);
  assert.equal(history(ts, 'a.txt').length, before);
});

restoreTest('asking for a moment when the file did not exist is an error and touches nothing', async ({ dir, ts, clock }) => {
  write(dir, 'first.txt', 'x');
  await ts.scan();
  const early = clock.t;
  await save(ts, dir, clock, 'later.txt', 'new');
  const rowsBefore = history(ts, 'later.txt').length;
  await assert.rejects(restoreFile(ts, 'later.txt', early), { code: 'ERESTORE', message: /didn't exist yet/ });
  assert.equal(read(dir, 'later.txt'), 'new');
  assert.equal(history(ts, 'later.txt').length, rowsBefore);

  // ...or when it had been deleted at that moment
  clock.advance(60_000);
  remove(dir, 'later.txt');
  await ts.snapshotPath('later.txt');
  const whileDeleted = clock.t + 1000;
  clock.advance(5000);
  await assert.rejects(restoreFile(ts, 'later.txt', whileDeleted), { code: 'ERESTORE', message: /had been deleted/ });
  assert.equal(fs.existsSync(path.join(dir, 'later.txt')), false);
});

restoreTest('a moment before timestone started is refused', async ({ dir, ts, clock }) => {
  write(dir, 'a.txt', 'x');
  await ts.scan();
  await assert.rejects(restoreFile(ts, 'a.txt', clock.t - 3_600_000), { code: 'ERESTORE', message: /before timestone started/ });
});

restoreTest('a damaged stored version is detected before anything is changed', async ({ dir, ts, clock }) => {
  write(dir, 'a.txt', 'good old contents');
  await ts.scan();
  const t1 = clock.t;
  await save(ts, dir, clock, 'a.txt', 'current contents');
  fs.writeFileSync(ts.store.objectPath(history(ts, 'a.txt')[0].hash), 'garbage');
  const rowsBefore = history(ts, 'a.txt').length;
  await assert.rejects(restoreFile(ts, 'a.txt', t1), { code: 'ECORRUPT' });
  assert.equal(read(dir, 'a.txt'), 'current contents');
  assert.equal(history(ts, 'a.txt').length, rowsBefore);
});

restoreTest('paths that leave the folder, or are ignored, are refused', async ({ dir, ts, clock }) => {
  write(dir, 'a.txt', 'x');
  await ts.scan();
  for (const bad of ['../outside.txt', 'sub/../../outside.txt', '..\\outside.txt', '', '.', 'C:', '.timestone/db.sqlite', 'junk.tmp', 'node_modules/x.js']) {
    await assert.rejects(restoreFile(ts, bad, clock.t), { code: 'ERESTORE' }, `"${bad}" should be refused`);
  }
});

restoreTest('a folder where the file should go is not overwritten', async ({ dir, ts, clock }) => {
  write(dir, 'thing', 'was a file');
  await ts.scan();
  const t1 = clock.t;
  clock.advance(60_000);
  fs.rmSync(path.join(dir, 'thing'));
  fs.mkdirSync(path.join(dir, 'thing'));
  write(dir, 'thing/inside.txt', 'keep me');
  await assert.rejects(restoreFile(ts, 'thing', t1), { code: 'ERESTORE', message: /folder with that name/ });
  assert.equal(read(dir, 'thing/inside.txt'), 'keep me');
});

test('a file that is locked right now is not overwritten', async () => {
  const { dir, cleanup } = tempFolder('ts-restore');
  const clock = makeClock();
  let locked = false;
  const ts = open(dir, {
    now: clock.now,
    readFile: async (p) => {
      if (locked) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return fs.promises.readFile(p);
    },
  });
  try {
    write(dir, 'a.txt', 'v1');
    await ts.scan();
    const t1 = clock.t;
    await save(ts, dir, clock, 'a.txt', 'v2');
    locked = true;
    const rowsBefore = history(ts, 'a.txt').length;
    await assert.rejects(restoreFile(ts, 'a.txt', t1), { code: 'ERESTORE', message: /can't be saved first/ });
    assert.equal(read(dir, 'a.txt'), 'v2');
    assert.equal(history(ts, 'a.txt').length, rowsBefore);
  } finally {
    await ts.close();
    cleanup();
  }
});

restoreTest('a file\'s versions always move forward in time, even if the clock stands still', async ({ dir, ts }) => {
  write(dir, 'a.txt', 'one');
  await ts.snapshotPath('a.txt');
  write(dir, 'a.txt', 'two');
  await ts.snapshotPath('a.txt'); // same millisecond on the fake clock
  const times = history(ts, 'a.txt').map((r) => r.time_ms);
  assert.ok(times[1] > times[0]);
});

// ------------------------------------------------------------------ the whole folder

/** The scenario used by the folder tests. Returns the moment to go back to. */
async function folderScenario({ dir, ts, clock }) {
  write(dir, 'a.txt', 'a1');
  write(dir, 'b.txt', 'b1');
  write(dir, 'sub/c.txt', 'c1');
  await ts.scan();
  const goBackTo = clock.t + 30_000;
  await save(ts, dir, clock, 'a.txt', 'a2'); // changed
  clock.advance(60_000);
  remove(dir, 'b.txt'); // deleted
  await ts.snapshotPath('b.txt');
  await save(ts, dir, clock, 'd.txt', 'd1'); // new
  await save(ts, dir, clock, 'sub/e.txt', 'e1'); // new, in a folder
  clock.advance(60_000);
  return goBackTo;
}

restoreTest('whole-folder restore: old files back, new files moved to trash, nothing lost, and it can be undone', async (ctx) => {
  const { dir, ts, clock } = ctx;
  // things timestone doesn't track must be left strictly alone
  write(dir, 'node_modules/pkg/x.js', 'ignored');
  write(dir, 'keep.tmp', 'ignored too');
  const goBackTo = await folderScenario(ctx);
  const before = folderContents(dir);
  assert.equal(before['a.txt'], 'a2');

  const r = await restoreFolder(ts, goBackTo);
  assert.deepEqual(r.problems, []);
  assert.equal(r.restored, 2, 'a.txt reverted + b.txt brought back');
  assert.equal(r.trashed, 2, 'd.txt and sub/e.txt');

  assert.deepEqual(folderContents(dir), {
    'a.txt': 'a1',
    'b.txt': 'b1',
    'sub/c.txt': 'c1',
    'node_modules/pkg/x.js': 'ignored',
    'keep.tmp': 'ignored too',
  });
  // the new files are in the trash, not gone
  assert.equal(fs.readFileSync(path.join(dir, r.trashDir, 'd.txt'), 'utf8'), 'd1');
  assert.equal(fs.readFileSync(path.join(dir, r.trashDir, 'sub', 'e.txt'), 'utf8'), 'e1');
  // the moment before is labelled on the timeline
  assert.match(ts.db.labels().at(-1).text, /^Before restore to /);
  assert.equal(ts.db.labels().at(-1).time_ms, r.preMs);

  // undo: going back to the moment just before gives back exactly the folder we had
  clock.advance(60_000);
  const undo = await restoreFolder(ts, r.preMs);
  assert.deepEqual(undo.problems, []);
  assert.deepEqual(folderContents(dir), before);
});

restoreTest('the plan shows what a whole-folder restore will do, without doing it', async (ctx) => {
  const { dir, ts } = ctx;
  const goBackTo = await folderScenario(ctx);
  const before = folderContents(dir);
  const plan = planFolderRestore(ts, goBackTo);
  assert.deepEqual(plan.restore.map((p) => [p.path, p.action]), [['a.txt', 'revert'], ['b.txt', 'bring back']]);
  assert.deepEqual(plan.trash.map((p) => p.path), ['d.txt', 'sub/e.txt']);
  assert.equal(plan.unchanged, 1);
  assert.deepEqual(folderContents(dir), before, 'planning changes nothing');
});

restoreTest('whole-folder restore saves unsaved changes first', async (ctx) => {
  const { dir, ts, clock } = ctx;
  const goBackTo = await folderScenario(ctx);
  write(dir, 'a.txt', 'a3: typed just now, not yet saved by timestone');
  write(dir, 'brand-new.txt', 'created just now, not yet saved');
  clock.advance(1000);
  const r = await restoreFolder(ts, goBackTo);
  assert.equal(read(dir, 'a.txt'), 'a1');
  assert.equal(fs.existsSync(path.join(dir, 'brand-new.txt')), false);
  assert.equal(fs.readFileSync(path.join(dir, r.trashDir, 'brand-new.txt'), 'utf8'), 'created just now, not yet saved');
  const texts = await Promise.all(history(ts, 'a.txt').filter((v) => v.hash).map((v) => storedText(ts, v.hash)));
  assert.ok(texts.includes('a3: typed just now, not yet saved by timestone'));
  // and undo brings both back
  clock.advance(1000);
  await restoreFolder(ts, r.preMs);
  assert.equal(read(dir, 'a.txt'), 'a3: typed just now, not yet saved by timestone');
  assert.equal(read(dir, 'brand-new.txt'), 'created just now, not yet saved');
});

restoreTest('whole-folder restore leaves files timestone never saved (too big) alone', async (ctx) => {
  const { dir, ts } = ctx;
  await ts.close();
  fs.writeFileSync(path.join(dir, '.timestone', 'config.json'), JSON.stringify({ ignore: ['.timestone/'], maxFileSizeMB: 0.001 }));
  const small = open(dir, { now: ctx.clock.now });
  try {
    write(dir, 'a.txt', 'a1');
    write(dir, 'huge.bin', 'x'.repeat(5000));
    await small.scan();
    const t1 = ctx.clock.t;
    await save(small, dir, ctx.clock, 'a.txt', 'a2');
    write(dir, 'new.txt', 'n');
    await small.snapshotPath('new.txt');
    await restoreFolder(small, t1);
    assert.equal(read(dir, 'a.txt'), 'a1');
    assert.equal(read(dir, 'huge.bin'), 'x'.repeat(5000), 'untracked big file is untouched');
    assert.equal(fs.existsSync(path.join(dir, 'new.txt')), false);
  } finally {
    await small.close();
  }
});

test('whole-folder restore changes nothing at all if some current file cannot be saved first', async () => {
  const { dir, cleanup } = tempFolder('ts-restore');
  const clock = makeClock();
  let locked = null;
  const ts = open(dir, {
    now: clock.now,
    readFile: async (p) => {
      if (locked && p.endsWith(locked)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return fs.promises.readFile(p);
    },
  });
  try {
    write(dir, 'a.txt', 'a1');
    write(dir, 'locked.docx', 'l1');
    await ts.scan();
    const t1 = clock.t;
    await save(ts, dir, clock, 'a.txt', 'a2');
    write(dir, 'extra.txt', 'extra');
    await ts.snapshotPath('extra.txt');
    locked = 'locked.docx';
    const before = folderContents(dir);
    await assert.rejects(restoreFolder(ts, t1), { code: 'ERESTORE', message: /Nothing was changed.*locked\.docx/s });
    assert.deepEqual(folderContents(dir), before);
    assert.equal(fs.existsSync(path.join(dir, '.timestone', 'trash')), false);
    assert.equal(ts.db.labels().length, 0);
  } finally {
    await ts.close();
    cleanup();
  }
});

restoreTest('whole-folder restore to the present state is a no-op (no label, no rows)', async (ctx) => {
  const { ts, clock } = ctx;
  await folderScenario(ctx);
  const rows = ts.db.stats().versions;
  const r = await restoreFolder(ts, clock.t);
  assert.equal(r.noop, true);
  assert.equal(ts.db.stats().versions, rows);
  assert.equal(ts.db.labels().length, 0);
});

restoreTest('a damaged old version is reported for that file; the rest still restores', async (ctx) => {
  const { dir, ts } = ctx;
  const goBackTo = await folderScenario(ctx);
  const b = history(ts, 'b.txt')[0];
  fs.writeFileSync(ts.store.objectPath(b.hash), 'garbage');
  const r = await restoreFolder(ts, goBackTo);
  assert.equal(r.problems.length, 1);
  assert.equal(r.problems[0].path, 'b.txt');
  assert.equal(read(dir, 'a.txt'), 'a1', 'other files were still restored');
  assert.equal(fs.existsSync(path.join(dir, 'b.txt')), false);
});

restoreTest('whole-folder restore to before timestone started is refused', async ({ dir, ts, clock }) => {
  write(dir, 'a.txt', 'x');
  await ts.scan();
  await assert.rejects(restoreFolder(ts, clock.t - 3_600_000), { code: 'ERESTORE', message: /before timestone started/ });
  assert.equal(read(dir, 'a.txt'), 'x');
});
