// Tests for the core engine: baseline, catch-up, live watching, debounce, atomic saves,
// deletes, renames, dedupe, ignored files, locked files, status. All in temporary folders.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Timestone } from '../src/engine.js';
import { tempFolder, write, remove, open, history, allVersions, kinds, sleep, waitFor, objectCount, makeClock, FAST } from './helpers.js';

/** Run a test body with a fresh folder; always closes the engine and cleans up. */
function folderTest(name, body, openOpts) {
  test(name, async () => {
    const { dir, cleanup } = tempFolder();
    const ts = open(dir, openOpts);
    try {
      await body({ dir, ts });
    } finally {
      await ts.close().catch(() => {});
      cleanup();
    }
  });
}

const settle = () => sleep(FAST.debounceMs * 4);

// ------------------------------------------------------------------ baseline and catch-up

folderTest('first run takes a baseline of every file (including nested, spaces, unicode)', async ({ dir, ts }) => {
  write(dir, 'a.txt', 'A');
  write(dir, 'my essays/draft one.txt', 'draft');
  write(dir, 'deep/er/still/note.md', 'note');
  write(dir, 'café ✓/日本語.txt', 'unicode');
  write(dir, 'empty.txt', '');

  const result = await ts.scan();
  assert.equal(result.baseline, true);
  assert.equal(result.baselined, 5);
  assert.deepEqual(
    allVersions(ts).map((v) => v.kind),
    Array(5).fill('baseline'),
  );
  assert.deepEqual(
    allVersions(ts).map((v) => v.path).sort(),
    ['a.txt', 'café ✓/日本語.txt', 'deep/er/still/note.md', 'empty.txt', 'my essays/draft one.txt'].sort(),
  );
  // contents are really retrievable
  const row = history(ts, 'my essays/draft one.txt')[0];
  assert.equal((await ts.store.get(row.hash)).toString(), 'draft');
  assert.equal(row.size, 5);
});

folderTest('scanning again with nothing changed records nothing', async ({ dir, ts }) => {
  write(dir, 'a.txt', 'A');
  await ts.scan();
  const before = allVersions(ts).length;
  const again = await ts.scan();
  assert.equal(again.baseline, false);
  assert.deepEqual([again.added, again.modified, again.deleted], [0, 0, 0]);
  assert.equal(allVersions(ts).length, before);
});

test('catch-up after downtime records changes, additions and deletions', async () => {
  const { dir, cleanup } = tempFolder();
  try {
    let ts = open(dir);
    write(dir, 'keep.txt', 'same');
    write(dir, 'change.txt', 'v1');
    write(dir, 'gone.txt', 'bye');
    write(dir, 'folder/gone-too.txt', 'bye too');
    await ts.start();
    await ts.close(); // timestone is now "off"

    write(dir, 'change.txt', 'v2');
    write(dir, 'new.txt', 'hello');
    remove(dir, 'gone.txt');
    remove(dir, 'folder');

    ts = open(dir);
    const result = await ts.start();
    assert.equal(result.baseline, false);
    assert.equal(result.added, 1);
    assert.equal(result.modified, 1);
    assert.equal(result.deleted, 2);
    assert.deepEqual(kinds(ts, 'keep.txt'), ['baseline']);
    assert.deepEqual(kinds(ts, 'change.txt'), ['baseline', 'modify']);
    assert.deepEqual(kinds(ts, 'new.txt'), ['add']);
    assert.deepEqual(kinds(ts, 'gone.txt'), ['baseline', 'delete']);
    assert.deepEqual(kinds(ts, 'folder/gone-too.txt'), ['baseline', 'delete']);
    await ts.close();
  } finally {
    cleanup();
  }
});

// ------------------------------------------------------------------ live watching

folderTest('a saved change becomes a new version; re-saving identical content does not', async ({ dir, ts }) => {
  write(dir, 'notes.txt', 'one');
  await ts.start();
  write(dir, 'notes.txt', 'two');
  await waitFor(() => history(ts, 'notes.txt').length === 2, 5000, 'modify version');
  assert.deepEqual(kinds(ts, 'notes.txt'), ['baseline', 'modify']);

  write(dir, 'notes.txt', 'two'); // same contents again
  await settle();
  assert.equal(history(ts, 'notes.txt').length, 2);
});

