// Shared test helpers: temporary folders (never the owner's real files) and quick waiting.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Timestone } from '../src/engine.js';

/** A fresh empty folder under the system temp folder. Removed by cleanup(). */
export function tempFolder(name = 'ts-test') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export const write = (root, rel, content) => {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
};

export const remove = (root, rel) => fs.rmSync(path.join(root, ...rel.split('/')), { recursive: true, force: true });

// Fast timings so tests don't take long.
export const FAST = { debounceMs: 60, lockRetryBaseMs: 10, lockRetryTotalMs: 300 };

/** Open an engine on a folder with fast timings. */
export const open = (dir, extra = {}) => Timestone.open(dir, { ...FAST, ...extra });

/** Every version row recorded for a path, oldest first. */
export const history = (ts, rel) => ts.db.db.prepare('SELECT * FROM versions WHERE path = ? ORDER BY id').all(rel);

export const allVersions = (ts) => ts.db.db.prepare('SELECT * FROM versions ORDER BY id').all();

export const kinds = (ts, rel) => history(ts, rel).map((v) => v.kind);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait (up to timeoutMs) until fn() is truthy. */
export async function waitFor(fn, timeoutMs = 5000, what = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Number of stored object files. */
export function objectCount(ts) {
  let n = 0;
  for (const sub of fs.readdirSync(ts.store.objectsDir)) n += fs.readdirSync(path.join(ts.store.objectsDir, sub)).length;
  return n;
}

/** A clock the test controls: ts = open(dir, { now: clock.now }); clock.advance(60_000). */
export function makeClock(start = Date.now()) {
  const clock = { t: start, now: () => clock.t, advance: (ms) => (clock.t += ms) };
  return clock;
}

/** Everything in a folder except .timestone, as { "relative/path": "contents" } (to compare before/after). */
export function folderContents(root) {
  const out = {};
  const visit = (rel) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (child === '.timestone') continue;
      if (entry.isDirectory()) visit(child);
      else out[child] = fs.readFileSync(path.join(root, child), 'utf8');
    }
  };
  visit('');
  return out;
}
