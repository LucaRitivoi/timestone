// Tests for retention / prune. The thing that matters: old versions get thinned out, but the newest
// version of every file, baselines, restores and their neighbours, and labelled moments are NEVER removed,
// every version that is kept can still be read back, and nothing outside .timestone is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { prune } from '../src/prune.js';
import { restoreFile } from '../src/restore.js';
import { tempFolder, write, open, history, allVersions, objectCount, folderContents } from './helpers.js';

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const local = (y, mo, d, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

/** A folder with an engine whose clock the test sets; save(rel, text, atMs) records one version. */
async function setup(openOpts = {}) {
  const { dir, cleanup } = tempFolder('ts-prune');
  const clock = { t: local(2026, 1, 1) };
  const ts = open(dir, { now: () => clock.t, autoPrune: false, ...openOpts });
  const save = async (rel, text, atMs) => {
    clock.t = atMs;
    write(dir, rel, text);
    const rows = await ts.snapshotPath(rel);
    assert.equal(rows.length, 1, `expected a new version of ${rel}`);
    return rows[0];
  };
  const times = (rel) => history(ts, rel).map((v) => v.time_ms);
  return { dir, ts, clock, save, times, done: async () => { await ts.close().catch(() => {}); cleanup(); } };
}

test('keeps every version of the last 24 hours', async () => {
  const { ts, clock, save, times, done } = await setup();
  try {
    const now = local(2026, 6, 1);
    const stamps = [];
    for (let i = 0; i < 12; i++) {
      stamps.push(now - 23 * HOUR + i * 4 * 60_000); // 12 saves within a few minutes of each other, still under 24 h old
      await save('a.txt', `v${i}`, stamps[i]);
    }
    clock.t = now;
    const result = await prune(ts, { now });
    assert.equal(result.removedVersions, 0);
    assert.deepEqual(times('a.txt'), stamps);
  } finally {
    await done();
  }
});

test('older than a day: one version per hour (the newest of that hour)', async () => {
  const { ts, save, times, done } = await setup();
  try {
    const now = local(2026, 6, 10, 12);
    const hourA = local(2026, 6, 7, 9); // 3 days ago: four saves in one hour
    for (let i = 0; i < 4; i++) await save('a.txt', `a${i}`, hourA + i * 10 * 60_000);
    const hourB = local(2026, 6, 7, 10);
    await save('a.txt', 'b0', hourB + 5 * 60_000);
    await save('a.txt', 'b1', hourB + 15 * 60_000);
    await save('a.txt', 'latest', now - 60_000);

    const result = await prune(ts, { now });
    assert.equal(result.removedVersions, 4); // 3 of hour A, 1 of hour B
    assert.deepEqual(times('a.txt'), [hourA + 30 * 60_000, hourB + 15 * 60_000, now - 60_000]);
  } finally {
    await done();
  }
});

test('older than a week: one per day; older than 90 days: one per week', async () => {
  const { ts, save, times, done } = await setup();
  try {
    const now = local(2026, 7, 1, 12);
    // 20 days ago, one calendar day: three saves -> one stays
    const day = local(2026, 6, 11, 8);
    for (let i = 0; i < 3; i++) await save('a.txt', `d${i}`, day + i * 3 * HOUR);
    // 120+ days ago: a whole week of saves (Mon..Fri, in March 2026) -> one stays; the next week's save is separate
    const monday = local(2026, 3, 2, 10);
    for (let i = 0; i < 5; i++) await save('w.txt', `w${i}`, monday + i * DAY);
    await save('w.txt', 'next-week', monday + 8 * DAY);
    await save('a.txt', 'latest', now - 1000);
    await save('w.txt', 'latest', now - 1000);

    await prune(ts, { now });
    assert.deepEqual(times('a.txt'), [day + 6 * HOUR, now - 1000]);
    assert.deepEqual(times('w.txt'), [monday + 4 * DAY, monday + 8 * DAY, now - 1000]);
  } finally {
    await done();
  }
});

test('never removes: the newest version of a file, baselines, or a deleted file\'s last row', async () => {
  const { dir, ts, clock, save, done } = await setup();
  try {
    // baseline of two files
    write(dir, 'old.txt', 'ancient');
    write(dir, 'gone.txt', 'will be deleted');
    clock.t = local(2026, 1, 1);
    await ts.scan();
    const baselineRows = allVersions(ts).filter((v) => v.kind === 'baseline');
    assert.equal(baselineRows.length, 2);
    // gone.txt: a few edits, then deleted, all long ago
    await save('gone.txt', 'g1', local(2026, 1, 3, 9));
    await save('gone.txt', 'g2', local(2026, 1, 3, 9, 20));
    clock.t = local(2026, 1, 3, 10);
    fs.rmSync(`${dir}/gone.txt`);
    await ts.snapshotPath('gone.txt');

    const now = local(2026, 8, 1);
    await prune(ts, { now });
    assert.equal(history(ts, 'old.txt').length, 1); // its only (newest, baseline) version
    // the baseline stays, the delete is the newest row, g1 was thinned out, and g2, the file's LAST
    // contents before it was deleted, stays too: a deleted file can always be brought back
    const rows = history(ts, 'gone.txt');
    assert.deepEqual(rows.map((v) => v.kind), ['baseline', 'modify', 'delete']);
    assert.equal((await ts.store.get(rows[1].hash)).toString(), 'g2');
  } finally {
    await done();
  }
});

test('a file edited and then deleted within the same hour keeps its last contents (the delete never replaces them)', async () => {
  const { dir, ts, clock, save, done } = await setup();
  try {
    const hour = local(2026, 5, 4, 10);
    await save('essay.txt', 'first draft', hour + 5 * 60_000);
    await save('essay.txt', 'the final essay', hour + 20 * 60_000);
    clock.t = hour + 30 * 60_000;
    fs.rmSync(`${dir}/essay.txt`);
    await ts.snapshotPath('essay.txt'); // deleted at 10:30
    // some other file is saved later, so the clock has moved on a day
    await save('other.txt', 'x', local(2026, 5, 5, 12));
    const old = new Date(Date.now() - 3600e3); // let the objects be old enough for a prune to remove
    for (const o of ts.store.list()) fs.utimesSync(ts.store.objectPath(o.hash), old, old);

    await prune(ts, { now: local(2026, 5, 6, 12) });
    const rows = history(ts, 'essay.txt');
    assert.deepEqual(rows.map((v) => v.kind), ['modify', 'delete']);
    assert.equal((await ts.store.get(rows[0].hash)).toString(), 'the final essay'); // still readable, so restorable
    await restoreFile(ts, 'essay.txt', rows[0].time_ms);
    assert.equal(fs.readFileSync(`${dir}/essay.txt`, 'utf8'), 'the final essay');
  } finally {
    await done();
  }
});

test('never removes a restore, or the versions right next to it', async () => {
  const { dir, ts, clock, save, done } = await setup();
  try {
    const day = local(2026, 2, 1, 9);
    const v1 = await save('a.txt', 'one', day);
    await save('a.txt', 'two', day + 10 * 60_000);
    await save('a.txt', 'three', day + 20 * 60_000); // all in the same hour, long ago
    clock.t = local(2026, 2, 1, 9, 40);
    await restoreFile(ts, 'a.txt', v1.time_ms); // marks "three" as a restore row, then writes "one" back as another
    await save('a.txt', 'four', day + 50 * 60_000);
    await save('a.txt', 'latest', local(2026, 7, 31));

    const before = history(ts, 'a.txt');
    const restoreIdx = before.map((v) => v.kind).indexOf('restore');
    assert.ok(restoreIdx > 0);
    const protectedIds = new Set(before.slice(restoreIdx - 1, restoreIdx + 3).filter(Boolean).map((v) => v.id));
    await prune(ts, { now: local(2026, 8, 1) });
    const kept = new Set(history(ts, 'a.txt').map((v) => v.id));
    for (const id of protectedIds) assert.ok(kept.has(id), `version ${id} next to a restore was pruned`);
    assert.equal(fs.readFileSync(`${dir}/a.txt`, 'utf8'), 'latest'); // the owner's file is exactly as it was
  } finally {
    await done();
  }
});

test('never removes the files as they were at a labelled moment', async () => {
  const { ts, save, times, done } = await setup();
  try {
    const hour = local(2026, 3, 5, 9);
    await save('a.txt', 'a1', hour);
    await save('a.txt', 'a2', hour + 10 * 60_000);
    await save('a.txt', 'a3', hour + 20 * 60_000);
    await save('b.txt', 'b1', hour + 5 * 60_000);
    await save('b.txt', 'b2', hour + 25 * 60_000);
    ts.db.addLabel(hour + 12 * 60_000, 'before teacher feedback'); // a2 and b1 were the files at that moment
    await save('a.txt', 'latest', local(2026, 8, 1) - 1000);
    await save('b.txt', 'latest', local(2026, 8, 1) - 1000);

    await prune(ts, { now: local(2026, 8, 1) });
    assert.ok(times('a.txt').includes(hour + 10 * 60_000), 'a2 (the file at the labelled moment) must stay');
    assert.ok(times('b.txt').includes(hour + 5 * 60_000), 'b1 (the file at the labelled moment) must stay');
    assert.equal(times('a.txt').includes(hour), false); // a1 is not needed by anything: it goes
  } finally {
    await done();
  }
});

test('deletes contents no version uses any more, keeps shared contents, and everything left can be read back', async () => {
  const { ts, save, done } = await setup();
  try {
    const hour = local(2026, 4, 1, 9);
    await save('a.txt', 'shared contents', hour);
    await save('a.txt', 'only in a pruned version', hour + 10 * 60_000);
    await save('a.txt', 'kept', hour + 20 * 60_000);
    await save('b.txt', 'shared contents', local(2026, 8, 1) - 5000); // the same text lives on in another file's newest version
    await save('a.txt', 'latest', local(2026, 8, 1) - 1000);
    const objectsBefore = objectCount(ts);
    // objects were just written: pretend they are old enough that a prune may remove them
    const old = new Date(Date.now() - 3600e3);
    for (const o of ts.store.list()) fs.utimesSync(ts.store.objectPath(o.hash), old, old);

    const result = await prune(ts, { now: local(2026, 8, 1) });
    assert.equal(result.removedVersions, 2);
    // "only in a pruned version" is gone for good; "shared contents" stays because b.txt's newest version uses it
    assert.equal(result.removedObjects, 1);
    assert.equal(objectCount(ts), objectsBefore - 1);
    for (const row of allVersions(ts)) {
      if (row.hash) assert.equal((await ts.store.get(row.hash)).length, row.size); // hash checked on read
    }
  } finally {
    await done();
  }
});

test('a dry run reports the plan and changes nothing', async () => {
  const { ts, save, done } = await setup();
  try {
    const hour = local(2026, 4, 1, 9);
    for (let i = 0; i < 5; i++) await save('a.txt', `v${i}`, hour + i * 60_000);
    await save('a.txt', 'latest', local(2026, 8, 1) - 1000);
    const rowsBefore = JSON.stringify(allVersions(ts));
    const objectsBefore = objectCount(ts);
    const result = await prune(ts, { now: local(2026, 8, 1), dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.removedVersions, 4);
    assert.equal(JSON.stringify(allVersions(ts)), rowsBefore);
    assert.equal(objectCount(ts), objectsBefore);
  } finally {
    await done();
  }
});

test('objects that were used a moment ago are never removed (a save may be about to point at them)', async () => {
  const { ts, save, done } = await setup();
  try {
    await save('a.txt', 'v', local(2026, 8, 1) - 1000);
    const fresh = await ts.store.put(Buffer.from('written just now, no version yet'));
    const stale = await ts.store.put(Buffer.from('an old orphan nobody points to'));
    const old = new Date(Date.now() - 3600e3);
    fs.utimesSync(ts.store.objectPath(stale), old, old);

    const result = await prune(ts, { now: local(2026, 8, 1) });
    assert.equal(ts.store.has(fresh), true);
    assert.equal(ts.store.has(stale), false);
    assert.equal(result.removedObjects, 1);
  } finally {
    await done();
  }
});

test('running prune twice removes nothing the second time, and never touches the owner\'s files', async () => {
  const { dir, ts, save, done } = await setup();
  try {
    const hour = local(2026, 4, 1, 9);
    for (let i = 0; i < 6; i++) await save('docs/a.txt', `v${i}`, hour + i * 60_000);
    await save('docs/a.txt', 'latest', local(2026, 8, 1) - 1000);
    const filesBefore = folderContents(dir);
    const first = await prune(ts, { now: local(2026, 8, 1) });
    assert.ok(first.removedVersions > 0);
    const second = await prune(ts, { now: local(2026, 8, 1) });
    assert.equal(second.removedVersions, 0);
    assert.deepEqual(folderContents(dir), filesBefore);
  } finally {
    await done();
  }
});

test('while watching, prune runs by itself about once a day, and never on the first day', async () => {
  const { dir, ts, clock, save, done } = await setup({ autoPrune: undefined }); // undefined = use config.json (on by default)
  try {
    const hour = local(2026, 4, 1, 9);
    for (let i = 0; i < 5; i++) await save('a.txt', `v${i}`, hour + i * 60_000);
    clock.t = local(2026, 8, 1);
    await ts.start();
    assert.equal(history(ts, 'a.txt').length, 5, 'nothing is pruned the first time we see a folder');
    assert.equal(ts.pruning, null);
    await ts.close();

    clock.t += 25 * HOUR; // the next day
    const again = open(dir, { now: () => clock.t });
    try {
      await again.start();
      await again.pruning;
      assert.equal(history(again, 'a.txt').length, 1);
    } finally {
      await again.close();
    }
  } finally {
    await done();
  }
});

test('the retention rules can be changed in config.json', async () => {
  const { dir, ts, save, done } = await setup();
  try {
    await ts.close();
    fs.writeFileSync(`${dir}/.timestone/config.json`, JSON.stringify({ retention: { keepAllHours: 24 * 60, hourlyDays: 90, dailyDays: 365 } }));
    const clock = { t: local(2026, 1, 1) };
    const ts2 = open(dir, { now: () => clock.t, autoPrune: false });
    try {
      assert.equal(ts2.config.retention.keepAllHours, 1440);
      const hour = local(2026, 6, 1, 9);
      for (let i = 0; i < 4; i++) {
        clock.t = hour + i * 60_000;
        write(dir, 'a.txt', `v${i}`);
        await ts2.snapshotPath('a.txt');
      }
      const result = await prune(ts2, { now: hour + 10 * DAY }); // 10 days is inside the (longer) keep-everything window
      assert.equal(result.removedVersions, 0);
    } finally {
      await ts2.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
