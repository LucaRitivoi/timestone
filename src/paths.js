// Path helpers. Inside timestone every file path is "relative to the watched folder,
// with forward slashes" (e.g. "essays/draft 1.txt"), on every operating system.
import fs from 'node:fs';
import path from 'node:path';

/** Absolute path -> "a/b/c.txt". Returns null if the path is outside the folder (or is the folder). */
export function toRel(root, abs) {
  const rel = path.relative(root, abs);
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

/** "a/b/c.txt" -> absolute path under root. Throws if it would escape the folder. */
export function toAbs(root, rel) {
  const abs = path.join(root, ...rel.split('/'));
  if (rel !== '' && toRel(root, abs) === null) throw new Error(`path escapes the watched folder: ${rel}`);
  return abs;
}

/** Same folder? (Windows paths ignore case.) */
export function samePath(a, b) {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/** Is `inner` equal to or inside `outer`? */
export function isInside(outer, inner) {
  const rel = path.relative(path.resolve(outer), path.resolve(inner));
  if (rel === '') return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Starting from `dir`, look upwards for a folder timestone has watched (like git finds .git). */
export function findWatchedRoot(dir) {
  let current = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(current, '.timestone', 'db.sqlite'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
