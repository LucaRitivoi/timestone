// The HUD's local web server. It only listens on 127.0.0.1, checks the Host header (so other
// websites can't reach it through DNS tricks), and requires an `x-timestone: 1` header on every POST.
// The page asks it questions like "what did the folder look like at time T?" and it answers
// from the database, without reading file contents. Only previews read contents.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffLines } from './diff.js';
import { docxText } from './docx.js';
import { restoreFile, restoreFolder, planFolderRestore, normalizeRel } from './restore.js';
import { TimestoneError, dirSize } from './util.js';

const HUD_DIR = fileURLToPath(new URL('./hud/', import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const MAX_PREVIEW_BYTES = 1_500_000;
const MAX_BODY_BYTES = 64 * 1024;
const NOW = Number.MAX_SAFE_INTEGER; // "the present", for state-at-time queries

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
};
// The only names the page may ask for: top-level html/css/svg/js, js/<name>.js and fonts/<name>.ttf.
const STATIC_NAME = /^(?:(?:js\/[a-z0-9][a-z0-9._-]*\.js)|(?:fonts\/[a-z0-9][a-z0-9._-]*\.ttf)|(?:[a-z0-9][a-z0-9._-]*\.(?:html|js|css|svg)))$/i;
const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.xml', '.html', '.htm', '.css', '.js', '.mjs', '.ts', '.jsx', '.tsx',
  '.py', '.rb', '.java', '.c', '.h', '.cpp', '.hpp', '.cs', '.go', '.rs', '.php', '.sh', '.bat', '.ps1', '.yml', '.yaml',
  '.toml', '.ini', '.cfg', '.conf', '.log', '.sql', '.tex', '.bib', '.rtf', '.srt', '.vtt', '.svg', '.gitignore',
]);

/**
 * Start the HUD server for an opened engine.
 * @param {import('./engine.js').Timestone} ts
 * @param {{ port?: number, strictPort?: boolean }} [opts]
 * @returns {Promise<{ url: string, port: number, close: () => Promise<void> }>}
 */
export async function startServer(ts, { port = 4949, strictPort = false } = {}) {
  const app = new Hud(ts);
  const server = http.createServer((req, res) => app.handle(req, res, server));

  let chosen = port;
  for (let attempt = 0; ; attempt++) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(chosen, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      break;
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
      if (strictPort || attempt >= 20) {
        throw new TimestoneError(`Port ${chosen} is already in use. Try another with --port <number>.`, 'EPORT');
      }
      chosen++;
    }
  }
  app.port = server.address().port;
  app.startPolling();
  return {
    url: `http://127.0.0.1:${app.port}/`,
    port: app.port,
    close: () => app.close(server),
  };
}

class Hud {
  constructor(ts) {
    this.ts = ts;
    this.port = 0;
    this.clients = new Set(); // open server-sent-event connections
    this.lastId = ts.db.maxId();
    this.lastLabelSig = this.#labelSig();
    this.diskCache = { at: 0, bytes: 0 };
    this.timer = null;
  }

  // ---------------------------------------------------------------- live updates (server-sent events)

