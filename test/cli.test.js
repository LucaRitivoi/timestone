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

test('commands from later milestones say so instead of failing mysteriously', () => {
  const r = run(['restore', 'x.txt', '--to', '2h ago']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /isn't built yet/);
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
