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
  // How long versions are kept (see docs/SPEC.md "Retention"): everything for keepAllHours, then
  // one per hour until they are hourlyDays old, one per day until dailyDays old, then one per week.
  retention: { keepAllHours: 24, hourlyDays: 7, dailyDays: 90 },
  // While watching, apply the retention rules about once a day. Turn off to only prune with "timestone prune".
  autoPrune: true,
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
    return { ...DEFAULT_CONFIG, ignore: [...DEFAULT_CONFIG.ignore], retention: { ...DEFAULT_CONFIG.retention } };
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

  const retention = { ...DEFAULT_CONFIG.retention, ...(parsed.retention ?? {}) };
  for (const key of Object.keys(DEFAULT_CONFIG.retention)) {
    if (typeof retention[key] !== 'number' || !(retention[key] >= 0)) {
      throw new TimestoneError(`"retention.${key}" in ${file} must be a number (0 or more).`, 'ECONFIG');
    }
  }
  const autoPrune = parsed.autoPrune ?? DEFAULT_CONFIG.autoPrune;
  if (typeof autoPrune !== 'boolean') throw new TimestoneError(`"autoPrune" in ${file} must be true or false.`, 'ECONFIG');
  return { ignore, maxFileSizeMB, retention, autoPrune };
}
