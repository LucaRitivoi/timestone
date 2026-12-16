// "timestone startup on|off": watch a folder automatically when Windows starts.
// It puts ONE shortcut per folder in the user's Startup folder; the shortcut runs a tiny launcher script
// (kept in ~/.timestone/startup/) that starts `timestone watch <folder>` with no window.
// These are the only things timestone ever creates outside the watched folder, and `startup off`
// removes exactly those two files and nothing else.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TimestoneError } from './util.js';

const CLI = fileURLToPath(new URL('../bin/timestone.js', import.meta.url));

/** Where things go. Tests (and curious people) can redirect them with environment variables. */
function places(overrides = {}) {
  const startupDir =
    overrides.startupDir ??
    process.env.TIMESTONE_STARTUP_DIR ??
    path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  const home = overrides.home ?? process.env.TIMESTONE_HOME ?? path.join(os.homedir(), '.timestone');
  return { startupDir: fullPath('the startup folder', startupDir), launcherDir: path.join(fullPath('the timestone settings folder', home), 'startup') };
}

/**
 * A folder that came from outside (an environment variable or a test) must be a full path. A relative one,
 * such as the text "undefined" left behind by `process.env.X = undefined`, would quietly create files in
 * whatever folder the command happens to run in, which could be a folder timestone is watching.
 */
function fullPath(what, value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw new TimestoneError(`${what} must be a full path (like C:\\Users\\you\\...), but it is "${value}". Check the TIMESTONE_STARTUP_DIR / TIMESTONE_HOME settings.`, 'EUSAGE');
  }
  return value;
}

function namesFor(folder, p) {
  const root = path.resolve(folder);
  const id = crypto.createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 8);
  const label = path.basename(root).replace(/[^\p{L}\p{N} ._-]/gu, '_').slice(0, 40) || 'folder';
  return {
    root,
    shortcut: path.join(p.startupDir, `timestone - ${label} (${id}).lnk`),
    launcher: path.join(p.launcherDir, `${id}.vbs`),
  };
}

function assertWindows() {
  if (process.platform !== 'win32') {
    throw new TimestoneError('"startup" works on Windows only for now (timestone still watches fine on other systems).', 'EUSAGE');
  }
}

/** Is this folder set to start with Windows? */
export function startupStatus(folder, overrides) {
  assertWindows();
  const names = namesFor(folder, places(overrides));
  return { on: fs.existsSync(names.shortcut), shortcut: names.shortcut, folder: names.root };
}

/** A script line for wscript: runs the command with no window (0) and doesn't wait for it. */
function launcherText(nodePath, cliPath, folder) {
  const q = (s) => `""${s}""`; // a quoted path inside a VBScript string
  return [
    "' Starts timestone for one folder when Windows starts, with no window.",
    "' Created by \"timestone startup on\"; remove it with \"timestone startup off\".",
    `CreateObject("WScript.Shell").Run "${q(nodePath)} ${q(cliPath)} watch ${q(folder)}", 0, False`,
    '',
  ].join('\r\n');
}

export function enableStartup(folder, overrides = {}) {
  assertWindows();
  const p = places(overrides);
  const names = namesFor(folder, p);
  const cliPath = overrides.cliPath ?? CLI;
  const nodePath = overrides.nodePath ?? process.execPath;
  // Windows expands %NAME% inside the launcher's command, so a path containing % would start the wrong thing.
  const withPercent = [names.root, cliPath, nodePath].find((p) => p.includes('%'));
  if (withPercent) {
    throw new TimestoneError(`Can't set up startup for a path containing "%" (${withPercent}): Windows would misread it. Rename the folder and try again.`, 'EUSAGE');
  }

  fs.mkdirSync(p.launcherDir, { recursive: true });
  fs.mkdirSync(p.startupDir, { recursive: true });
  // wscript reads Unicode scripts only with a byte-order mark: folder names can contain any letters
  fs.writeFileSync(names.launcher, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(launcherText(nodePath, cliPath, names.root), 'utf16le')]));

  const script = [
    '$ErrorActionPreference = "Stop"',
    '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:TS_LNK)',
    '$s.TargetPath = Join-Path $env:SystemRoot "System32\\wscript.exe"',
    '$s.Arguments = "//B //Nologo `"" + $env:TS_VBS + "`""',
    '$s.WorkingDirectory = $env:TS_DIR',
    '$s.Description = "Keeps every version of the files in " + $env:TS_DIR + " (timestone)"',
    '$s.Save()',
  ].join('; ');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      env: { ...process.env, TS_LNK: names.shortcut, TS_VBS: names.launcher, TS_DIR: names.root },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 30_000,
    });
  } catch (err) {
    fs.rmSync(names.launcher, { force: true });
    throw new TimestoneError(`Could not create the startup shortcut: ${String(err.stderr || err.message).trim()}`, 'ESTARTUP');
  }
  const temporary = /[\\/]_npx[\\/]|[\\/]npm-cache[\\/]|[\\/]Temp[\\/]/i.test(cliPath);
  return { shortcut: names.shortcut, launcher: names.launcher, folder: names.root, temporaryInstall: temporary };
}

export function disableStartup(folder, overrides = {}) {
  assertWindows();
  const names = namesFor(folder, places(overrides));
  const was = fs.existsSync(names.shortcut) || fs.existsSync(names.launcher);
  fs.rmSync(names.shortcut, { force: true });
  fs.rmSync(names.launcher, { force: true });
  return { was, folder: names.root };
}
