// Tests for the command line, run as a real separate process (like the owner would run it).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempFolder, write, waitFor, sleep } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/timestone.js', import.meta.url));
const run = (args, cwd) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });

test('--version and --help work', () => {
  const v = run(['--version']);
  assert.equal(v.status, 0);
  assert.match(v.stdout.trim(), /^\d+\.\d+\.\d+$/);
  const h = run(['-h']);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /timestone watch/);
});

test('unknown commands and options get a friendly message', () => {
  const a = run(['dance']);
  assert.equal(a.status, 2);
  assert.match(a.stderr, /unknown command "dance"/);
  const b = run(['--bogus']);
  assert.equal(b.status, 2);
  assert.match(b.stderr, /timestone --help/);
});

test('prune on a folder that was never watched says so and creates nothing', () => {
  const { dir, cleanup } = tempFolder();
  try {
    const r = run(['prune'], dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /isn't being watched yet/);
    assert.equal(fs.existsSync(path.join(dir, '.timestone')), false);
  } finally {
    cleanup();
  }
});

test('prune from the command line: --dry-run changes nothing, the real run thins out old versions', async () => {
  const { dir, cleanup } = tempFolder();
  try {
    // old history made with a fake clock (a month ago), through the engine
    const { Timestone } = await import('../src/engine.js');
    const month = Date.now() - 30 * 86_400_000;
    let t = month;
    const ts = Timestone.open(dir, { now: () => t, autoPrune: false });
    for (let i = 0; i < 6; i++) {
      t = month + i * 60_000; // six saves within six minutes, a month ago
      write(dir, 'essay.txt', `draft ${i}`);
      await ts.snapshotPath('essay.txt');
    }
    t = Date.now();
    write(dir, 'essay.txt', 'final');
    await ts.snapshotPath('essay.txt');
    await ts.close();

    const dry = run(['prune', '--dry-run'], dir);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /would remove 5 old versions of 7/i);
    assert.match(run(['status'], dir).stdout, /Versions:\s+7/);

    const real = run(['prune'], dir);
    assert.equal(real.status, 0, real.stderr);
    assert.match(real.stdout, /Pruned 5 old versions \(2 kept\)/);
    assert.match(run(['status'], dir).stdout, /Versions:\s+2/);
    assert.equal(fs.readFileSync(path.join(dir, 'essay.txt'), 'utf8'), 'final'); // the owner's file is untouched
    assert.match(run(['prune'], dir).stdout, /Nothing to prune/);
  } finally {
    cleanup();
  }
});

test('status on a folder that was never watched says so and creates nothing', () => {
  const { dir, cleanup } = tempFolder();
  try {
    const r = run(['status', dir]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /isn't being watched yet/);
    assert.equal(fs.existsSync(path.join(dir, '.timestone')), false);
  } finally {
    cleanup();
  }
});

test('refuses to watch the home folder', () => {
  const r = run(['watch', process.env.USERPROFILE ?? process.env.HOME]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Refusing to watch/);
});

test('watch for real: baseline, live change, then status (also after the process is killed)', async () => {
  const { dir, cleanup } = tempFolder('ts cli test'); // a space in the name, on purpose
  write(dir, 'essay.txt', 'first draft');
  const child = spawn(process.execPath, [BIN, 'watch'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  try {
    await waitFor(() => output.includes('Press Ctrl+C'), 8000, 'watch to start');
    assert.match(output, /saved a starting point \(baseline\) of 1 file/);

    const mid = run(['status'], dir);
    assert.equal(mid.status, 0);
    assert.match(mid.stdout, /Running:\s+yes/);
    assert.match(mid.stdout, /Versions:\s+1\b/);

    write(dir, 'essay.txt', 'second draft');
    await waitFor(() => /modify\s+essay\.txt/.test(output), 8000, 'modify to be reported');
    write(dir, 'chapter two.txt', 'new file');
    await waitFor(() => /add\s+chapter two\.txt/.test(output), 8000, 'add to be reported');
  } finally {
    child.kill(); // on Windows this ends the process abruptly, like a crash
    await new Promise((r) => child.once('exit', r));
  }
  try {
    await sleep(100);
    const after = run(['status'], dir);
    assert.equal(after.status, 0, after.stderr);
    assert.match(after.stdout, /Running:\s+no/, 'a killed process must not look like it is still running');
    assert.match(after.stdout, /Versions:\s+3\b/);
    assert.match(after.stdout, /Files:\s+2 tracked/);
  } finally {
    cleanup();
  }
});

test('restore from the command line, then undo it with the command it prints', async () => {
  const { dir, cleanup } = tempFolder('ts restore cli'); // a space in the name, on purpose
  try {
    const { Timestone } = await import('../src/engine.js');
    const ts = Timestone.open(dir, { debounceMs: 50 });
    write(dir, 'notes/essay.txt', 'first draft');
    await ts.scan();
    const t1 = ts.db.history('notes/essay.txt')[0].time_ms;
    await sleep(30);
    write(dir, 'notes/essay.txt', 'second draft');
    await ts.snapshotPath('notes/essay.txt');
    await ts.close();

    // run from a sub-folder, as someone would: timestone finds the watched folder above it
    const iso = (ms) => { const d = new Date(ms); const p = (n, w = 2) => String(n).padStart(w, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`; };
    const r = run(['restore', 'essay.txt', '--to', iso(t1)], path.join(dir, 'notes'));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Restored notes\/essay\.txt/);
    assert.equal(fs.readFileSync(path.join(dir, 'notes', 'essay.txt'), 'utf8'), 'first draft');

    const undoLine = r.stdout.split('\n').find((l) => l.includes('timestone restore'));
    const [, file, to] = /restore "([^"]+)" --to "([^"]+)"/.exec(undoLine);
    const u = run(['restore', file, '--to', to], dir);
    assert.equal(u.status, 0, u.stderr);
    assert.equal(fs.readFileSync(path.join(dir, 'notes', 'essay.txt'), 'utf8'), 'second draft');
  } finally {
    cleanup();
  }
});

test('restore explains itself when something is off', () => {
  const { dir, cleanup } = tempFolder();
  try {
    assert.equal(run(['restore'], dir).status, 2);
    assert.match(run(['restore', 'a.txt'], dir).stderr, /Usage: timestone restore/);
    const outside = run(['restore', 'a.txt', '--to', '2h ago'], dir);
    assert.equal(outside.status, 1);
    assert.match(outside.stderr, /not inside a folder that timestone has watched/);
  } finally {
    cleanup();
  }
});