folderTest('a new file becomes an "add" version', async ({ dir, ts }) => {
  await ts.start();
  write(dir, 'sub/new.txt', 'fresh');
  await waitFor(() => history(ts, 'sub/new.txt').length === 1, 5000, 'add version');
  assert.deepEqual(kinds(ts, 'sub/new.txt'), ['add']);
  assert.equal((await ts.store.get(history(ts, 'sub/new.txt')[0].hash)).toString(), 'fresh');
});

folderTest('a save made in several steps becomes ONE version', async ({ dir, ts }) => {
  write(dir, 'big.txt', 'start');
  await ts.start();
  const file = path.join(dir, 'big.txt');
  // like an editor that writes in pieces, with pauses shorter than the quiet period
  fs.writeFileSync(file, 'p1');
  await sleep(FAST.debounceMs / 3);
  fs.appendFileSync(file, '-p2');
  await sleep(FAST.debounceMs / 3);
  fs.appendFileSync(file, '-p3');
  await sleep(FAST.debounceMs / 3);
  fs.appendFileSync(file, '-done');

  await waitFor(() => history(ts, 'big.txt').length >= 2, 5000, 'modify version');
  await settle();
  const rows = history(ts, 'big.txt');
  assert.equal(rows.length, 2, 'baseline + exactly one modify');
  assert.equal((await ts.store.get(rows[1].hash)).toString(), 'p1-p2-p3-done');
});

folderTest('an atomic save (temp file, then rename over the original) is one version and never stores the temp file', async ({ dir, ts }) => {
  write(dir, 'report.docx', 'old contents');
  await ts.start();

  // the way many editors save: write "report.docx.x7Qz" then rename it over the original
  const temp = path.join(dir, 'report.docx.x7Qz');
  fs.writeFileSync(temp, 'new contents');
  fs.renameSync(temp, path.join(dir, 'report.docx'));

  await waitFor(() => history(ts, 'report.docx').length === 2, 5000, 'modify version');
  await settle();
  assert.deepEqual(kinds(ts, 'report.docx'), ['baseline', 'modify']);
  assert.equal((await ts.store.get(history(ts, 'report.docx')[1].hash)).toString(), 'new contents');
  assert.deepEqual(
    allVersions(ts).map((v) => v.path),
    ['report.docx', 'report.docx'],
    'the temp name must not appear in the history',
  );
});

folderTest('a deleted file gets a "delete" version and its contents stay in the store', async ({ dir, ts }) => {
  write(dir, 'draft.txt', 'important words');
  await ts.start();
  remove(dir, 'draft.txt');
  await waitFor(() => history(ts, 'draft.txt').length === 2, 5000, 'delete version');
  const rows = history(ts, 'draft.txt');
  assert.equal(rows[1].kind, 'delete');
  assert.equal(rows[1].hash, null);
  // the old contents are still there
  assert.equal((await ts.store.get(rows[0].hash)).toString(), 'important words');
});

folderTest('a file that is deleted and comes back is recorded as an "add" again', async ({ dir, ts }) => {
  write(dir, 'a.txt', 'v1');
  await ts.start();
  remove(dir, 'a.txt');
  await waitFor(() => history(ts, 'a.txt').length === 2, 5000, 'delete');
  write(dir, 'a.txt', 'v1'); // exactly the same contents as before
  await waitFor(() => history(ts, 'a.txt').length === 3, 5000, 'add');
  assert.deepEqual(kinds(ts, 'a.txt'), ['baseline', 'delete', 'add']);
});

folderTest('deleting a whole folder records a delete for every file inside', async ({ dir, ts }) => {
  write(dir, 'proj/a.txt', 'a');
  write(dir, 'proj/sub/b.txt', 'b');
  write(dir, 'other.txt', 'o');
  await ts.start();
  remove(dir, 'proj');
  await waitFor(() => kinds(ts, 'proj/a.txt').includes('delete') && kinds(ts, 'proj/sub/b.txt').includes('delete'), 5000, 'deletes');
  assert.deepEqual(kinds(ts, 'other.txt'), ['baseline']);
});

