// The command line: parses what the user typed and runs watch, open, status, restore, prune and startup.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Timestone, assertSafeFolder } from './engine.js';
import { restoreFile } from './restore.js';
import { prune } from './prune.js';
import { enableStartup, disableStartup, startupStatus } from './startup.js';
import { startServer } from './server.js';
import { openBrowser } from './open-browser.js';
import { parseTime } from './timeparse.js';
import { findWatchedRoot, toRel } from './paths.js';
import { TimestoneError, formatBytes, formatAgo, formatDateTime } from './util.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const HELP = `timestone ${VERSION}: rewind any folder to any moment.

Usage:
  timestone                      Watch the current folder and open the timeline in your browser
  timestone watch [folder]       Watch a folder without opening the timeline
  timestone open [folder]        Open the timeline for a folder that is (or was) watched
  timestone status [folder]      Show versions, disk used, oldest version, and whether it's running
  timestone restore <file> --to <time>
                                 Put one file back the way it was. Times: "2h ago", "yesterday 3pm",
                                 "15:30", "2026-12-16 09:30". The current version is saved first.
  timestone prune [folder]       Thin out old versions now: everything from the last 24 hours is kept, then one
                                 per hour for a week, one per day for 90 days, then one per week. Newest versions,
                                 baselines, restores and labelled moments are never removed.
  timestone startup [on|off] [folder]
                                 Start watching a folder automatically when Windows starts (no window).
                                 With no on/off it shows whether that is set up.

Options:
  --port <n>       Port for the timeline page (default 4949)
  --no-open        Don't open the browser, just print the address
  --dry-run        With prune: show what would be removed, change nothing
  -h, --help       Show this help
  -v, --version    Show the version
`;

/**
 * @param {string[]} argv arguments after "node timestone.js"
 * @param {{out?: (s: string) => void, err?: (s: string) => void, cwd?: string}} [io]
 * @returns {Promise<number>} exit code
 */
export async function main(argv, io = {}) {
  const out = io.out ?? ((s) => process.stdout.write(s + '\n'));
  const err = io.err ?? ((s) => process.stderr.write(s + '\n'));
  const cwd = io.cwd ?? process.cwd();

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        port: { type: 'string' }, // for the HUD (milestone 3)
        'no-open': { type: 'boolean' }, // for the HUD (milestone 3)
        to: { type: 'string' }, // for restore
        'dry-run': { type: 'boolean' }, // for prune
      },
    });
  } catch (e) {
    err(`timestone: ${e.message}\nRun "timestone --help" to see what's available.`);
    return 2;
  }

  const { values, positionals } = parsed;
  if (values.help) return out(HELP), 0;
  if (values.version) return out(VERSION), 0;

  const command = positionals[0] ?? 'watch';
  const folder = positionals[1] ?? cwd; // `timestone watch [folder]`, `timestone status [folder]`
  try {
    if (command === 'watch' && positionals.length > 0) return await watch(folder, out, err, { hud: false, values });
    if (positionals.length === 0) return await watch(folder, out, err, { hud: true, values });
    if (command === 'open') return await openHud(positionals[1] ? folder : (findWatchedRoot(cwd) ?? cwd), out, values);
    if (command === 'status') return await status(positionals[1] ? folder : (findWatchedRoot(cwd) ?? cwd), out);
    if (command === 'restore') return await restore(positionals[1], values.to, cwd, out);
    if (command === 'prune') return await pruneCommand(positionals[1] ? folder : (findWatchedRoot(cwd) ?? cwd), out, values);
    if (command === 'startup') return await startup(positionals[1], positionals[2], cwd, out);
    err(`timestone: unknown command "${command}".\nRun "timestone --help" to see what's available.`);
    return 2;
  } catch (e) {
    if (e instanceof TimestoneError) {
      err(`timestone: ${e.message}`);
      return e.code === 'EUSAGE' ? 2 : 1;
    }
    throw e;
  }
}

