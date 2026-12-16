// Tests for "startup on|off". They use temporary folders in place of the real Windows Startup folder
// and ~/.timestone, so nothing on this computer's real startup is touched. Windows only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { enableStartup, disableStartup, startupStatus } from '../src/startup.js';
import { main } from '../src/cli.js';
import { tempFolder } from './helpers.js';

const windows = process.platform === 'win32';
const skip = windows ? false : 'startup is Windows only';

// Safety net for the WHOLE file: even if a test forgot to pass its own folders, nothing can reach the
// real Startup folder or ~/.timestone, because the environment points at temporary ones.
const guardStartup = tempFolder('ts-startup-guard');
const guardHome = tempFolder('ts-startup-guard-home');
process.env.TIMESTONE_STARTUP_DIR = path.join(guardStartup.dir, 'Startup');
process.env.TIMESTONE_HOME = guardHome.dir;
after(() => {
  guardStartup.cleanup();
  guardHome.cleanup();
});

/** Read a .lnk back with Windows itself, so we know it is a real, valid shortcut. */
function readShortcut(lnk) {
  const out = execFileSync(
    'powershell.exe',
    // PowerShell prints in the old DOS code page unless told otherwise, which would turn the "é" into "?"
    ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:TS_LNK); $s.TargetPath; $s.Arguments; $s.WorkingDirectory'],
    { env: { ...process.env, TS_LNK: lnk }, encoding: 'utf8', windowsHide: true },
  );
  const [target, args, cwd] = out.split(/\r?\n/);
  return { target, args, cwd };
}

function sandbox() {
  const a = tempFolder('ts-startup-dir');
  const b = tempFolder('ts-startup-home');
  const watched = tempFolder('ts startup café'); // spaces and non-ASCII on purpose
  const overrides = { startupDir: path.join(a.dir, 'Startup'), home: b.dir };
  return { overrides, watched: watched.dir, cleanup: () => [a, b, watched].forEach((t) => t.cleanup()) };
}

test('startup on: makes a real shortcut and a hidden launcher; off removes exactly those', { skip }, () => {
  const { overrides, watched, cleanup } = sandbox();
  try {
    fs.mkdirSync(overrides.startupDir, { recursive: true });
    fs.writeFileSync(path.join(overrides.startupDir, 'someone-elses.lnk'), 'not ours');

    assert.equal(startupStatus(watched, overrides).on, false);
    const on = enableStartup(watched, overrides);
    assert.equal(startupStatus(watched, overrides).on, true);

    const sc = readShortcut(on.shortcut);
    assert.match(sc.target, /wscript\.exe$/i);
    assert.ok(sc.args.includes(on.launcher), `shortcut should run ${on.launcher}, got ${sc.args}`);
    assert.equal(sc.cwd.toLowerCase(), path.resolve(watched).toLowerCase());

    // the launcher runs `timestone watch <folder>` with window style 0 (hidden), as UTF-16 so café survives
    const raw = fs.readFileSync(on.launcher);
    assert.deepEqual([...raw.subarray(0, 2)], [0xff, 0xfe]);
    const text = raw.subarray(2).toString('utf16le');
    assert.match(text, /watch ""[^"]*café[^"]*""/);
    assert.match(text, /, 0, False\s*$/);

    // turning it on twice is fine (no duplicate shortcuts)
    enableStartup(watched, overrides);
    assert.equal(fs.readdirSync(overrides.startupDir).filter((n) => n.startsWith('timestone - ')).length, 1);

    const off = disableStartup(watched, overrides);
    assert.equal(off.was, true);
    assert.equal(startupStatus(watched, overrides).on, false);
    assert.equal(fs.existsSync(on.launcher), false);
    assert.equal(fs.readFileSync(path.join(overrides.startupDir, 'someone-elses.lnk'), 'utf8'), 'not ours'); // untouched
    assert.equal(disableStartup(watched, overrides).was, false); // already off: not an error
  } finally {
    cleanup();
  }
});

test('different folders get different shortcuts', { skip }, () => {
  const one = sandbox();
  const two = tempFolder('ts-startup-other');
  try {
    const a = enableStartup(one.watched, one.overrides);
    const b = enableStartup(two.dir, one.overrides);
    assert.notEqual(a.shortcut, b.shortcut);
    disableStartup(one.watched, one.overrides);
    assert.equal(startupStatus(two.dir, one.overrides).on, true); // the other one is still on
    disableStartup(two.dir, one.overrides);
  } finally {
    one.cleanup();
    two.cleanup();
  }
});

test('the command line: "startup on", "startup", "startup off"', { skip }, async () => {
  const { watched, cleanup } = sandbox();
  const overrides = { startupDir: process.env.TIMESTONE_STARTUP_DIR, home: process.env.TIMESTONE_HOME }; // what the CLI will use
  const lines = [];
  const io = { out: (s) => lines.push(s), err: (s) => lines.push(`ERR ${s}`), cwd: watched };
  try {
    assert.equal(await main(['startup'], io), 0);
    assert.match(lines.join('\n'), /off/i);
    assert.equal(await main(['startup', 'on'], io), 0);
    assert.equal(startupStatus(watched, overrides).on, true);
    assert.match(lines.join('\n'), /start(s|ed)? .*when Windows starts|automatically/i);
    assert.equal(await main(['startup', 'off'], io), 0);
    assert.equal(startupStatus(watched, overrides).on, false);
    assert.equal(await main(['startup', 'sideways'], io), 2); // not on/off
  } finally {
    cleanup();
  }
});

test('a relative or "undefined" startup location is refused instead of creating a stray folder next to wherever you are', { skip }, () => {
  const { overrides, watched, cleanup } = sandbox();
  const stray = 'ts-stray-folder-that-must-not-appear';
  try {
    // the classic mistake: process.env.X = undefined stores the TEXT "undefined"; a path like that is relative
    for (const bad of [{ startupDir: 'undefined' }, { home: 'undefined/.timestone' }, { startupDir: stray }, { home: stray }]) {
      assert.throws(() => enableStartup(watched, { ...overrides, ...bad }), /full path/);
      assert.throws(() => startupStatus(watched, { ...overrides, ...bad }), /full path/);
      assert.throws(() => disableStartup(watched, { ...overrides, ...bad }), /full path/);
    }
    assert.equal(fs.existsSync(path.resolve(stray)), false);
  } finally {
    cleanup();
  }
});

test('a folder with % in its path is refused (Windows would expand it inside the launcher)', { skip }, () => {
  const { overrides, cleanup } = sandbox();
  const odd = tempFolder('ts-100%-done');
  try {
    assert.throws(() => enableStartup(odd.dir, overrides), /containing "%"/);
    assert.equal(startupStatus(odd.dir, overrides).on, false);
  } finally {
    odd.cleanup();
    cleanup();
  }
});

test('refuses to put a whole drive or the home folder on startup', { skip }, async () => {
  const lines = [];
  const code = await main(['startup', 'on', 'C:\\'], { out: (s) => lines.push(s), err: (s) => lines.push(s), cwd: 'C:\\' });
  assert.equal(code, 1);
  assert.match(lines.join('\n'), /Refusing/);
  assert.equal(fs.existsSync(process.env.TIMESTONE_STARTUP_DIR) && fs.readdirSync(process.env.TIMESTONE_STARTUP_DIR).length > 0, false);
});
