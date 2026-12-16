// The core engine: opens a folder's .timestone, takes the baseline, catches up on changes made
// while timestone wasn't running, and watches for new ones (debounced, with locked-file retry).
// It only ever READS the user's files; everything it writes goes inside .timestone/.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { VersionDB } from './db.js';
import { ObjectStore, sha256 } from './store.js';
import { loadConfig } from './config.js';
import { compileIgnore } from './ignore.js';
import { prune } from './prune.js';
import { toRel, toAbs, samePath, isInside } from './paths.js';
import { TimestoneError, sleep, dirSize, pidAlive } from './util.js';

const DEFAULTS = {
  debounceMs: 1500, // a file must be quiet this long before we save it
  lockRetryTotalMs: 30_000, // keep retrying a locked file for this long
  lockRetryBaseMs: 250, // first wait between retries (doubles up to 4 s)
  heartbeatMs: 5000, // a running timestone writes "I am alive" this often (dates catch-up changes after a crash)
};

const isGone = (err) => err.code === 'ENOENT' || err.code === 'ENOTDIR';
const isLocked = (err) => ['EBUSY', 'EPERM', 'EACCES', 'ETXTBSY'].includes(err.code);

/** Refuse folders where watching everything would be a mistake (a drive root, the home folder...). */
export function assertSafeFolder(root) {
  const home = os.homedir();
  if (samePath(root, path.parse(root).root)) {
    throw new TimestoneError(`Refusing to watch a whole drive (${root}). Go into a project folder first.`, 'EUNSAFE');
  }
  if (isInside(root, home)) {
    // the home folder itself, or a parent of it such as C:\Users
    throw new TimestoneError(
      `Refusing to watch ${root}: it contains your whole user profile (AppData, settings, caches...).\n` +
        'Go into a specific folder (for example your essays or project folder) and run timestone there.',
      'EUNSAFE',
    );
  }
}

export class Timestone extends EventEmitter {
  /**
   * Open (and create if needed) the .timestone folder inside `folder`.
   * @param {string} folder
   * @param {object} [opts] timing overrides (used by tests) and `readFile` (to simulate locked files)
   */
  static open(folder, opts = {}) {
    const root = path.resolve(folder);
    let st;
    try {
      st = fs.statSync(root);
    } catch {
      throw new TimestoneError(`Folder not found: ${root}`, 'ENOFOLDER');
    }
    if (!st.isDirectory()) throw new TimestoneError(`Not a folder: ${root}`, 'ENOFOLDER');
    assertSafeFolder(root);
    return new Timestone(root, opts);
  }

  /** Has this folder ever been watched? (Does not create anything.) */
  static exists(folder) {
    return fs.existsSync(path.join(path.resolve(folder), '.timestone', 'db.sqlite'));
  }

  constructor(root, opts) {
    super();
    this.root = root;
    this.dir = path.join(root, '.timestone');
    this.opts = { ...DEFAULTS, ...opts };
    this.readFile = opts.readFile ?? fsp.readFile;
    this.now = opts.now ?? Date.now; // tests can pass a fake clock

    fs.mkdirSync(this.dir, { recursive: true });
    this.config = loadConfig(path.join(this.dir, 'config.json'));
    this.isIgnored = compileIgnore(this.config.ignore);
    this.maxBytes = Math.floor(this.config.maxFileSizeMB * 1024 * 1024);
    this.store = new ObjectStore(this.dir);
    this.db = new VersionDB(path.join(this.dir, 'db.sqlite'));

    this.watcher = null;
    this.pending = new Map(); // key -> { rel, timer }: files waiting for their quiet period
    this.chains = new Map(); // key -> promise: one save at a time per file
    this.stopping = false;
    this.heartbeat = null;
    this.pruneTimer = null;
    this.pruning = null; // the automatic prune that is running right now, if any
    this.scanFailed = false;
    this.catchUpFloor = 0; // while scanning: changes found are never dated before this
    this.lockFile = path.join(this.dir, 'running.json');
    this.logFile = path.join(this.dir, 'timestone.log');
    this.exitHandler = () => this.#releaseLock();
  }