async function watch(folder, out, err, { hud, values }) {
  const ts = Timestone.open(folder);
  ts.on('version', (v) => out(`${clock()}  ${v.kind.padEnd(8)}  ${v.path}`));
  ts.on('log', ({ level, message }) => {
    if (level !== 'info') err(`${clock()}  ${level}: ${message}`);
  });

  let result;
  let server = null;
  try {
    result = await ts.start();
    if (hud) server = await startHud(ts, values);
  } catch (e) {
    await server?.close();
    await ts.close();
    throw e;
  }

  out(`timestone is watching ${ts.root}`);
  if (result.baseline) out(`First run: saved a starting point (baseline) of ${result.baselined} file${result.baselined === 1 ? '' : 's'}.`);
  else {
    const changes = result.added + result.modified + result.deleted;
    out(
      changes === 0
        ? 'Caught up: nothing changed while timestone was off.'
        : `Caught up: ${result.added} new, ${result.modified} changed, ${result.deleted} deleted while timestone was off.`,
    );
  }
  if (server) announceHud(server, out, values);
  out('Press Ctrl+C to stop.');

  // Stay alive until the owner stops us; then save anything still waiting and shut down cleanly.
  await waitForStop(async () => {
    out('\nStopping... saving anything still pending.');
    await server?.close();
    await ts.close();
  });
  return 0;
}

/** `timestone open`: just the timeline, for a folder that was watched before (nothing is recorded by this process). */
async function openHud(folder, out, values) {
  if (!Timestone.exists(folder)) {
    out(`${folder} isn't being watched yet. Run "timestone" or "timestone watch" there first.`);
    return 1;
  }
  const ts = Timestone.open(folder);
  let server;
  try {
    server = await startHud(ts, values);
  } catch (e) {
    await ts.close();
    throw e;
  }
  out(`Showing the history of ${ts.root}`);
  if (!ts.isRunning()) out('Note: timestone is not watching this folder right now, so new changes are not being saved. Run "timestone watch" in it to keep recording.');
  announceHud(server, out, values);
  out('Press Ctrl+C to stop.');
  await waitForStop(async () => {
    await server.close();
    await ts.close();
  });
  return 0;
}

function startHud(ts, values) {
  let port = 4949;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TimestoneError(`"${values.port}" is not a valid port (use a number from 1 to 65535).`, 'EUSAGE');
  }
  return startServer(ts, { port, strictPort: values.port !== undefined });
}

function announceHud(server, out, values) {
  out(`Timeline: ${server.url}`);
  if (!values['no-open'] && !openBrowser(server.url)) out('(Could not open your browser: open that address yourself.)');
}

function waitForStop(onStop) {
  return new Promise((resolve) => {
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await onStop();
      resolve();
    };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, stop);
  });
}

async function restore(file, to, cwd, out) {
  if (!file || !to) throw new TimestoneError('Usage: timestone restore <file> --to <time>\nFor example: timestone restore essay.docx --to "2h ago"', 'EUSAGE');
  const root = findWatchedRoot(cwd);
  if (!root) throw new TimestoneError(`${cwd} is not inside a folder that timestone has watched. Run "timestone watch" there first.`, 'ENOFOLDER');
  const rel = toRel(root, path.resolve(cwd, file));
  if (rel === null) throw new TimestoneError(`${file} is outside the watched folder (${root}).`, 'ERESTORE');

  const ts = Timestone.open(root);
  try {
    const when = parseTime(to);
    const r = await restoreFile(ts, rel, when);
    if (r.unchanged) {
      out(`${r.path} already has exactly the contents it had at ${formatDateTime(when)}. Nothing to do.`);
      return 0;
    }
    out(`Restored ${r.path} to its version from ${formatDateTime(r.from.time_ms)} (${formatAgo(r.from.time_ms)}).`);
    out('The version it replaced was saved first, so nothing is lost. To undo this restore:');
    out(`  timestone restore "${r.path}" --to "${isoLocal(r.beforeMs)}"`);
    return 0;
  } finally {
    await ts.close();
  }
}

