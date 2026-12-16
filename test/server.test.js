// Tests for the HUD server: security rules, the API the page uses, live updates, and restores through it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { startServer } from '../src/server.js';
import { tempFolder, write, remove, open, makeClock, waitFor, wordDoc, sleep } from './helpers.js';

/** Open a folder with some history and a running HUD server. */
async function hudTest(name, body) {
  test(name, async () => {
    const { dir, cleanup } = tempFolder('ts-hud');
    const clock = makeClock();
    const ts = open(dir, { now: clock.now });
    const hud = await startServer(ts, { port: 0 });
    const api = {
      get: async (p, init) => fetch(hud.url.slice(0, -1) + p, init),
      json: async (p) => (await fetch(hud.url.slice(0, -1) + p)).json(),
      post: (p, body, headers = {}) =>
        fetch(hud.url.slice(0, -1) + p, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-timestone': '1', ...headers },
          body: JSON.stringify(body),
        }),
    };
    try {
      await body({ dir, ts, clock, hud, api });
    } finally {
      await hud.close();
      await ts.close().catch(() => {});
      cleanup();
    }
  });
}

/** Raw request, so we can send any Host header we like. */
const rawRequest = (hud, { method = 'GET', pathname = '/api/info', headers = {} }) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: hud.port, method, path: pathname, headers }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? '{}' : undefined);
  });

/** A small history: essay.txt v1 -> v2 -> v3, photo.png, notes.docx, gone.txt (deleted), later.txt (added). */
async function seed({ dir, ts, clock }) {
  write(dir, 'essay.txt', 'line one\nline two\nline three\n');
  write(dir, 'photo.png', Buffer.from([137, 80, 78, 71, 1, 2, 3]));
  write(dir, 'notes.docx', wordDoc(['Chapter 1', 'Original text']));
  write(dir, 'gone.txt', 'will be deleted');
  write(dir, 'blob.bin', Buffer.from([0, 1, 2, 0, 3]));
  write(dir, 'page.html', '<script>alert(1)</script>');
  await ts.scan();
  const times = { t1: clock.t };
  clock.advance(60_000);
  write(dir, 'essay.txt', 'line one\nline 2 changed\nline three\nline four\n');
  write(dir, 'notes.docx', wordDoc(['Chapter 1', 'Edited text']));
  remove(dir, 'gone.txt');
  for (const rel of ['essay.txt', 'notes.docx', 'gone.txt']) await ts.snapshotPath(rel);
  times.t2 = clock.t;
  clock.advance(60_000);
  write(dir, 'later.txt', 'new');
  await ts.snapshotPath('later.txt');
  times.t3 = clock.t;
  clock.advance(60_000);
  return times;
}

// ------------------------------------------------------------------ security

hudTest('only requests for 127.0.0.1 / localhost with the right port are answered (Host check)', async ({ hud }) => {
  assert.equal((await rawRequest(hud, { headers: { host: `127.0.0.1:${hud.port}` } })).status, 200);
  assert.equal((await rawRequest(hud, { headers: { host: `localhost:${hud.port}` } })).status, 200);
  for (const host of ['evil.example.com', `evil.example.com:${hud.port}`, '127.0.0.1', `127.0.0.1:${hud.port + 1}`, `127.0.0.1.evil.com:${hud.port}`]) {
    const r = await rawRequest(hud, { headers: { host } });
    assert.equal(r.status, 403, `Host ${host} must be refused`);
    assert.doesNotMatch(r.text, /folder|root/);
  }
});

