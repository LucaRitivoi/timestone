// Tests for the object store: round trips, deduplication, atomic writes, damage detection.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ObjectStore, sha256 } from '../src/store.js';
import { tempFolder } from './helpers.js';

test('stores and reads back contents (compressed, named by SHA-256)', async () => {
  const { dir, cleanup } = tempFolder();
  try {
    const store = new ObjectStore(dir);
    const buf = Buffer.from('hello hello hello hello hello hello');
    const hash = await store.put(buf);
    assert.equal(hash, sha256(buf));
    assert.ok(fs.existsSync(path.join(dir, 'objects', hash.slice(0, 2), hash.slice(2))));
    assert.deepEqual(await store.get(hash), buf);
  } finally {
    cleanup();
  }
});

test('identical contents are stored once', async () => {
  const { dir, cleanup } = tempFolder();
  try {
    const store = new ObjectStore(dir);
    await store.put(Buffer.from('same'));
    await store.put(Buffer.from('same'));
    await Promise.all([store.put(Buffer.from('same')), store.put(Buffer.from('same'))]);
    const files = fs.readdirSync(path.join(dir, 'objects')).flatMap((d) => fs.readdirSync(path.join(dir, 'objects', d)));
    assert.equal(files.length, 1);
  } finally {
    cleanup();
  }
});

test('empty files and binary data work', async () => {
  const { dir, cleanup } = tempFolder();
  try {
    const store = new ObjectStore(dir);
    const empty = await store.put(Buffer.alloc(0));
    assert.equal((await store.get(empty)).length, 0);
    const bin = Buffer.from([0, 255, 1, 254, 0, 0, 7]);
    assert.deepEqual(await store.get(await store.put(bin)), bin);
  } finally {
    cleanup();
  }
});

test('leaves no temp files behind', async () => {
  const { dir, cleanup } = tempFolder();
  try {
    const store = new ObjectStore(dir);
    await store.put(Buffer.from('one'));
    await store.put(Buffer.from('two'));
    assert.deepEqual(fs.readdirSync(path.join(dir, 'tmp')), []);
  } finally {
    cleanup();
  }
});

test('a damaged object is reported, not returned', async () => {
  const { dir, cleanup } = tempFolder();
  try {
    const store = new ObjectStore(dir);
    const hash = await store.put(Buffer.from('precious words'));
    // Replace the object with a valid gzip of *different* contents.
    const { gzipSync } = await import('node:zlib');
    fs.writeFileSync(store.objectPath(hash), gzipSync(Buffer.from('something else')));
    await assert.rejects(store.get(hash), { code: 'ECORRUPT' });
    // Not even gzip.
    fs.writeFileSync(store.objectPath(hash), 'garbage');
    await assert.rejects(store.get(hash), { code: 'ECORRUPT' });
  } finally {
    cleanup();
  }
});

test('a missing object is reported', async () => {
  const { dir, cleanup } = tempFolder();
  try {
    const store = new ObjectStore(dir);
    await assert.rejects(store.get('ab'.repeat(32)), { code: 'EMISSING' });
  } finally {
    cleanup();
  }
});