folderTest('a rename is a delete of the old name plus an add of the new one', async ({ dir, ts }) => {
  write(dir, 'old name.txt', 'same contents');
  await ts.start();
  fs.renameSync(path.join(dir, 'old name.txt'), path.join(dir, 'new name.txt'));
  await waitFor(() => kinds(ts, 'old name.txt').includes('delete') && kinds(ts, 'new name.txt').includes('add'), 5000, 'rename');
  assert.deepEqual(kinds(ts, 'old name.txt'), ['baseline', 'delete']);
  assert.deepEqual(kinds(ts, 'new name.txt'), ['add']);
  assert.equal(objectCount(ts), 1, 'the contents are stored once');
});

folderTest('renaming a folder moves its files (delete old paths, add new ones)', async ({ dir, ts }) => {
  write(dir, 'before/x.txt', 'x');
  write(dir, 'before/inner/y.txt', 'y');
  await ts.start();
  fs.renameSync(path.join(dir, 'before'), path.join(dir, 'after'));
  await waitFor(
    () => kinds(ts, 'after/x.txt').includes('add') && kinds(ts, 'after/inner/y.txt').includes('add') && kinds(ts, 'before/x.txt').includes('delete'),
    5000,
    'folder rename',
  );
  assert.ok(kinds(ts, 'before/inner/y.txt').includes('delete'));
});

folderTest('a folder copied in from elsewhere has all its files saved', async ({ dir, ts }) => {
  const outside = tempFolder('ts-outside');
  try {
    write(outside.dir, 'pics/1.txt', 'one');
    write(outside.dir, 'pics/deep/2.txt', 'two');
    await ts.start();
    fs.cpSync(path.join(outside.dir, 'pics'), path.join(dir, 'pics'), { recursive: true });
    await waitFor(() => history(ts, 'pics/1.txt').length === 1 && history(ts, 'pics/deep/2.txt').length === 1, 5000, 'copied files');
  } finally {
    outside.cleanup();
  }
});

folderTest('identical contents in different files are stored once (dedupe)', async ({ dir, ts }) => {
  write(dir, 'one.txt', 'same bytes');
  write(dir, 'two.txt', 'same bytes');
  write(dir, 'copy of one.txt', 'same bytes');
  write(dir, 'different.txt', 'other bytes');
  await ts.scan();
  assert.equal(allVersions(ts).length, 4);
  assert.equal(objectCount(ts), 2);
});

// ------------------------------------------------------------------ ignored and oversized files

folderTest('ignored files are never saved', async ({ dir, ts }) => {
  await ts.start();
  const ignoredFiles = [
    '.git/HEAD',
    'node_modules/pkg/index.js',
    '~$report.docx',
    'scratch.tmp',
    'scratch.temp',
    '.~lock.doc.odt#',
    'f.swp',
    'f.swo',
    'backup~',
    '.DS_Store',
    'Thumbs.db',
    'desktop.ini',
  ];
  for (const rel of ignoredFiles) write(dir, rel, 'junk');
  write(dir, 'real.txt', 'keep me');
  await waitFor(() => history(ts, 'real.txt').length === 1, 5000, 'real file');
  await settle();
  assert.deepEqual(
    allVersions(ts).map((v) => v.path),
    ['real.txt'],
  );
});

folderTest('files over the size limit are skipped and logged', async ({ dir, ts }) => {
  // 1 KB limit, set through config.json like a real owner would
  await ts.close();
  fs.writeFileSync(path.join(dir, '.timestone', 'config.json'), JSON.stringify({ ignore: ['.timestone/'], maxFileSizeMB: 1 / 1024 }));
  const small = open(dir);
  const logs = [];
  small.on('log', (l) => logs.push(l));
  try {
    write(dir, 'small.txt', 'tiny');
    write(dir, 'huge.bin', Buffer.alloc(5000, 1));
    await small.scan();
    assert.deepEqual(
      allVersions(small).map((v) => v.path),
      ['small.txt'],
    );
    assert.ok(logs.some((l) => l.level === 'skip' && l.message.includes('huge.bin')));
  } finally {
    await small.close();
  }
});

folderTest('editing config.json changes what is ignored', async ({ dir, ts }) => {
  await ts.close();
  fs.writeFileSync(path.join(dir, '.timestone', 'config.json'), JSON.stringify({ ignore: ['*.psd'], maxFileSizeMB: 50 }));
  const custom = open(dir);
  try {
    write(dir, 'art.psd', 'p');
    write(dir, 'x.tmp', 'now kept, because config replaced the defaults');
    await custom.scan();
    assert.deepEqual(
      allVersions(custom).map((v) => v.path),
      ['x.tmp'],
    );
  } finally {
    await custom.close();
  }
});

