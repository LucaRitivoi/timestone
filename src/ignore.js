// Decides which files timestone should not save, from the patterns in config.json.
//   "node_modules/"  (ends with a slash)  -> a folder with this name, at any depth
//   "*.tmp", "~$*"   (anything else)      -> a file name; * matches any text, ? one character
// Matching ignores upper/lower case, because Windows does.

const regexEscape = (s) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');

function globToRegExp(glob) {
  const body = [...glob].map((ch) => (ch === '*' ? '.*' : ch === '?' ? '.' : regexEscape(ch))).join('');
  return new RegExp(`^${body}$`, 'i');
}

export function compileIgnore(patterns) {
  const dirNames = new Set();
  const fileGlobs = [];
  for (const raw of patterns) {
    const pattern = String(raw).trim();
    if (!pattern) continue;
    if (pattern.endsWith('/')) dirNames.add(pattern.slice(0, -1).toLowerCase());
    else fileGlobs.push(globToRegExp(pattern));
  }
  // timestone's own folder is always ignored, whatever config.json says.
  dirNames.add('.timestone');

  /** @param {string} rel path relative to the folder, with forward slashes */
  return function isIgnored(rel) {
    const parts = rel.split('/');
    for (const part of parts) {
      if (dirNames.has(part.toLowerCase())) return true;
    }
    const name = parts[parts.length - 1];
    return fileGlobs.some((re) => re.test(name));
  };
}
