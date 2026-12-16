// Tests for the line diff and the .docx text reader.
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { diffLines, splitLines } from '../src/diff.js';
import { docxText, readZipEntry } from '../src/docx.js';
import { makeZip, wordDoc } from './helpers.js';

const side = (ops, keep) => ops.filter((o) => o.t === 'ctx' || o.t === keep).map((o) => o.text);

test('splitLines ignores a final newline and handles Windows line endings', () => {
  assert.deepEqual(splitLines('a\nb\n'), ['a', 'b']);
  assert.deepEqual(splitLines('a\r\nb\r\n\r\nc'), ['a', 'b', '', 'c']);
  assert.deepEqual(splitLines(''), []);
});

test('identical texts have no changes', () => {
  const { ops } = diffLines('one\ntwo\n', 'one\ntwo\n');
  assert.deepEqual(ops.map((o) => o.t), ['ctx', 'ctx']);
});

test('added, removed and changed lines are marked', () => {
  const { ops } = diffLines('keep\nold\nend\n', 'keep\nnew one\nnew two\nend\n');
  assert.deepEqual(ops, [
    { t: 'ctx', text: 'keep' },
    { t: 'del', text: 'old' },
    { t: 'add', text: 'new one' },
    { t: 'add', text: 'new two' },
    { t: 'ctx', text: 'end' },
  ]);
  assert.deepEqual(diffLines('', 'x\ny').ops, [{ t: 'add', text: 'x' }, { t: 'add', text: 'y' }]);
  assert.deepEqual(diffLines('x\ny', '').ops, [{ t: 'del', text: 'x' }, { t: 'del', text: 'y' }]);
});

test('a diff always reproduces both texts (random inputs)', () => {
  let seed = 12345;
  const rand = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let round = 0; round < 300; round++) {
    const make = () => Array.from({ length: rand(40) }, () => 'line' + rand(6));
    const a = make();
    const b = make();
    const { ops, approximate } = diffLines(a.join('\n'), b.join('\n'));
    assert.equal(approximate, false);
    assert.deepEqual(side(ops, 'del'), a, `old side, round ${round}`);
    assert.deepEqual(side(ops, 'add'), b, `new side, round ${round}`);
  }
});

test('the diff is minimal for a simple move', () => {
  const { ops } = diffLines('a\nb\nc\nd\n', 'a\nc\nd\nb\n');
  assert.equal(ops.filter((o) => o.t !== 'ctx').length, 2);
});

test('texts that are completely different still work (falls back to remove-all/add-all)', () => {
  const a = Array.from({ length: 3000 }, (_, i) => `old ${i}`).join('\n');
  const b = Array.from({ length: 3000 }, (_, i) => `new ${i}`).join('\n');
  const { ops, approximate } = diffLines(a, b);
  assert.equal(approximate, true);
  assert.deepEqual(side(ops, 'del'), a.split('\n'));
  assert.deepEqual(side(ops, 'add'), b.split('\n'));
});

// ------------------------------------------------------------------ .docx

test('reads the text of a .docx, one paragraph per line, with entities decoded', () => {
  const doc = wordDoc(['Chapter 1', 'Tom &amp; Jerry &lt;3', '', 'Caf&#233; &#x263A;']);
  assert.equal(docxText(doc), 'Chapter 1\nTom & Jerry <3\n\nCafé ☺');
});

test('handles tabs, line breaks and several runs in one paragraph', () => {
  const xml = '<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>world</w:t></w:r><w:r><w:br/></w:r><w:r><w:t>next line</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p></w:body></w:document>';
  assert.equal(docxText(makeZip({ 'word/document.xml': xml })), 'Hello\tworld\nnext line\nSecond');
  assert.equal(docxText(makeZip({ 'word/document.xml': xml }, { store: true })), 'Hello\tworld\nnext line\nSecond');
});

test('files that are not a Word document are reported, not crashed on', () => {
  assert.throws(() => docxText(Buffer.from('plain text, not a zip')), /not a zip/);
  assert.throws(() => docxText(makeZip({ 'other.txt': 'x' })), /does not look like a Word document/);
  assert.throws(() => docxText(Buffer.alloc(0)), /not a zip/);
  const damaged = wordDoc(['hi']);
  damaged.writeUInt32LE(0, damaged.length - 22 + 16); // central directory offset -> garbage
  assert.throws(() => docxText(damaged));
  assert.equal(readZipEntry(makeZip({ a: '1' }), 'missing'), null);
});