// ------------------------------------------------------------------ locked files

test('a file locked for a moment is saved once it is released', async () => {
  const { dir, cleanup } = tempFolder();
  let attempts = 0;
  const ts = open(dir, {
    lockRetryTotalMs: 2000,
    readFile: async (p) => {
      if (attempts++ < 3) throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
      return fs.promises.readFile(p);
    },
  });
  try {
    write(dir, 'locked.docx', 'finally readable');
    const versions = await ts.snapshotPath('locked.docx');
    assert.equal(attempts, 4);
    assert.equal(versions.length, 1);
    assert.equal((await ts.store.get(versions[0].hash)).toString(), 'finally readable');
  } finally {
    await ts.close();
    cleanup();
  }
});

test('a file that stays locked is skipped and logged, not crashed on', async () => {
  const { dir, cleanup } = tempFolder();
  const ts = open(dir, {
    lockRetryTotalMs: 150,
    readFile: async () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    },
  });
  const logs = [];
  const skips = [];
  ts.on('log', (l) => logs.push(l));
  ts.on('skip', (s) => skips.push(s));
  try {
    write(dir, 'stuck.xlsx', 'data');
    assert.deepEqual(await ts.snapshotPath('stuck.xlsx'), []);
    assert.equal(allVersions(ts).length, 0);
    assert.equal(skips.length, 1);
    assert.ok(logs.some((l) => l.level === 'skip' && l.message.includes('stuck.xlsx')));
    assert.ok(fs.readFileSync(path.join(dir, '.timestone', 'timestone.log'), 'utf8').includes('stuck.xlsx'));
  } finally {
    await ts.close();
    cleanup();
  }
});

// ------------------------------------------------------------------ shutdown, safety, status

folderTest('closing saves a change that was still waiting for its quiet period', async ({ dir }) => {
  const slow = open(dir, { debounceMs: 60_000 });
  write(dir, 'late.txt', 'v1');
  await slow.start();
  write(dir, 'late.txt', 'v2');
  await waitFor(() => slow.pending.size > 0, 3000, 'pending change');
  await slow.close();
  const check = open(dir);
  try {
    assert.deepEqual(kinds(check, 'late.txt'), ['baseline', 'modify']);
  } finally {
    await check.close();
  }
});

folderTest('timestone never changes or deletes the owner\'s files', async ({ dir, ts }) => {
  write(dir, 'a.txt', 'A');
  write(dir, 'sub/b.txt', 'B');
  const mtimeBefore = fs.statSync(path.join(dir, 'a.txt')).mtimeMs;
  await ts.start();
  write(dir, 'sub/b.txt', 'B2');
  await waitFor(() => history(ts, 'sub/b.txt').length === 2, 5000, 'modify');
  remove(dir, 'a.txt');
  await waitFor(() => history(ts, 'a.txt').length === 2, 5000, 'delete');
  // everything outside .timestone is exactly what the owner left it as
  const top = fs.readdirSync(dir).sort();
  assert.deepEqual(top, ['.timestone', 'sub']);
  assert.equal(fs.readFileSync(path.join(dir, 'sub', 'b.txt'), 'utf8'), 'B2');
  assert.ok(mtimeBefore > 0);
});

test('refuses to watch a drive root or the home folder', () => {
  assert.throws(() => Timestone.open(path.parse(os.homedir()).root), { code: 'EUNSAFE' });
  assert.throws(() => Timestone.open(os.homedir()), { code: 'EUNSAFE' });
  assert.throws(() => Timestone.open(path.dirname(os.homedir())), { code: 'EUNSAFE' });
});

test('refuses a folder that does not exist, or a file', () => {
  const { dir, cleanup } = tempFolder();
  try {
    assert.throws(() => Timestone.open(path.join(dir, 'nope')), { code: 'ENOFOLDER' });
    write(dir, 'file.txt', 'x');
    assert.throws(() => Timestone.open(path.join(dir, 'file.txt')), { code: 'ENOFOLDER' });
    assert.equal(fs.existsSync(path.join(dir, '.timestone')), false, 'a failed open must not create anything');
  } finally {
    cleanup();
  }
});

