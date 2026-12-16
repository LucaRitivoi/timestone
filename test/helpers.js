// Shared test helpers: temporary folders (never the owner's real files) and quick waiting.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Timestone } from '../src/engine.js';

/** A fresh empty folder under the system temp folder. Removed by cleanup(). */
export function tempFolder(name = 'ts-test') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  // on Windows a just-closed watcher can hold the folder for a moment, so try again a few times
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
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

// ---- a tiny zip/.docx builder, so tests can make Word documents without any library
const crcTable = (() => {
  return Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** Build a small zip file in memory: { "name": "contents" } (deflated or stored). */
export function makeZip(files, { store = false } = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text);
    const data = store ? raw : zlib.deflateRawSync(raw);
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(store ? 0 : 8, 10);
    entry.writeUInt32LE(crc32(raw), 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

export const wordDoc = (paragraphs) =>
  makeZip({
    '[Content_Types].xml': '<Types/>',
    'word/document.xml':
      '<?xml version="1.0"?><w:document><w:body>' +
      paragraphs.map((p) => `<w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join('') +
      '</w:body></w:document>',
  });

