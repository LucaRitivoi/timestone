// The command line: parses what the user typed and runs `watch` / `status`.
// (open, restore, prune and startup arrive in later milestones.)
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { Timestone } from './engine.js';
import { TimestoneError, formatBytes, formatAgo, formatDateTime } from './util.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const HELP = `timestone ${VERSION}: rewind any folder to any moment.

Usage:
  timestone                      Watch the current folder
  timestone watch [folder]       Watch a folder (saves every version of every file)
  timestone status [folder]      Show versions, disk used, oldest version, and whether it's running

Coming in later versions: open, restore, prune, startup.

Options:
  -h, --help       Show this help
  -v, --version    Show the version
`;

const LATER = {
  open: 'the timeline (milestone 3)',
  restore: 'restoring files (milestone 2)',
  prune: 'pruning old versions (milestone 4)',
  startup: 'starting automatically with Windows (milestone 4)',
};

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
        to: { type: 'string' }, // for restore (milestone 2)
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
    if (command === 'watch') return await watch(folder, out, err, positionals.length === 0);
    if (command === 'status') return await status(folder, out);
    if (LATER[command]) {
      err(`timestone: "${command}" isn't built yet; it will do ${LATER[command]}.`);
      return 1;
    }
    err(`timestone: unknown command "${command}".\nRun "timestone --help" to see what's available.`);
    return 2;
  } catch (e) {
    if (e instanceof TimestoneError) {
      err(`timestone: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

async function watch(folder, out, err, bare) {
  const ts = Timestone.open(folder);
  ts.on('version', (v) => out(`${clock()}  ${v.kind.padEnd(8)}  ${v.path}`));
  ts.on('log', ({ level, message }) => {
    if (level !== 'info') err(`${clock()}  ${level}: ${message}`);
  });

  let result;
  try {
    result = await ts.start();
  } catch (e) {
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
  if (bare) out('(The timeline window arrives in milestone 3. For now timestone just keeps the history.)');
  out('Press Ctrl+C to stop.');

  // Stay alive until the owner stops us; then save anything still waiting and shut down cleanly.
  await new Promise((resolve) => {
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      out('\nStopping... saving anything still pending.');
      await ts.close();
      resolve();
    };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, stop);
  });
  return 0;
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
    if (s.diskBytes > 2 * 1024 ** 3) out('Warning:     .timestone is over 2 GB. Old versions can be pruned (coming in milestone 4).');
    return 0;
  } finally {
    await ts.close();
  }
}

const clock = () => new Date().toTimeString().slice(0, 8);