folderTest('status reports versions, files, disk use, and whether it is running', async ({ dir, ts }) => {
  write(dir, 'a.txt', 'A');
  write(dir, 'b.txt', 'B');
  assert.equal(ts.status().running, null);
  await ts.start();
  remove(dir, 'b.txt');
  await waitFor(() => history(ts, 'b.txt').length === 2, 5000, 'delete');
  const s = ts.status();
  assert.equal(s.versions, 3);
  assert.equal(s.files, 1, 'b.txt is deleted so only a.txt is tracked as present');
  assert.ok(s.diskBytes > 0);
  assert.ok(s.oldestMs <= s.newestMs);
  assert.equal(s.running.pid, process.pid);
  await ts.close();
  const after = open(dir);
  try {
    assert.equal(after.status().running, null, 'not running after a clean stop');
  } finally {
    await after.close();
  }
});

test('a second watcher on the same folder is refused; a stale lock from a crash is ignored', async () => {
  const { dir, cleanup } = tempFolder();
  try {
    fs.mkdirSync(path.join(dir, '.timestone'));
    // pretend another live timestone (our parent process) is already watching
    fs.writeFileSync(path.join(dir, '.timestone', 'running.json'), JSON.stringify({ pid: process.ppid, startedMs: Date.now() }));
    const second = open(dir);
    await assert.rejects(second.start(), { code: 'ERUNNING' });
    await second.close();

    // now pretend the other one crashed long ago: its process id no longer exists
    fs.writeFileSync(path.join(dir, '.timestone', 'running.json'), JSON.stringify({ pid: 2_000_000_000, startedMs: 1 }));
    const third = open(dir);
    assert.equal(third.status().running, null);
    await third.start();
    assert.equal(third.status().running.pid, process.pid);
    await third.close();
  } finally {
    cleanup();
  }
});

// ------------------------------------------------------------------ Windows-flavoured paths

test('paths are case-insensitive where the file system is (Windows/macOS)', { skip: process.platform === 'linux' }, async () => {
  const { dir, cleanup } = tempFolder();
  const ts = open(dir);
  try {
    write(dir, 'Notes.txt', 'one');
    await ts.scan();
    // same file reported with different capitalisation must be the same file, not a new one
    assert.deepEqual(await ts.snapshotPath('NOTES.TXT'), []);
    assert.equal(allVersions(ts).length, 1);
  } finally {
    await ts.close();
    cleanup();
  }
});

test('very long paths (past the old 260-character limit) are saved', async () => {
  const { dir, cleanup } = tempFolder();
  const ts = open(dir);
  try {
    const segment = 'a-quite-long-folder-name-for-testing-'.padEnd(60, 'x');
    const rel = [segment, segment, segment, segment, segment, 'file with spaces.txt'].join('/');
    assert.ok(path.join(dir, ...rel.split('/')).length > 260, 'test path must really be long');
    write(dir, rel, 'long path contents');
    const result = await ts.scan();
    assert.equal(result.baselined, 1);
    assert.equal((await ts.store.get(history(ts, rel)[0].hash)).toString(), 'long path contents');
  } finally {
    await ts.close();
    cleanup();
  }
});

// ------------------------------------------------------------------ when did a catch-up change happen?