hudTest('POST needs the x-timestone header, and cross-site requests are refused', async ({ api, hud }) => {
  const ok = { path: 'x', time: 1 };
  assert.equal((await api.post('/api/restore-file', ok, { 'x-timestone': '' })).status, 403);
  const noHeader = await fetch(`${hud.url}api/label`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noHeader.status, 403);
  // a web page on another site would send these:
  assert.equal((await api.post('/api/label', { time: 1, text: 'x' }, { origin: 'https://evil.example.com' })).status, 403);
  assert.equal((await api.post('/api/label', { time: 1, text: 'x' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await rawRequest(hud, { pathname: '/api/info', headers: { host: `127.0.0.1:${hud.port}`, 'sec-fetch-site': 'cross-site' } })).status, 403);
  // same-origin is fine
  assert.equal((await api.post('/api/label', { time: 1, text: 'x' }, { origin: `http://127.0.0.1:${hud.port}`, 'sec-fetch-site': 'same-origin' })).status, 200);
});

hudTest('POST bodies must be JSON objects of a sensible size', async ({ api, hud }) => {
  const wrongType = await fetch(`${hud.url}api/label`, { method: 'POST', headers: { 'content-type': 'text/plain', 'x-timestone': '1' }, body: '{}' });
  assert.equal(wrongType.status, 415);
  assert.equal((await api.post('/api/label', [1, 2])).status, 400);
  const huge = await fetch(`${hud.url}api/label`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-timestone': '1' }, body: JSON.stringify({ text: 'x'.repeat(200_000), time: 1 }) });
  assert.equal(huge.status, 413);
});

hudTest('only the HUD\'s own files are served (no path tricks)', async ({ hud }) => {
  const home = await fetch(hud.url);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(await home.text(), /timestone/i);
  for (const p of ['/package.json', '/../package.json', '/js/../../package.json', '/%2e%2e/package.json', '/js/..%2f..%2fpackage.json', '/..%5c..%5cpackage.json', '/src/server.js', '/.timestone/db.sqlite', '/js/nope.js', '/CLAUDE.md']) {
    const r = await rawRequest(hud, { pathname: p, headers: { host: `127.0.0.1:${hud.port}` } });
    assert.equal(r.status, 404, `${p} must not be served`);
  }
});

hudTest('the pixel font and the HUD scripts are served, and nothing else under fonts/ or js/', async ({ hud }) => {
  const ask = (pathname) => rawRequest(hud, { pathname, headers: { host: `127.0.0.1:${hud.port}` } });
  const font = await fetch(`${hud.url}fonts/VT323-Regular.ttf`);
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/ttf');
  assert.equal(font.headers.get('x-content-type-options'), 'nosniff');
  const bytes = Buffer.from(await font.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 4)], [0, 1, 0, 0]); // a real TrueType file
  assert.ok(fs.existsSync(new URL('../src/hud/fonts/OFL.txt', import.meta.url)), 'the font license ships next to the font');
  for (const p of ['/fonts/OFL.txt', '/fonts/nope.ttf', '/fonts/../package.json', '/fonts/..%2fhud.css', '/js/VT323-Regular.ttf', '/fonts/a.js', '/fonts/x/y.ttf', '/VT323-Regular.ttf.exe']) {
    assert.equal((await ask(p)).status, 404, `${p} must not be served`);
  }
  assert.equal((await ask('/js/crt-boot.js')).status, 200);
  const home = await fetch(hud.url);
  assert.match(home.headers.get('content-security-policy'), /font-src 'self'/);
  assert.match(home.headers.get('content-security-policy'), /script-src 'self'/); // still no inline scripts
});

test('the page keeps its message bars in the layout, never floating over other controls', () => {
  const css = fs.readFileSync(new URL('../src/hud/hud.css', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/hud/index.html', import.meta.url), 'utf8');
  const rule = (selector) => new RegExp(`(?:^|\\n)${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
  for (const selector of ['.toasts', '.toast', '.banner']) {
    assert.ok(rule(selector), `${selector} has a rule`);
    assert.doesNotMatch(rule(selector), /position:\s*(fixed|absolute)/, `${selector} must stay in the flow of the page`);
  }
  // order in the page: panels, then the message bars, then the action buttons
  const at = (needle) => html.indexOf(needle);
  assert.ok(at('class="cols"') < at('id="toasts"') && at('id="toasts"') < at('class="actions"'));
  assert.ok(at('id="banner"') < at('class="timeline-panel"'));
  // the scanline overlay never takes clicks, and file contents sit above it
  assert.match(rule('.crt-fx') + css.match(/html\.crt \.crt-fx\s*\{[^}]*\}/)?.[0], /pointer-events:\s*none/);
  assert.match(rule('.viewer'), /z-index:\s*2/);
  assert.match(rule('.history'), /z-index:\s*2/);
});

hudTest('paths that leave the folder are refused by the API', async ({ api }) => {
  for (const bad of ['../x', '..%5Cx', 'a/../../x', '.timestone/db.sqlite']) {
    assert.equal((await api.get(`/api/history?path=${bad}`)).status, 400, bad);
  }
  assert.equal((await api.get('/api/version/999999/raw')).status, 404);
  assert.equal((await api.get('/api/version/abc/raw')).status, 404);
});

// ------------------------------------------------------------------ the API the page uses

hudTest('info and timeline data', async (ctx) => {
  const { api } = ctx;
  await seed(ctx);
  const info = await api.json('/api/info');
  assert.equal(info.versions, 10, '7 baseline + 3 changes... see below');
  assert.equal(info.files, 6);
  assert.equal(typeof info.name, 'string');
  const { times, labels } = await api.json('/api/times');
  assert.equal(times.length, info.versions);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.deepEqual(labels, []);
});

hudTest('the folder at a moment, with badges for what happened since', async (ctx) => {
  const { api } = ctx;
  const t = await seed(ctx);
  const tree = await api.json(`/api/tree?t=${t.t1}`);
  const byPath = Object.fromEntries(tree.files.map((f) => [f.path, f.status]));
  assert.deepEqual(byPath, {
    'blob.bin': 'same',
    'essay.txt': 'changed',
    'gone.txt': 'deleted',
    'later.txt': 'added',
    'notes.docx': 'changed',
    'page.html': 'same',
    'photo.png': 'same',
  });
  // the present: nothing differs
  const now = await api.json('/api/tree');
  assert.equal(now.t, null);
  assert.deepEqual([...new Set(now.files.map((f) => f.status))], ['same']);
  assert.ok(!now.files.some((f) => f.path === 'gone.txt'));
  // the fingerprint changes when the picture changes, and not when it doesn't
  const again = await api.json(`/api/tree?t=${t.t1}`);
  assert.equal(again.sig, tree.sig);
  assert.notEqual(now.sig, tree.sig);
  // before anything existed
  assert.deepEqual((await api.json(`/api/tree?t=${t.t1 - 1000}`)).files.filter((f) => f.status !== 'added'), []);
});

hudTest('history of a file', async (ctx) => {
  const { api } = ctx;
  await seed(ctx);
  const h = await api.json('/api/history?path=essay.txt');
  assert.deepEqual(h.versions.map((v) => v.kind), ['baseline', 'modify']);
  assert.equal((await api.json('/api/history?path=gone.txt')).versions.at(-1).kind, 'delete');
});

hudTest('previews: text, image, Word document, binary, deleted', async (ctx) => {
  const { api } = ctx;
  await seed(ctx);
  const id = async (p, i = 0) => (await api.json(`/api/history?path=${p}`)).versions[i].id;
  const text = await api.json(`/api/version/${await id('essay.txt')}/preview`);
  assert.equal(text.type, 'text');
  assert.equal(text.text, 'line one\nline two\nline three\n');
  assert.equal((await api.json(`/api/version/${await id('photo.png')}/preview`)).type, 'image');
  const docx = await api.json(`/api/version/${await id('notes.docx')}/preview`);
  assert.equal(docx.type, 'docx');
  assert.equal(docx.text, 'Chapter 1\nOriginal text');
  assert.equal((await api.json(`/api/version/${await id('blob.bin')}/preview`)).type, 'other');
  assert.equal((await api.json(`/api/version/${await id('gone.txt', 1)}/preview`)).type, 'deleted');
});

hudTest('raw versions are served safely (no script can run from a saved file)', async (ctx) => {
  const { api } = ctx;
  await seed(ctx);
  const id = async (p) => (await api.json(`/api/history?path=${p}`)).versions[0].id;
  const png = await api.get(`/api/version/${await id('photo.png')}/raw`);
  assert.equal(png.headers.get('content-type'), 'image/png');
  assert.deepEqual([...Buffer.from(await png.arrayBuffer())], [137, 80, 78, 71, 1, 2, 3]);
  const html = await api.get(`/api/version/${await id('page.html')}/raw`);
  assert.match(html.headers.get('content-type'), /^text\/plain/, 'saved HTML is shown as text, never run');
  assert.match(html.headers.get('content-security-policy'), /sandbox/);
  assert.equal(html.headers.get('x-content-type-options'), 'nosniff');
  const dl = await api.get(`/api/version/${await id('essay.txt')}/raw?download=1`);
  assert.equal(dl.headers.get('content-type'), 'application/octet-stream');
  assert.match(dl.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''essay\.txt$/);
  assert.equal(await dl.text(), 'line one\nline two\nline three\n');
});

hudTest('differences from now: text and Word documents', async (ctx) => {
  const { api } = ctx;
  await seed(ctx);
  const versions = async (p) => (await api.json(`/api/history?path=${p}`)).versions;
  const [oldEssay, newEssay] = await versions('essay.txt');
  const d = await api.json(`/api/diff?from=${oldEssay.id}&to=${newEssay.id}`);
  assert.equal(d.added, 2);
  assert.equal(d.removed, 1);
  assert.deepEqual(d.ops.filter((o) => o.t !== 'ctx'), [
    { t: 'del', text: 'line two' },
    { t: 'add', text: 'line 2 changed' },
    { t: 'add', text: 'line four' },
  ]);
  const [oldDoc, newDoc] = await versions('notes.docx');
  const dd = await api.json(`/api/diff?from=${oldDoc.id}&to=${newDoc.id}`);
  assert.deepEqual(dd.ops.filter((o) => o.t !== 'ctx'), [{ t: 'del', text: 'Original text' }, { t: 'add', text: 'Edited text' }]);
  // not text / not the same file
  const blob = (await versions('blob.bin'))[0];
  assert.equal((await api.get(`/api/diff?from=${blob.id}&to=${blob.id}`)).status, 400);
  assert.equal((await api.get(`/api/diff?from=${oldEssay.id}&to=${blob.id}`)).status, 400);
});

// ------------------------------------------------------------------ actions

hudTest('restoring one file from the HUD, then undoing it', async (ctx) => {
  const { api, dir } = ctx;
  const t = await seed(ctx);
  const r = await (await api.post('/api/restore-file', { path: 'essay.txt', time: t.t1 })).json();
  assert.equal(r.unchanged, false);
  assert.equal(fs.readFileSync(path.join(dir, 'essay.txt'), 'utf8'), 'line one\nline two\nline three\n');
  const undo = await api.post('/api/restore-file', { path: 'essay.txt', time: r.beforeMs });
  assert.equal(undo.status, 200);
  assert.equal(fs.readFileSync(path.join(dir, 'essay.txt'), 'utf8'), 'line one\nline 2 changed\nline three\nline four\n');
  // errors are explained, not crashes
  const bad = await api.post('/api/restore-file', { path: 'later.txt', time: t.t1 });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /didn't exist yet/);
});

hudTest('restoring the whole folder from the HUD: needs confirmation, shows a plan, can be undone', async (ctx) => {
  const { api, dir } = ctx;
  const t = await seed(ctx);
  const plan = await api.json(`/api/plan-folder?t=${t.t1}`);
  assert.deepEqual(plan.restore.map((p) => [p.path, p.action]), [['essay.txt', 'revert'], ['gone.txt', 'bring back'], ['notes.docx', 'revert']]);
  assert.deepEqual(plan.trash.map((p) => p.path), ['later.txt']);

  assert.equal((await api.post('/api/restore-folder', { time: t.t1 })).status, 400, 'no confirm, no restore');
  assert.ok(fs.existsSync(path.join(dir, 'later.txt')));

  const r = await (await api.post('/api/restore-folder', { time: t.t1, confirm: true })).json();
  assert.equal(r.restored, 3);
  assert.equal(r.trashed, 1);
  assert.ok(fs.existsSync(path.join(dir, 'gone.txt')));
  assert.equal(fs.existsSync(path.join(dir, 'later.txt')), false);
  assert.ok(fs.existsSync(path.join(dir, r.trashDir, 'later.txt')));

  // the label for the moment before is on the timeline
  const { labels } = await api.json('/api/times');
  assert.match(labels.at(-1).text, /^Before restore to /);

  const undo = await (await api.post('/api/restore-folder', { time: r.preMs, confirm: true })).json();
  assert.deepEqual(undo.problems, []);
  assert.ok(fs.existsSync(path.join(dir, 'later.txt')));
  assert.equal(fs.existsSync(path.join(dir, 'gone.txt')), false);
});

hudTest('labels: added through the HUD and returned with the timeline', async (ctx) => {
  const { api } = ctx;
  const t = await seed(ctx);
  assert.equal((await api.post('/api/label', { time: t.t2, text: '   ' })).status, 400);
  const made = await (await api.post('/api/label', { time: t.t2, text: 'before teacher feedback' })).json();
  assert.equal(made.text, 'before teacher feedback');
  assert.deepEqual((await api.json('/api/times')).labels.map((l) => [l.time_ms, l.text]), [[t.t2, 'before teacher feedback']]);
});

// ------------------------------------------------------------------ live updates

hudTest('the page is told about new versions as they happen (server-sent events)', async (ctx) => {
  const { hud, dir, ts } = ctx;
  await ts.scan();
  const events = [];
  const req = http.get(`${hud.url}api/events`, (res) => {
    let buffer = '';
    res.on('data', (d) => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        const name = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (name) events.push({ name, data: JSON.parse(data) });
      }
    });
  });
  try {
    await waitFor(() => events.some((e) => e.name === 'hello'), 3000, 'hello event');
    write(dir, 'live.txt', 'hi');
    await ts.snapshotPath('live.txt');
    await waitFor(() => events.some((e) => e.name === 'versions'), 3000, 'versions event');
    const v = events.find((e) => e.name === 'versions').data[0];
    assert.equal(v.path, 'live.txt');
    assert.equal(v.kind, 'add');
    ts.db.addLabel(Date.now(), 'a moment');
    await waitFor(() => events.some((e) => e.name === 'labels'), 3000, 'labels event');
  } finally {
    req.destroy();
  }
});

hudTest('versions that were already there before the page connected are not announced again as new', async (ctx) => {
  const { hud, dir, ts, api } = ctx;
  write(dir, 'a.txt', 'one');
  write(dir, 'b.txt', 'two');
  await ts.scan(); // two versions exist, and nobody has the page open yet
  await sleep(1000); // the server checks the database a couple of times a second
  const info = await api.json('/api/info');
  const events = [];
  const req = http.get(`${hud.url}api/events`, (res) => {
    res.on('data', (d) => {
      for (const m of String(d).matchAll(/^event: (.*)$/gm)) events.push(m[1]);
    });
  });
  try {
    await waitFor(() => events.includes('hello'), 3000, 'hello event');
    await sleep(1200); // long enough for several checks
    assert.deepEqual(events.filter((e) => e === 'versions'), [], 'the page already counted these versions when it loaded');
    assert.equal(info.versions, 2);
  } finally {
    req.destroy();
  }
});

test('a busy port moves to the next one, unless a port was asked for explicitly', async () => {
  const a = tempFolder('ts-hud');
  const b = tempFolder('ts-hud');
  const one = open(a.dir);
  const two = open(b.dir);
  const first = await startServer(one, { port: 0 });
  try {
    const second = await startServer(two, { port: first.port });
    assert.equal(second.port, first.port + 1);
    await second.close();
    await assert.rejects(startServer(two, { port: first.port, strictPort: true }), { code: 'EPORT' });
  } finally {
    await first.close();
    await one.close();
    await two.close();
    a.cleanup();
    b.cleanup();
  }
});