  #key(rel) {
    return this.db.caseInsensitive ? rel.toLowerCase() : rel;
  }

  /** The form of a path to compare with (lower-case where the file system ignores case). */
  key(rel) {
    return this.#key(rel);
  }

  #log(level, message) {
    this.emit('log', { level, message });
    try {
      if (fs.existsSync(this.logFile) && fs.statSync(this.logFile).size > 1_000_000) {
        fs.renameSync(this.logFile, this.logFile + '.old');
      }
      fs.appendFileSync(this.logFile, `${new Date().toISOString()} ${level} ${message}\n`);
    } catch {
      // logging must never break saving
    }
  }

  /** Write a line to timestone.log (and tell listeners). For other modules, such as prune. */
  note(level, message) {
    this.#log(level, message);
  }

  // ---------------------------------------------------------------- saving files

  /**
   * Save the current state of one path (a file, a folder, or something that no longer exists).
   * Records a new version only if something actually changed. Returns the versions recorded.
   * @param {string} rel path relative to the folder, with forward slashes
   */
  async snapshotPath(rel, { baseline = false, catchUp = false } = {}) {
    if (this.isIgnored(rel)) return [];
    const abs = toAbs(this.root, rel);

    let st;
    try {
      st = await fsp.lstat(abs);
    } catch (err) {
      if (isGone(err)) return this.#handleGone(rel);
      this.#log('error', `could not look at ${rel}: ${err.message}`);
      return [];
    }
    if (st.isSymbolicLink()) return []; // never follow links out of the folder
    if (st.isDirectory()) return this.#handleFolder(rel, baseline);
    if (!st.isFile()) return [];
    if (st.size > this.maxBytes) {
      this.#log('skip', `${rel} is larger than ${this.config.maxFileSizeMB} MB: not saved`);
      return [];
    }

    const buf = await this.#readWithRetry(rel, abs);
    if (buf === null) return [];
    if (buf === GONE) return this.#handleGone(rel);
    if (buf.length > this.maxBytes) {
      this.#log('skip', `${rel} grew larger than ${this.config.maxFileSizeMB} MB: not saved`);
      return [];
    }

    const hash = sha256(buf);
    if (this.#unchanged(rel, hash)) return [];

    // Contents first, then the index row, so the index never points at something missing.
    await this.store.put(buf, hash); // (also refreshes an existing object's timestamp: see ObjectStore.touch)

    // Re-check right before writing (no await between check and insert): a scan and a watcher
    // event might have been saving the same file at the same time.
    const latest = this.db.latest(rel);
    if (latest && latest.kind !== 'delete' && latest.hash === hash) return [];
    const kind = !latest ? (baseline ? 'baseline' : 'add') : latest.kind === 'delete' ? 'add' : 'modify';
    // A change found at startup happened some time ago: use the file's modified time if it makes sense.
    const time_ms = catchUp && !baseline ? this.#catchUpTime(st.mtimeMs, latest) : undefined;
    return [this.record({ path: rel, hash, size: buf.length, kind, time_ms })];
  }

  #unchanged(rel, hash) {
    const latest = this.db.latest(rel);
    return Boolean(latest && latest.kind !== 'delete' && latest.hash === hash);
  }

  /**
   * When did a change that we only noticed now really happen? The file's modified time, but only
   * if that is after both the file's last recorded version and the moment timestone last stopped
   * (a file copied in while we were off keeps its old modified time on Windows), and not in the
   * future; otherwise "now", which is when we noticed.
   */
  #catchUpTime(mtimeMs, latest) {
    const now = this.now();
    const mtime = Math.floor(mtimeMs);
    const floor = Math.max(this.catchUpFloor, latest?.time_ms ?? 0);
    return mtime <= now && mtime > floor ? mtime : now;
  }

  /** The last moment we know timestone was running or recorded something: nothing found later can be older. */
  #lastStopped() {
    return Math.max(Number(this.db.getMeta('last_alive_ms')) || 0, this.db.stats().newestMs ?? 0);
  }

  #markAlive() {
    this.db.setMeta('last_alive_ms', this.now());
  }

  /**
   * Add a row to the history (and tell listeners). A file's versions always move forward in time:
   * if `time_ms` would not be after the file's previous version, it is nudged to 1 ms after it.
   */
  record({ path: rel, hash = null, size = 0, kind, time_ms }) {
    time_ms ??= this.now();
    const last = this.db.latest(rel);
    if (last && time_ms <= last.time_ms) time_ms = last.time_ms + 1;
    const id = this.db.insertVersion({ path: rel, time_ms, hash, size, kind });
    const version = { id, path: rel, time_ms, hash, size, kind };
    this.emit('version', version);
    return version;
  }

  /** Read a file; if another program has it locked (Word, Excel...), retry with backoff. */
  async #readWithRetry(rel, abs) {
    const started = Date.now();
    let delay = this.opts.lockRetryBaseMs;
    for (;;) {
      try {
        return await this.readFile(abs);
      } catch (err) {
        if (isGone(err)) return GONE;
        if (!isLocked(err)) {
          this.#log('error', `could not read ${rel}: ${err.message}`);
          return null;
        }
        const waited = Date.now() - started;
        if (this.stopping || waited + delay > this.opts.lockRetryTotalMs) {
          this.#log('skip', `${rel} stayed locked by another program for ${Math.round(waited / 1000)} s: this save was skipped`);
          this.emit('skip', { path: rel, reason: 'locked' });
          return null;
        }
        await sleep(delay);
        delay = Math.min(delay * 2, 4000);
      }
    }
  }

  /** The path is gone: record a delete for it, and for everything that was inside it. */
  async #handleGone(rel) {
    const out = [];
    for (const row of this.db.liveFilesUnder(rel)) {
      if (this.isIgnored(row.path)) continue;
      const latest = this.db.latest(row.path);
      if (latest && latest.kind !== 'delete') out.push(this.record({ path: row.path, kind: 'delete' }));
    }
    const latest = this.db.latest(rel);
    if (latest && latest.kind !== 'delete') out.push(this.record({ path: rel, kind: 'delete' }));
    return out;
  }

  /**
   * A folder showed up in an event. Changes inside an already-known folder arrive as their own
   * events, so we only walk it if timestone knows nothing live inside (new or moved-in folder).
   */
  async #handleFolder(rel, baseline) {
    if (this.db.hasLiveFilesUnder(rel)) return [];
    const out = [];
    for (const file of await this.walk(rel)) out.push(...(await this.snapshotPath(file, { baseline })));
    return out;
  }

  /** All files under a folder (rel '' = the watched folder), skipping ignored ones and links. */
  async walk(rel) {
    const files = [];
    let entries;
    try {
      entries = await fsp.readdir(toAbs(this.root, rel), { withFileTypes: true });
    } catch (err) {
      if (!isGone(err)) this.#log('error', `could not list ${rel || '.'}: ${err.message}`);
      return files;
    }
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (this.isIgnored(child) || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) files.push(...(await this.walk(child)));
      else if (entry.isFile()) files.push(child);
    }
    return files;
  }

  /**
   * Look at one file on disk right now, for restore: { status: 'ok', buf, hash } or
   * 'absent' / 'folder' / 'skipped' (too big, locked, a link...) with a `reason`.
   */
  async readCurrent(rel) {
    const abs = toAbs(this.root, rel);
    let st;
    try {
      st = await fsp.lstat(abs);
    } catch (err) {
      if (isGone(err)) return { status: 'absent' };
      throw err;
    }
    if (st.isDirectory()) return { status: 'folder' };
    if (!st.isFile()) return { status: 'skipped', reason: 'it is a link or special file' };
    if (st.size > this.maxBytes) return { status: 'skipped', reason: `it is larger than ${this.config.maxFileSizeMB} MB` };
    const buf = await this.#readWithRetry(rel, abs);
    if (buf === null) return { status: 'skipped', reason: 'another program has it locked' };
    if (buf === GONE) return { status: 'absent' };
    return { status: 'ok', buf, hash: sha256(buf) };
  }

  /** Run `fn` when no other save/restore of this same file is running. */
  exclusive(rel, fn) {
    const key = this.#key(rel);
    const previous = this.chains.get(key) ?? Promise.resolve();
    const run = previous.then(fn);
    const settled = run.catch(() => {});
    this.chains.set(key, settled);
    settled.then(() => {
      if (this.chains.get(key) === settled) this.chains.delete(key);
    });
    return run;
  }

  // ---------------------------------------------------------------- baseline and catch-up

  /**
   * Compare the folder with what timestone last knew and record the differences.
   * First ever run: takes the baseline. Later runs: catches up on changes made while we weren't watching.
   */
  async scan() {
    const first = this.db.getMeta('baseline_ms') === null;
    const result = { baseline: first, files: 0, baselined: 0, added: 0, modified: 0, deleted: 0 };
    const tally = (versions) => {
      for (const v of versions) {
        if (v.kind === 'baseline') result.baselined++;
        else if (v.kind === 'add') result.added++;
        else if (v.kind === 'modify') result.modified++;
        else if (v.kind === 'delete') result.deleted++;
      }
    };

    const seen = new Set();
    this.catchUpFloor = this.stoppedMs ?? this.#lastStopped();
    try {
      for (const rel of await this.walk('')) {
        seen.add(this.#key(rel));
        result.files++;
        tally(await this.snapshotPath(rel, { baseline: first, catchUp: !first }));
      }
      // Files we knew about that are no longer there (or can no longer be seen).
      for (const row of this.db.liveFiles()) {
        if (!seen.has(this.#key(row.path))) tally(await this.snapshotPath(row.path));
      }
    } finally {
      this.catchUpFloor = 0;
    }

    if (first) this.db.setMeta('baseline_ms', this.now());
    return result;
  }

  // ---------------------------------------------------------------- watching

  /** Start watching, then take the baseline / catch up. Resolves with the scan result. */
  async start() {
    if (this.watcher) throw new TimestoneError('Already watching.', 'ERUNNING');
    this.#acquireLock();
    try {
      this.watcher = fs.watch(this.root, { recursive: true }, (_event, filename) => this.#onEvent(filename));
      this.watcher.on('error', (err) => this.#log('error', `watcher problem: ${err.message}`));
    } catch (err) {
      this.#releaseLock();
      throw err;
    }
    process.on('exit', this.exitHandler);
    try {
      // Remember when we were last running BEFORE saying "I'm running now": the scan needs the old value.
      this.stoppedMs = this.#lastStopped();
      this.#markAlive();
    } catch (err) {
      this.watcher.close(); // don't leave a watcher and a lock behind if we couldn't even start
      this.watcher = null;
      process.off('exit', this.exitHandler);
      this.#releaseLock();
      throw err;
    }
    this.heartbeat = setInterval(() => {
      try {
        this.#markAlive();
      } catch {
        // the database may be briefly busy; the next beat will do
      }
    }, this.opts.heartbeatMs);
    this.heartbeat.unref();
    try {
      return await this.scan();
    } catch (err) {
      this.scanFailed = true; // we did not finish catching up: don't claim "alive until now" when closing
      throw err;
    } finally {
      this.stoppedMs = null;
      this.#scheduleAutoPrune();
    }
  }

  /**
   * Apply the retention rules about once a day while watching (turn off with "autoPrune": false in config.json).
   * The first time we see a folder we only start the clock, so nothing is ever thinned out on day one.
   */
  #scheduleAutoPrune() {
    if (!(this.opts.autoPrune ?? this.config.autoPrune) || this.pruneTimer) return;
    const check = () => {
      if (this.stopping || this.pruning) return;
      const last = Number(this.db.getMeta('last_prune_ms'));
      if (!last) return this.db.setMeta('last_prune_ms', this.now());
      if (this.now() - last < 24 * 3600e3) return;
      this.pruning = prune(this)
        .catch((err) => this.#log('error', `automatic prune failed: ${err.message}`))
        .finally(() => {
          this.pruning = null;
        });
    };
    check();
    this.pruneTimer = setInterval(check, 3600e3);
    this.pruneTimer.unref();
  }

  #onEvent(filename) {
    if (!filename) return;
    const rel = toRel(this.root, path.join(this.root, filename.toString()));
    if (rel === null || this.isIgnored(rel)) return;
    this.#schedule(rel);
  }

  /** (Re)start the quiet-period timer for one file: several quick writes become one version. */
  #schedule(rel) {
    const key = this.#key(rel);
    const existing = this.pending.get(key);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      this.pending.delete(key);
      this.#enqueue(rel);
    }, this.opts.debounceMs);
    this.pending.set(key, { rel, timer });
  }

  /** Run saves for the same file one after another, never at the same time. */
  #enqueue(rel) {
    const key = this.#key(rel);
    const previous = this.chains.get(key) ?? Promise.resolve();
    const run = previous
      .then(() => this.snapshotPath(rel))
      .catch((err) => this.#log('error', `could not save ${rel}: ${err.message}`));
    this.chains.set(key, run);
    run.then(() => {
      if (this.chains.get(key) === run) this.chains.delete(key);
    });
  }

  /** Resolves when nothing is waiting or being saved. (Mostly for tests.) */
  async idle() {
    for (;;) {
      if (this.pending.size > 0) {
        await sleep(this.opts.debounceMs + 10);
      } else if (this.chains.size > 0) {
        await Promise.allSettled([...this.chains.values()]);
      } else {
        return;
      }
    }
  }

  /** Stop watching. Anything still waiting for its quiet period is saved right now, not lost. */
  async close() {
    this.stopping = true;
    const wasWatching = this.watcher !== null;
    clearInterval(this.heartbeat);
    clearInterval(this.pruneTimer);
    this.watcher?.close();
    this.watcher = null;
    for (const { rel, timer } of this.pending.values()) {
      clearTimeout(timer);
      this.#enqueue(rel);
    }
    this.pending.clear();
    await Promise.allSettled([...this.chains.values(), this.pruning]);
    if (wasWatching && !this.scanFailed) this.#markAlive(); // the last moment we were certainly running
    process.off('exit', this.exitHandler);
    this.#releaseLock();
    this.db.close();
  }

  // ---------------------------------------------------------------- "is it running?"

  #readLock() {
    try {
      const info = JSON.parse(fs.readFileSync(this.lockFile, 'utf8'));
      return pidAlive(info.pid) ? info : null; // a dead pid means a leftover from a crash
    } catch {
      return null;
    }
  }

  #acquireLock() {
    const existing = this.#readLock();
    if (existing && existing.pid !== process.pid) {
      throw new TimestoneError(
        `${this.root} is already being watched by another timestone (process ${existing.pid}).`,
        'ERUNNING',
      );
    }
    fs.writeFileSync(this.lockFile, JSON.stringify({ pid: process.pid, startedMs: Date.now() }));
  }

  #releaseLock() {
    try {
      const info = JSON.parse(fs.readFileSync(this.lockFile, 'utf8'));
      if (info.pid === process.pid) fs.rmSync(this.lockFile, { force: true });
    } catch {
      // nothing to release
    }
  }

  /** Info about the timestone that is watching this folder right now (maybe another process), or null. */
  isRunning() {
    return this.#readLock();
  }

  // ---------------------------------------------------------------- status

  status() {
    const stats = this.db.stats();
    const running = this.#readLock();
    return {
      folder: this.root,
      folderId: this.db.getMeta('folder_id'),
      versions: stats.versions,
      files: stats.files,
      labels: stats.labels,
      oldestMs: stats.oldestMs,
      newestMs: stats.newestMs,
      diskBytes: dirSize(this.dir),
      lastPruneMs: Number(this.db.getMeta('last_prune_ms')) || null,
      running: running ? { pid: running.pid, startedMs: running.startedMs } : null,
    };
  }
}

const GONE = Symbol('gone');