test('catch-up uses the file\'s modified time, but only if it is after its last version and not in the future', async () => {
  const { dir, cleanup } = tempFolder();
  const clock = makeClock();
  const mtimeOf = (rel) => Math.floor(fs.statSync(path.join(dir, rel)).mtimeMs);
  const setMtime = (rel, ms) => fs.utimesSync(path.join(dir, rel), new Date(ms), new Date(ms));
  try {
    let ts = open(dir, { now: clock.now });
    write(dir, 'sensible.txt', 'v1');
    write(dir, 'older-than-last-version.txt', 'v1');
    write(dir, 'from-the-future.txt', 'v1');
    write(dir, 'goes-away.txt', 'v1');
    await ts.scan();
    const baselineMs = clock.t;
    await ts.close(); // timestone is off for an hour
    clock.advance(3_600_000);
    const now = clock.t;

    write(dir, 'sensible.txt', 'v2');
    setMtime('sensible.txt', baselineMs + 600_000); // edited 10 minutes after the baseline
    write(dir, 'older-than-last-version.txt', 'v2');
    setMtime('older-than-last-version.txt', baselineMs - 5000); // clock says "before the baseline": can't be trusted
    write(dir, 'from-the-future.txt', 'v2');
    setMtime('from-the-future.txt', now + 86_400_000); // a day ahead: can't be trusted
    write(dir, 'new-while-off.txt', 'hello');
    setMtime('new-while-off.txt', baselineMs + 1_200_000); // a new file has no earlier version to contradict
    remove(dir, 'goes-away.txt'); // a delete has no modified time at all

    ts = open(dir, { now: clock.now });
    await ts.scan();
    const last = (rel) => history(ts, rel).at(-1);
    assert.equal(last('sensible.txt').kind, 'modify');
    assert.equal(last('sensible.txt').time_ms, mtimeOf('sensible.txt'));
    assert.equal(last('older-than-last-version.txt').time_ms, now);
    assert.equal(last('from-the-future.txt').time_ms, now);
    assert.equal(last('new-while-off.txt').kind, 'add');
    assert.equal(last('new-while-off.txt').time_ms, mtimeOf('new-while-off.txt'));
    assert.equal(last('goes-away.txt').kind, 'delete');
    assert.equal(last('goes-away.txt').time_ms, now);
    await ts.close();
  } finally {
    cleanup();
  }
});

test('catch-up never dates a change earlier than the moment timestone last stopped (copied files keep old modified times)', async () => {
  const { dir, cleanup } = tempFolder();
  const clock = makeClock();
  const setMtime = (rel, ms) => fs.utimesSync(path.join(dir, rel), new Date(ms), new Date(ms));
  try {
    write(dir, 'existing.txt', 'v1');
    let ts = open(dir, { now: clock.now });
    await ts.start(); // really watching: timestone remembers when it was last alive
    clock.advance(600_000);
    await ts.close();
    const stoppedMs = clock.t;
    clock.advance(3_600_000); // off for an hour
    const startedMs = clock.t;

    // Files copied in while timestone was off keep the modified time they had at the source.
    write(dir, 'copied-new.docx', 'a document from last year');
    setMtime('copied-new.docx', new Date(2025, 2, 1).getTime());
    write(dir, 'copied-over.txt', 'another');
    setMtime('copied-over.txt', stoppedMs - 86_400_000);
    // ...but a genuine edit made while it was off keeps its real modified time.
    write(dir, 'existing.txt', 'v2');
    setMtime('existing.txt', stoppedMs + 1_800_000);

    ts = open(dir, { now: clock.now });
    try {
      await ts.start();
      const last = (rel) => history(ts, rel).at(-1);
      for (const rel of ['copied-new.docx', 'copied-over.txt']) {
        assert.equal(last(rel).kind, 'add');
        assert.ok(last(rel).time_ms >= stoppedMs, `${rel} was dated before timestone stopped`);
        assert.equal(last(rel).time_ms, startedMs); // not trusted: dated when we noticed it
      }
      assert.equal(last('existing.txt').kind, 'modify');
      assert.equal(last('existing.txt').time_ms, stoppedMs + 1_800_000);
    } finally {
      await ts.close().catch(() => {});
    }
  } finally {
    cleanup();
  }
});

test('a crash still leaves a recent "last alive" time, so catch-up dates stay sensible', async () => {
  const { dir, cleanup } = tempFolder();
  const clock = makeClock();
  try {
    write(dir, 'a.txt', 'a');
    const ts = open(dir, { now: clock.now, heartbeatMs: 20 });
    try {
      await ts.start();
      clock.advance(120_000);
      await waitFor(() => Number(ts.db.getMeta('last_alive_ms')) === clock.t, 3000, 'the heartbeat to be written');
    } finally {
      await ts.close().catch(() => {});
    }
  } finally {
    cleanup();
  }
});

test('the very first baseline uses "now", not the files\' old modified times', async () => {
  const { dir, cleanup } = tempFolder();
  const clock = makeClock();
  try {
    write(dir, 'old.txt', 'from years ago');
    fs.utimesSync(path.join(dir, 'old.txt'), new Date(2019, 0, 1), new Date(2019, 0, 1));
    const ts = open(dir, { now: clock.now });
    await ts.scan();
    assert.equal(history(ts, 'old.txt')[0].time_ms, clock.t);
    await ts.close();
  } finally {
    cleanup();
  }
});