async function pruneCommand(folder, out, values) {
  if (!Timestone.exists(folder)) {
    out(`${folder} isn't being watched yet. Run "timestone watch" there first.`);
    return 1;
  }
  const ts = Timestone.open(folder);
  try {
    const r = await prune(ts, { dryRun: Boolean(values['dry-run']) });
    const n = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
    if (r.dryRun) {
      out(`Dry run: would remove ${n(r.removedVersions, 'old version')} of ${r.totalVersions} and free about ${formatBytes(r.freedBytes)}. Nothing was changed.`);
    } else if (r.removedVersions === 0 && r.removedObjects === 0) {
      out(`Nothing to prune: all ${n(r.totalVersions, 'version')} are within the retention rules.`);
    } else {
      out(`Pruned ${n(r.removedVersions, 'old version')} (${r.keptVersions} kept) and freed ${formatBytes(r.freedBytes)}.`);
    }
    out('The newest version of every file, baselines, restores and labelled moments are always kept. Your own files were not touched.');
    return 0;
  } finally {
    await ts.close();
  }
}

async function startup(action, folderArg, cwd, out) {
  if (action !== undefined && action !== 'on' && action !== 'off') {
    throw new TimestoneError('Usage: timestone startup [on|off] [folder]', 'EUSAGE');
  }
  const folder = path.resolve(cwd, folderArg ?? findWatchedRoot(cwd) ?? '.');
  if (action === 'on') {
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new TimestoneError(`Folder not found: ${folder}`, 'ENOFOLDER');
    assertSafeFolder(folder);
    const r = enableStartup(folder);
    out(`timestone will now watch ${r.folder} automatically when Windows starts (no window; see .timestone\\timestone.log).`);
    out('Turn it off again with: timestone startup off');
    if (r.temporaryInstall) {
      out('Heads up: this copy of timestone lives in a temporary (npx) folder that may be cleaned up. For startup that keeps working, install it first: npm i -g @lucaritivoi/timestone, then run "timestone startup on" again.');
    }
  } else if (action === 'off') {
    const r = disableStartup(folder);
    out(r.was ? `timestone will no longer start automatically for ${r.folder}.` : `Startup wasn't on for ${r.folder}. Nothing to do.`);
  } else {
    const s = startupStatus(folder);
    out(s.on ? `Startup is ON for ${s.folder}: timestone starts watching it when Windows starts.` : `Startup is off for ${s.folder}. Turn it on with: timestone startup on`);
  }
  return 0;
}

/** 2026-12-16T09:28:11.532 in local time (precise enough to name the moment just before a restore). */
function isoLocal(ms) {
  const d = new Date(ms);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

async function status(folder, out) {
  if (!Timestone.exists(folder)) {
    out(`${folder} isn't being watched yet. Run "timestone watch" there first.`);
    return 1;
  }
  const ts = Timestone.open(folder);
  try {
    const s = ts.status();
    out(`Folder:      ${s.folder}`);
    out(`Running:     ${s.running ? `yes (process ${s.running.pid}, started ${formatAgo(s.running.startedMs)})` : 'no'}`);
    out(`Files:       ${s.files} tracked`);
    out(`Versions:    ${s.versions}`);
    out(`Disk used:   ${formatBytes(s.diskBytes)} in .timestone`);
    out(s.oldestMs ? `Oldest:      ${formatDateTime(s.oldestMs)} (${formatAgo(s.oldestMs)})` : 'Oldest:      none yet');
    if (s.newestMs) out(`Newest:      ${formatDateTime(s.newestMs)} (${formatAgo(s.newestMs)})`);
    out(s.lastPruneMs ? `Last pruned: ${formatDateTime(s.lastPruneMs)} (${formatAgo(s.lastPruneMs)})` : 'Last pruned: never (old versions are thinned out about once a day while timestone is watching)');
    if (s.diskBytes > 2 * 1024 ** 3) out('Warning:     .timestone is over 2 GB. Run "timestone prune" to thin out old versions.');
    return 0;
  } finally {
    await ts.close();
  }
}

const clock = () => new Date().toTimeString().slice(0, 8);
