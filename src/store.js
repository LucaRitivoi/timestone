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

  /** Leftovers from a crash in the middle of a write. Safe to remove: they were never referenced. */
  #cleanTmp() {
    for (const name of fs.readdirSync(this.tmpDir)) {
      fs.rmSync(path.join(this.tmpDir, name), { force: true });
    }
  }

  objectPath(hash) {
    return path.join(this.objectsDir, hash.slice(0, 2), hash.slice(2));
  }

  has(hash) {
    return fs.existsSync(this.objectPath(hash));
  }

  /** Store contents (if not already stored). Returns the hash. */
  async put(buf, hash = sha256(buf)) {
    const target = this.objectPath(hash);
    if (fs.existsSync(target)) return hash;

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
