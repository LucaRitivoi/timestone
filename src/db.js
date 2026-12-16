// The version index (node:sqlite): which file had which contents at which moment.
// Tables: versions, labels, meta (see docs/SPEC.md). File contents live in the object store.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { TimestoneError } from './util.js';

const SCHEMA_VERSION = 1;

// "Latest version of each path" -- the base of nearly every question we ask.
const LATEST_IDS = 'SELECT MAX(id) FROM versions GROUP BY path';

/** Smallest string greater than every path inside the folder `prefix` (which ends in "/"). */
const rangeEnd = (prefix) => prefix.slice(0, -1) + '0'; // "0" is the character right after "/"

export class VersionDB {
  /**
   * @param {string} file path of db.sqlite
   * @param {{caseInsensitive?: boolean}} opts only used when the database is created
   */
  constructor(file, { caseInsensitive = process.platform === 'win32' || process.platform === 'darwin' } = {}) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');

    const hasMeta = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
    if (!hasMeta) this.#create(caseInsensitive);

    this.stmts = { getMeta: this.db.prepare('SELECT value FROM meta WHERE key = ?') };
    const version = Number(this.getMeta('schema_version'));
    if (version > SCHEMA_VERSION) {
      throw new TimestoneError(
        `This folder was saved by a newer timestone (database version ${version}). Please update timestone.`,
        'ESCHEMA',
      );
    }
    this.caseInsensitive = this.getMeta('case_insensitive') === '1';
    // "does any version still use these contents?" (prune asks this for every unused stored file)
    this.db.exec('CREATE INDEX IF NOT EXISTS versions_hash ON versions (hash)');
    this.#prepare();
  }

  #create(caseInsensitive) {
    // Windows file names ignore case, so paths must compare that way too (chosen once, when created).
    const collate = caseInsensitive ? 'NOCASE' : 'BINARY';
    this.db.exec(`
      BEGIN;
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE versions (
        id      INTEGER PRIMARY KEY AUTOINCREMENT,
        path    TEXT NOT NULL COLLATE ${collate},
        time_ms INTEGER NOT NULL,
        hash    TEXT,
        size    INTEGER NOT NULL,
        kind    TEXT NOT NULL CHECK (kind IN ('add', 'modify', 'delete', 'restore', 'baseline'))
      );
      CREATE INDEX versions_path ON versions (path, id);
      CREATE INDEX versions_time ON versions (time_ms);
      CREATE TABLE labels (
        id      INTEGER PRIMARY KEY AUTOINCREMENT,
        time_ms INTEGER NOT NULL,
        text    TEXT NOT NULL
      );
      INSERT INTO meta (key, value) VALUES
        ('schema_version', '${SCHEMA_VERSION}'),
        ('case_insensitive', '${caseInsensitive ? 1 : 0}'),
        ('folder_id', '${crypto.randomUUID()}'),
        ('created_ms', '${Date.now()}');
      COMMIT;
    `);
  }

  #prepare() {
    const db = this.db;
    Object.assign(this.stmts, {
      setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
      insert: db.prepare('INSERT INTO versions (path, time_ms, hash, size, kind) VALUES (?, ?, ?, ?, ?)'),
      latest: db.prepare('SELECT * FROM versions WHERE path = ? ORDER BY id DESC LIMIT 1'),
      liveAll: db.prepare(`SELECT * FROM versions WHERE id IN (${LATEST_IDS}) AND kind != 'delete'`),
      liveUnder: db.prepare(
        `SELECT * FROM versions WHERE path >= ? AND path < ? AND id IN (${LATEST_IDS}) AND kind != 'delete'`,
      ),
      anyLiveUnder: db.prepare(
        `SELECT 1 FROM versions v WHERE v.path >= ? AND v.path < ? AND v.kind != 'delete'
           AND v.id = (SELECT MAX(id) FROM versions WHERE path = v.path) LIMIT 1`,
      ),
      counts: db.prepare(`SELECT COUNT(*) AS versions, MIN(time_ms) AS oldest, MAX(time_ms) AS newest FROM versions`),
      liveCount: db.prepare(`SELECT COUNT(*) AS n FROM versions WHERE id IN (${LATEST_IDS}) AND kind != 'delete'`),
      labelCount: db.prepare('SELECT COUNT(*) AS n FROM labels'),
      stateAt: db.prepare(
        `SELECT * FROM versions WHERE id IN (SELECT MAX(id) FROM versions WHERE time_ms <= ? GROUP BY path)`,
      ),
      versionAt: db.prepare('SELECT * FROM versions WHERE path = ? AND time_ms <= ? ORDER BY id DESC LIMIT 1'),
      getVersion: db.prepare('SELECT * FROM versions WHERE id = ?'),
      allVersions: db.prepare('SELECT * FROM versions ORDER BY path, id'),
      referenced: db.prepare('SELECT DISTINCT hash FROM versions WHERE hash IS NOT NULL'),
      isReferenced: db.prepare('SELECT 1 AS yes FROM versions WHERE hash = ? LIMIT 1'),
      history: db.prepare('SELECT * FROM versions WHERE path = ? ORDER BY id'),
      times: db.prepare('SELECT time_ms FROM versions ORDER BY id DESC LIMIT ?'),
      since: db.prepare('SELECT * FROM versions WHERE id > ? ORDER BY id LIMIT ?'),
      maxId: db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM versions'),
      addLabel: db.prepare('INSERT INTO labels (time_ms, text) VALUES (?, ?)'),
      labels: db.prepare('SELECT * FROM labels ORDER BY time_ms, id'),
    });
  }

  /** Every path's newest row at or before `timeMs` (deleted files appear as kind 'delete'). */
  stateAt(timeMs) {
    return this.stmts.stateAt.all(timeMs);
  }

  /** What one path looked like at `timeMs`: its newest row at or before then, or undefined. */
  versionAt(path, timeMs) {
    return this.stmts.versionAt.get(path, timeMs);
  }

  getVersion(id) {
    return this.stmts.getVersion.get(id);
  }

  /** All rows of one path, oldest first. */
  history(path) {
    return this.stmts.history.all(path);
  }

  /** Times of the newest `limit` versions, oldest first (for drawing the timeline). */
  times(limit = 300_000) {
    return this.stmts.times.all(limit).map((r) => r.time_ms).reverse();
  }

  /** Rows added after version id `id` (for live updates). */
  versionsSince(id, limit = 500) {
    return this.stmts.since.all(id, limit);
  }

  maxId() {
    return this.stmts.maxId.get().id;
  }

  addLabel(timeMs, text) {
    return Number(this.stmts.addLabel.run(timeMs, text).lastInsertRowid);
  }

  labels() {
    return this.stmts.labels.all();
  }

  getMeta(key) {
    return this.stmts.getMeta.get(key)?.value ?? null;
  }

  setMeta(key, value) {
    this.stmts.setMeta.run(key, String(value));
  }

  /** Add a row to the history. `hash` is null for deletes. Returns the new version's id. */
  insertVersion({ path, time_ms, hash = null, size = 0, kind }) {
    const { lastInsertRowid } = this.stmts.insert.run(path, time_ms, hash, size, kind);
    return Number(lastInsertRowid);
  }

  /** The newest version row of one path, or undefined. */
  latest(path) {
    return this.stmts.latest.get(path);
  }

  /** Every row, grouped by path then oldest first (what prune looks at). */
  allVersions() {
    return this.stmts.allVersions.all();
  }

  /** The hashes of every stored content some version still points to. */
  referencedHashes() {
    return new Set(this.stmts.referenced.all().map((r) => r.hash));
  }

  /** Does any version still point at these contents? */
  isReferenced(hash) {
    return this.stmts.isReferenced.get(hash) !== undefined;
  }

  /** Delete these version rows in one all-or-nothing step. Returns how many were removed. */
  deleteVersions(ids) {
    let removed = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const marks = chunk.map(() => '?').join(',');
        removed += Number(this.db.prepare(`DELETE FROM versions WHERE id IN (${marks})`).run(...chunk).changes);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return removed;
  }

  /** Newest row of every file that currently exists (not deleted). */
  liveFiles() {
    return this.stmts.liveAll.all();
  }

  /** Same, but only inside the folder `rel` (no trailing slash). */
  liveFilesUnder(rel) {
    const prefix = rel + '/';
    return this.stmts.liveUnder.all(prefix, rangeEnd(prefix));
  }

  hasLiveFilesUnder(rel) {
    const prefix = rel + '/';
    return this.stmts.anyLiveUnder.get(prefix, rangeEnd(prefix)) !== undefined;
  }

  stats() {
    const { versions, oldest, newest } = this.stmts.counts.get();
    return {
      versions,
      oldestMs: oldest,
      newestMs: newest,
      files: this.stmts.liveCount.get().n,
      labels: this.stmts.labelCount.get().n,
    };
  }

  close() {
    this.db.close();
  }
}