  #labelSig() {
    const labels = this.ts.db.labels();
    return `${labels.length}:${labels.at(-1)?.id ?? 0}`;
  }

  /** Check the database a couple of times a second: changes may come from another timestone process. */
  startPolling() {
    this.timer = setInterval(() => {
      try {
        // Keep up even when no page is open: a page that connects later has already loaded everything up to
        // now from /api/info, so it must only hear about what happens after that (the "hello" event covers the gap).
        const rows = this.ts.db.versionsSince(this.lastId);
        if (rows.length > 0) {
          this.lastId = rows.at(-1).id;
          if (this.clients.size > 0) this.#broadcast('versions', rows.map(publicVersion));
        }
        const sig = this.#labelSig();
        if (sig !== this.lastLabelSig) {
          this.lastLabelSig = sig;
          if (this.clients.size > 0) this.#broadcast('labels', this.ts.db.labels());
        }
      } catch {
        // the database may be briefly busy; try again next time
      }
    }, 400);
    this.timer.unref();
  }

  #broadcast(event, data) {
    const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.clients) res.write(message);
  }

  async close(server) {
    clearInterval(this.timer);
    for (const res of this.clients) res.end();
    this.clients.clear();
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  // ---------------------------------------------------------------- request handling

  async handle(req, res) {
    try {
      const reject = this.#checkRequest(req);
      if (reject) return sendText(res, 403, reject);

      const url = new URL(req.url, `http://127.0.0.1:${this.port}`);
      const route = url.pathname;
      if (req.method === 'POST') return await this.#post(req, res, route);
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method not allowed');
      if (route.startsWith('/api/')) return await this.#get(req, res, route, url.searchParams);
      return await this.#static(res, route);
    } catch (err) {
      if (err instanceof TimestoneError || err instanceof HttpError) {
        return sendJson(res, err.status ?? 400, { error: err.message, code: err.code });
      }
      this.ts.emit('log', { level: 'error', message: `HUD request failed: ${err.stack ?? err}` });
      return sendJson(res, 500, { error: 'Something went wrong inside timestone. See .timestone/timestone.log.' });
    }
  }

  /** Returns a reason to refuse, or null if the request is fine. */
  #checkRequest(req) {
    const host = String(req.headers.host ?? '').toLowerCase();
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return 'Unexpected Host header.';
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return 'Cross-site requests are not allowed.';
    const origin = req.headers.origin;
    if (origin && origin !== `http://127.0.0.1:${this.port}` && origin !== `http://localhost:${this.port}`) {
      return 'Unexpected Origin.';
    }
    if (req.method === 'POST' && req.headers['x-timestone'] !== '1') return 'Missing x-timestone header.';
    return null;
  }

  async #static(res, route) {
    const name = route === '/' ? 'index.html' : route.slice(1);
    // only plain file names (and js/…, fonts/…) inside the hud folder
    if (!STATIC_NAME.test(name)) return sendText(res, 404, 'Not found');
    const file = path.join(HUD_DIR, ...name.split('/'));
    let body;
    try {
      body = await fsp.readFile(file);
    } catch {
      return sendText(res, 404, 'Not found');
    }
    const headers = {
      'Content-Type': STATIC_TYPES[path.extname(name).toLowerCase()],
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    };
    if (name === 'index.html') {
      headers['Content-Security-Policy'] =
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
      headers['X-Frame-Options'] = 'DENY';
      headers['Referrer-Policy'] = 'no-referrer';
    }
    res.writeHead(200, headers);
    res.end(body);
  }

  // ---------------------------------------------------------------- GET /api/...

  async #get(req, res, route, q) {
    const ts = this.ts;
    switch (route) {
      case '/api/info': {
        if (Date.now() - this.diskCache.at > 5000) this.diskCache = { at: Date.now(), bytes: dirSize(ts.dir) };
        const stats = ts.db.stats();
        return sendJson(res, 200, {
          name: path.basename(ts.root),
          root: ts.root,
          version: VERSION,
          now: ts.now(),
          ...stats,
          diskBytes: this.diskCache.bytes,
          diskWarning: this.diskCache.bytes > 2 * 1024 ** 3,
          watching: Boolean(ts.watcher) || ts.isRunning() !== null,
          pid: process.pid,
          maxId: ts.db.maxId(),
        });
      }
      case '/api/times':
        return sendJson(res, 200, { times: ts.db.times(), labels: ts.db.labels(), maxId: ts.db.maxId() });

      case '/api/tree':
        return sendJson(res, 200, this.#tree(timeParam(q.get('t'), NOW)));

      case '/api/history': {
        const rel = normalizeRel(ts, q.get('path'));
        return sendJson(res, 200, { path: rel, versions: ts.db.history(rel).map(publicVersion) });
      }
      case '/api/plan-folder': {
        const t = timeParam(q.get('t'));
        const plan = planFolderRestore(ts, t);
        return sendJson(res, 200, {
          timeMs: t,
          restore: plan.restore.map(({ path: p, action, size }) => ({ path: p, action, size })),
          trash: plan.trash,
          unchanged: plan.unchanged,
        });
      }
      case '/api/diff':
        return sendJson(res, 200, await this.#diff(intParam(q.get('from')), intParam(q.get('to'))));

      case '/api/events': {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Content-Type-Options': 'nosniff',
        });
        res.write(`retry: 1500\nevent: hello\ndata: ${JSON.stringify({ maxId: ts.db.maxId() })}\n\n`);
        this.clients.add(res);
        const beat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
        req.on('close', () => {
          clearInterval(beat);
          this.clients.delete(res);
        });
        return;
      }
    }

    const m = /^\/api\/version\/(\d+)\/(raw|preview)$/.exec(route);
    if (m) {
      const version = this.#version(Number(m[1]));
      return m[2] === 'raw' ? this.#raw(res, version, q.get('download') === '1') : sendJson(res, 200, await this.#preview(version));
    }
    return sendJson(res, 404, { error: 'Unknown request.' });
  }

  /** The folder at time T, with a badge for each file compared with now. */
  #tree(t) {
    const ts = this.ts;
    const current = new Map(ts.db.liveFiles().filter((r) => !ts.isIgnored(r.path)).map((r) => [ts.key(r.path), r]));
    const files = [];
    const seen = new Set();
    for (const row of ts.db.stateAt(t)) {
      if (row.kind === 'delete' || ts.isIgnored(row.path)) continue;
      const k = ts.key(row.path);
      seen.add(k);
      const now = current.get(k);
      const status = !now ? 'deleted' : now.hash !== row.hash ? 'changed' : 'same';
      files.push({ path: row.path, size: row.size, id: row.id, time_ms: row.time_ms, status, nowId: now?.id ?? null });
    }
    for (const [k, row] of current) {
      if (!seen.has(k)) files.push({ path: row.path, size: row.size, id: row.id, time_ms: row.time_ms, status: 'added', nowId: row.id });
    }
    files.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: 'base' }));
    // a cheap fingerprint: the page skips redrawing when it is unchanged
    let sig = files.length;
    const code = { same: 0, changed: 1, deleted: 2, added: 3 };
    for (const f of files) sig = (sig * 33 + f.id * 4 + code[f.status]) % 4294967291;
    return { t: t === NOW ? null : t, sig, files };
  }

  #version(id) {
    const version = this.ts.db.getVersion(id);
    if (!version) throw new HttpError(404, 'No such version.');
    return version;
  }

  async #raw(res, version, download) {
    if (!version.hash) throw new HttpError(404, 'That version is a deletion: there are no contents.');
    const buf = await this.ts.store.get(version.hash);
    const ext = path.extname(version.path).toLowerCase();
    const name = path.basename(version.path);
    const headers = {
      'Content-Length': buf.length,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable', // a version never changes
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    };
    if (download) {
      headers['Content-Type'] = 'application/octet-stream';
      headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))}`;
    } else if (IMAGE_TYPES[ext]) {
      headers['Content-Type'] = IMAGE_TYPES[ext];
    } else {
      headers['Content-Type'] = 'text/plain; charset=utf-8';
    }
    res.writeHead(200, headers);
    res.end(buf);
  }

  /** What the preview pane should show for a version. */
  async #preview(version) {
    const base = { id: version.id, path: version.path, time_ms: version.time_ms, kind: version.kind, size: version.size };
    if (!version.hash) return { ...base, type: 'deleted' };
    const ext = path.extname(version.path).toLowerCase();
    if (IMAGE_TYPES[ext] && ext !== '.svg') return { ...base, type: 'image' };
    const text = await this.#textOf(version, ext);
    if (text === null) return { ...base, type: IMAGE_TYPES[ext] ? 'image' : 'other' };
    const truncated = text.length > MAX_PREVIEW_BYTES;
    return { ...base, type: ext === '.docx' ? 'docx' : 'text', text: truncated ? text.slice(0, MAX_PREVIEW_BYTES) : text, truncated };
  }

  /** The readable text of a version (plain text or .docx), or null if it isn't text. */
  async #textOf(version, ext) {
    if (!version.hash || version.size > 40 * 1024 * 1024) return null;
    const buf = await this.ts.store.get(version.hash);
    if (ext === '.docx') {
      try {
        return docxText(buf);
      } catch {
        return null;
      }
    }
    if (!TEXT_EXTS.has(ext) && buf.subarray(0, 8000).includes(0)) return null;
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return TEXT_EXTS.has(ext) ? buf.toString('latin1') : null;
    }
  }

  async #diff(fromId, toId) {
    const from = this.#version(fromId);
    const to = this.#version(toId);
    if (from.path !== to.path) throw new HttpError(400, 'Can only compare two versions of the same file.');
    const ext = path.extname(from.path).toLowerCase();
    const a = await this.#textOf(from, ext);
    const b = await this.#textOf(to, ext);
    if (a === null || b === null) throw new HttpError(400, "This kind of file can't be compared line by line.");
    const { ops, approximate } = diffLines(a, b);
    const added = ops.filter((o) => o.t === 'add').length;
    const removed = ops.filter((o) => o.t === 'del').length;
    return { ops, approximate, added, removed, same: added === 0 && removed === 0 };
  }

  // ---------------------------------------------------------------- POST /api/...

  async #post(req, res, route) {
    const body = await readJson(req);
    const ts = this.ts;
    switch (route) {
      case '/api/restore-file': {
        const result = await restoreFile(ts, body.path, intParam(body.time, 'time'));
        return sendJson(res, 200, {
          path: result.path,
          unchanged: Boolean(result.unchanged),
          fromMs: result.from.time_ms,
          beforeMs: result.beforeMs ?? null,
          restoredMs: result.restoredMs ?? null,
        });
      }
      case '/api/restore-folder': {
        if (body.confirm !== true) throw new HttpError(400, 'A whole-folder restore needs confirm: true.');
        const r = await restoreFolder(ts, intParam(body.time, 'time'));
        return sendJson(res, 200, { ...r });
      }
      case '/api/label': {
        const text = String(body.text ?? '').trim().slice(0, 200);
        if (!text) throw new HttpError(400, 'A label needs some text.');
        const time = intParam(body.time, 'time');
        const id = ts.db.addLabel(time, text);
        return sendJson(res, 200, { id, time_ms: time, text });
      }
    }
    return sendJson(res, 404, { error: 'Unknown request.' });
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const publicVersion = (v) => ({ id: v.id, path: v.path, time_ms: v.time_ms, kind: v.kind, size: v.size });

function intParam(value, name = 'id') {
  const n = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isSafeInteger(n) || n < 0) {
    throw new HttpError(400, `Missing or invalid "${name}".`);
  }
  return n;
}

function timeParam(value, fallback) {
  if ((value === null || value === undefined || value === '') && fallback !== undefined) return fallback;
  return intParam(value, 't');
}

async function readJson(req) {
  const type = String(req.headers['content-type'] ?? '');
  if (!type.startsWith('application/json')) throw new HttpError(415, 'Send JSON.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Request too large.');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value;
  } catch {
    throw new HttpError(400, 'That is not valid JSON.');
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
  res.end(text);
}
