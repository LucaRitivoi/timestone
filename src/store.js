// The object store: file contents, gzip-compressed, named by their SHA-256 hash.
// Identical contents are stored once. Objects are written atomically (temp file, then rename)
// and their hash is checked every time they are read, so damage is noticed, never hidden.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { TimestoneError } from './util.js';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export class ObjectStore {
  /** @param {string} dir the .timestone folder */
  constructor(dir) {
    this.objectsDir = path.join(dir, 'objects');
    this.tmpDir = path.join(dir, 'tmp');
    fs.mkdirSync(this.objectsDir, { recursive: true });
    fs.mkdirSync(this.tmpDir, { recursive: true });
    this.#cleanTmp();
  }

  /**
   * Leftovers from a crash in the middle of a write. Safe to remove: they were never referenced.
   * Only old ones: another timestone (the one watching, while this process just shows the timeline or runs
   * `status`) may be writing a temp file right now.
   */
  #cleanTmp() {
    for (const name of fs.readdirSync(this.tmpDir)) {
      const file = path.join(this.tmpDir, name);
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > 3600e3) fs.rmSync(file, { force: true });
      } catch {
        // already gone
      }
    }
  }

  objectPath(hash) {
    return path.join(this.objectsDir, hash.slice(0, 2), hash.slice(2));
  }

  has(hash) {
    return fs.existsSync(this.objectPath(hash));
  }

  /**
   * Mark an existing object as "used just now". Pruning only deletes objects nobody has touched
   * recently, so a save that reuses an old object can never lose it to a prune running at the same time.
   * Returns false if there is no such object.
   */
  touch(hash) {
    try {
      const now = new Date();
      fs.utimesSync(this.objectPath(hash), now, now);
      return true;
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      // It exists but we can't refresh its time right now (antivirus, another program holding it): that must
      // not make a save fail. The object is there, which is all the save needs.
      return fs.existsSync(this.objectPath(hash));
    }
  }

  /** When an object was last written or used (ms), or 0 if it is gone. */
  mtimeOf(hash) {
    try {
      return fs.statSync(this.objectPath(hash)).mtimeMs;
    } catch {
      return 0;
    }
  }

  /** Every stored object: { hash, size, mtimeMs } (used by prune to find unreferenced ones). */
  *list() {
    for (const sub of fs.readdirSync(this.objectsDir)) {
      const dir = path.join(this.objectsDir, sub);
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        try {
          const st = fs.statSync(path.join(dir, name));
          if (st.isFile()) yield { hash: sub + name, size: st.size, mtimeMs: st.mtimeMs };
        } catch {
          // removed while we were looking
        }
      }
    }
  }

  /** Delete one object (only prune does this, and only for contents no version points to). */
  remove(hash) {
    fs.rmSync(this.objectPath(hash), { force: true });
  }

  /** Store contents (if not already stored). Returns the hash. */
  async put(buf, hash = sha256(buf)) {
    const target = this.objectPath(hash);
    if (this.touch(hash)) return hash;

    const compressed = await gzip(buf);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const tmp = path.join(this.tmpDir, `${hash}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
    await fsp.writeFile(tmp, compressed, { flush: true });
    try {
      await fsp.rename(tmp, target);
    } catch (err) {
      await fsp.rm(tmp, { force: true });
      // Another writer stored the same object a moment ago: that's fine, it is identical.
      if (!fs.existsSync(target)) throw err;
    }
    return hash;
  }

  /** Read contents back. Throws if the object is missing or does not match its hash. */
  async get(hash) {
    let compressed;
    try {
      compressed = await fsp.readFile(this.objectPath(hash));
    } catch (err) {
      if (err.code === 'ENOENT') throw new TimestoneError(`Stored version ${hash.slice(0, 12)} is missing.`, 'EMISSING');
      throw err;
    }
    let buf;
    try {
      buf = await gunzip(compressed);
    } catch {
      throw new TimestoneError(`Stored version ${hash.slice(0, 12)} is damaged (cannot be decompressed).`, 'ECORRUPT');
    }
    if (sha256(buf) !== hash) {
      throw new TimestoneError(`Stored version ${hash.slice(0, 12)} is damaged (hash mismatch).`, 'ECORRUPT');
    }
    return buf;
  }
}
