// Reads (and creates, the first time) .timestone/config.json: ignore rules and size limit.
import fs from 'node:fs';
import { TimestoneError } from './util.js';

export const DEFAULT_CONFIG = Object.freeze({
  ignore: [
    '.timestone/',
    '.git/',
    'node_modules/',
    '~$*',
    '*.tmp',
    '*.temp',
    '.~lock.*',
    '*.swp',
    '*.swo',
    '*~',
    '.DS_Store',
    'Thumbs.db',
    'desktop.ini',
  ],
  maxFileSizeMB: 50,
});

/**
 * Load config.json. If it doesn't exist it is written with the defaults so the owner can edit it.
 * If it exists but is broken we stop with a clear message: we never overwrite a file the owner edited.
 */
export function loadConfig(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    fs.writeFileSync(file, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
    return { ...DEFAULT_CONFIG, ignore: [...DEFAULT_CONFIG.ignore] };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new TimestoneError(
      `Cannot read ${file}: ${err.message}\nFix the file (or delete it to get the defaults back) and run timestone again.`,
      'ECONFIG',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TimestoneError(`${file} must contain a JSON object like {"ignore": [...], "maxFileSizeMB": 50}.`, 'ECONFIG');
  }

  const ignore = parsed.ignore ?? DEFAULT_CONFIG.ignore;
  if (!Array.isArray(ignore) || ignore.some((p) => typeof p !== 'string')) {
    throw new TimestoneError(`"ignore" in ${file} must be a list of text patterns.`, 'ECONFIG');
  }
  const maxFileSizeMB = parsed.maxFileSizeMB ?? DEFAULT_CONFIG.maxFileSizeMB;
  if (typeof maxFileSizeMB !== 'number' || !(maxFileSizeMB > 0)) {
    throw new TimestoneError(`"maxFileSizeMB" in ${file} must be a number greater than 0.`, 'ECONFIG');
  }
  return { ignore, maxFileSizeMB };
}
