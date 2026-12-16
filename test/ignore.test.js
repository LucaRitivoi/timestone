// Tests for ignore rules and config.json handling.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { compileIgnore } from '../src/ignore.js';
import { DEFAULT_CONFIG, loadConfig } from '../src/config.js';
import { tempFolder } from './helpers.js';

const ignored = compileIgnore(DEFAULT_CONFIG.ignore);

test('default rules ignore the files the spec lists', () => {
  for (const rel of [
    '.timestone/db.sqlite',
    'sub/.timestone/x',
    '.git/config',
    'app/node_modules/pkg/index.js',
    '~$report.docx',
    'a/~$report.docx',
    'scratch.tmp',
    'scratch.TEMP',
    '.~lock.notes.odt#',
    'file.swp',
    'file.swo',
    'notes.txt~',
    '.DS_Store',
    'photos/Thumbs.db',
    'desktop.ini',
  ]) {
    assert.equal(ignored(rel), true, `${rel} should be ignored`);
  }
});

test('normal files are not ignored', () => {
  for (const rel of ['essay.docx', 'notes/today.md', 'my.tmp.backup.txt', 'tilde~middle.txt', 'gitignore.txt', 'src/main.js']) {
    assert.equal(ignored(rel), false, `${rel} should be kept`);
  }
});

test('.timestone is always ignored, even if config.json forgets it', () => {
  const only = compileIgnore(['*.log']);
  assert.equal(only('.timestone/db.sqlite'), true);
  assert.equal(only('a.log'), true);
  assert.equal(only('a.txt'), false);
});

test('special characters in patterns are taken literally', () => {
  const rule = compileIgnore(['draft (old).txt', 'a+b?.md']);
  assert.equal(rule('draft (old).txt'), true);
  assert.equal(rule('draft old.txt'), false);
  assert.equal(rule('a+bX.md'), true);
});

test('config.json is created with defaults, and edits are respected', () => {
  const { dir, cleanup } = tempFolder();
  try {
    const file = path.join(dir, 'config.json');
    assert.deepEqual(loadConfig(file), { ...DEFAULT_CONFIG, ignore: [...DEFAULT_CONFIG.ignore] });
    assert.ok(fs.existsSync(file));
    // settings the owner leaves out fall back to the defaults (including the retention rules)
    fs.writeFileSync(file, JSON.stringify({ ignore: ['*.psd'], maxFileSizeMB: 5 }));
    assert.deepEqual(loadConfig(file), { ignore: ['*.psd'], maxFileSizeMB: 5, retention: DEFAULT_CONFIG.retention, autoPrune: true });
    // retention can be changed one number at a time; autoPrune can be turned off
    fs.writeFileSync(file, JSON.stringify({ retention: { keepAllHours: 48 }, autoPrune: false }));
    const edited = loadConfig(file);
    assert.deepEqual(edited.retention, { keepAllHours: 48, hourlyDays: 7, dailyDays: 90 });
    assert.equal(edited.autoPrune, false);
    // nonsense is refused with a clear message
    fs.writeFileSync(file, JSON.stringify({ retention: { hourlyDays: 'a week' } }));
    assert.throws(() => loadConfig(file), { code: 'ECONFIG' });
    fs.writeFileSync(file, JSON.stringify({ autoPrune: 'yes' }));
    assert.throws(() => loadConfig(file), { code: 'ECONFIG' });
  } finally {
    cleanup();
  }
});

test('a broken config.json is reported and left untouched', () => {
  const { dir, cleanup } = tempFolder();
  try {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, '{ "ignore": [ oops');
    assert.throws(() => loadConfig(file), { code: 'ECONFIG' });
    assert.equal(fs.readFileSync(file, 'utf8'), '{ "ignore": [ oops');
    fs.writeFileSync(file, JSON.stringify({ maxFileSizeMB: -1 }));
    assert.throws(() => loadConfig(file), { code: 'ECONFIG' });
    fs.writeFileSync(file, JSON.stringify({ ignore: 'nope' }));
    assert.throws(() => loadConfig(file), { code: 'ECONFIG' });
  } finally {
    cleanup();
  }
});
