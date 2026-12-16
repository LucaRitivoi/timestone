// The HUD's brain: keeps track of "which moment are we looking at, which file is selected", asks the
// server about it, and updates the timeline, the folder tree and the preview. Also the actions.
import { $, el, bus, fmtFull, fmtIso, fmtDayName, fmtAgo, fmtBytes, lowerBound, upperBound, debounce, tickTo } from './util.js';
import * as api from './api.js';
import { Timeline } from './timeline.js';
import { Tree } from './tree.js';
import { Preview } from './preview.js';
import { confirmFolderRestore, promptLabel, toast, modalIsOpen } from './dialogs.js';
import { initCrt } from './crt.js';

const S = {
  info: null,
  live: true, // following the present
  t: null, // the selected moment when not live (ms)
  files: [], // the folder at the selected moment
  byPath: new Map(),
  selected: null,
  lastPreviewKey: null,
};

const ui = {
  readoutTime: $('#readout-time'),
  readoutRel: $('#readout-rel'),
  liveTag: $('#live-tag'),
  folderName: $('#folder-name'),
  chipWatch: $('#chip-watch'),
  nFiles: $('#n-files'),
  nVersions: $('#n-versions'),
  status: $('#status-line'),
  legend: $('#legend'),
  chipDisk: $('#chip-disk'),
  treeCount: $('#tree-count'),
  btnRestoreFile: $('#btn-restore-file'),
  btnRestoreFolder: $('#btn-restore-folder'),
  btnLabel: $('#btn-label'),
  btnDownload: $('#btn-download'),
  hint: $('#action-hint'),
  banner: $('#banner'),
};

const timeline = new Timeline({
  track: $('#track'),
  canvas: $('#timeline'),
  scrubber: $('#scrubber'),
  tip: $('#hover-tip'),
  onScrub: (t) => scrubTo(t),
  onFlag: (label) => {
    timeline.animateTo(label.time_ms);
  },
});

const tree = new Tree({ container: $('#tree'), onSelect: (path) => select(path) });
const preview = new Preview({ head: $('#preview-head'), body: $('#preview-body'), history: $('#history') });

// ---------------------------------------------------------------- loading

async function start() {
  try {
    const [info, data] = await Promise.all([api.get('/api/info'), api.get('/api/times')]);
    S.info = info;
    timeline.setData(data);
    timeline.setNow(Date.now());
    timeline.fit();
    timeline.setSelected(null);
    renderChrome();
    renderReadout();
    await loadTree();
    api.connectEvents({
      hello: (h) => onHello(h),
      versions: (rows) => onVersions(rows),
      labels: (labels) => timeline.setLabels(labels),
      open: () => {
        ui.banner.classList.remove('show');
        setStatus();
      },
      error: () => showBanner('Lost contact with timestone. Trying to reconnect…'),
    });
    setInterval(tick, 1000);
    setInterval(refreshInfo, 15000);
  } catch (err) {
    showBanner(`Can't reach timestone: ${err.message}. Is it still running in your terminal?`);
  }
}

function showBanner(text) {
  ui.banner.textContent = text;
  ui.banner.classList.add('show');
  ui.status.textContent = 'LINK DOWN.';
}

/** The terminal-style status word in the header: READY. when idle, something short while working. */
function setStatus(text = 'READY.') {
  ui.status.textContent = text;
}

async function refreshInfo() {
  try {
    S.info = await api.get('/api/info');
    renderChrome();
  } catch {
    // the banner shows connection problems
  }
}

function renderChrome() {
  const info = S.info;
  ui.folderName.textContent = info.name;
  ui.folderName.title = info.root;
  document.title = `${info.name} · timestone`;
  ui.chipWatch.className = `chip ${info.watching ? 'on' : 'off'}`;
  ui.chipWatch.textContent = info.watching ? 'WATCHING' : 'NOT WATCHING';
  ui.chipWatch.title = info.watching
    ? 'timestone is saving every change in this folder.'
    : 'Nothing is saving changes right now. Run "timestone watch" in this folder to keep recording.';
  tickTo(ui.nFiles, info.files, (n) => String(n).padStart(3, '0'));
  tickTo(ui.nVersions, info.versions, (n) => String(n).padStart(4, '0'));
  ui.chipDisk.textContent = `disk ${fmtBytes(info.diskBytes)}`;
  ui.chipDisk.className = `chip dim${info.diskWarning ? ' warn' : ''}`;
  ui.chipDisk.title = info.diskWarning ? '.timestone is over 2 GB. Old versions can be pruned.' : 'Disk used by .timestone';
}

// ---------------------------------------------------------------- which moment are we looking at

/** The scrubber moved to `t` (from dragging, a click, or an animation). */
function scrubTo(t) {
  if (!timeline.anim) stepAnchor = null; // the person grabbed the scrubber: forget where the last key press was heading
  S.live = false;
  S.t = t;
  renderReadout();
  requestTree();
}

function goLive() {
  stepAnchor = null;
  timeline.stopAnimation();
  S.live = true;
  S.t = null;
  timeline.setNow(Date.now());
  timeline.setSelected(null);
  timeline.reveal();
  renderReadout();
  requestTree();
}

function renderReadout() {
  const t = S.live ? Date.now() : S.t;
  ui.readoutTime.textContent = fmtIso(t);
  ui.readoutRel.textContent = S.live ? `${fmtDayName(t)} · the present` : `${fmtDayName(t)} · ${fmtAgo(t)}`;
  ui.liveTag.classList.toggle('show', S.live);
  renderActions();
}

function tick() {
  if (S.live) timeline.setNow(Date.now());
  else timeline.now = Date.now();
  renderReadout();
}

// Ask the server for the folder at the selected moment. If the scrubber moves while we wait,
// we ask once more with the newest moment (so dragging never queues up a backlog).
let treeBusy = false;
let treeAgain = false;
function requestTree() {
  if (treeBusy) {
    treeAgain = true;
    return;
  }
  treeBusy = true;
  treeAgain = false;
  loadTree()
    .catch((err) => showBanner(err.message))
    .finally(() => {
      treeBusy = false;
      if (treeAgain) requestTree();
    });
}

async function loadTree() {
  const data = await api.get(S.live ? '/api/tree' : `/api/tree?t=${S.t}`);
  S.files = data.files;
  S.byPath = new Map(data.files.map((f) => [f.path, f]));
  tree.render(data.files, data.sig);
  const n = data.files.filter((f) => f.status !== 'added').length;
  tickTo(ui.treeCount, n, (v) => `${String(v).padStart(3, '0')} file${v === 1 ? '' : 's'}`, 220);
  renderEmptyState();
  refreshPreview();
  renderActions();
}

function renderEmptyState() {
  const treeEl = $('#tree');
  let note = $('#tree-empty');
  if (!note) {
    note = el('div', 'tree-empty');
    note.id = 'tree-empty';
    treeEl.after(note);
  }
  const none = S.files.length === 0;
  const early = !S.live && S.files.every((f) => f.status === 'added');
  note.textContent = none
    ? 'Nothing saved yet. As soon as a file in this folder changes, it will show up here.'
    : early
      ? 'Nothing existed yet at this moment.'
      : '';
  note.classList.toggle('show', note.textContent !== '');
}

// ---------------------------------------------------------------- selecting a file

function select(path) {
  S.selected = path;
  tree.setSelected(path);
  tree.reveal(path);
  S.lastPreviewKey = null;
  refreshPreview();
  renderActions();
}

function currentEntry() {
  return S.selected ? S.byPath.get(S.selected) ?? null : null;
}

function refreshPreview(force = false) {
  if (!S.selected) {
    if (S.lastPreviewKey !== 'none') {
      preview.showEmpty('Select a file to see how it looked at this moment.');
      S.lastPreviewKey = 'none';
    }
    return;
  }
  const entry = currentEntry();
  // (a file that is not in the folder at this moment has no version of its own: then the event in force is what changes)
  const inForce = entry ? '' : preview.activeIdAt(S.selected, S.live ? null : S.t);
  const key = `${S.selected}|${entry?.id}|${entry?.status}|${entry?.nowId}|${inForce}`;
  if (!force && key === S.lastPreviewKey) return;
  S.lastPreviewKey = key;
  preview.show(S.selected, S.live ? null : S.t, entry);
}

// ---------------------------------------------------------------- live updates

function onHello({ maxId }) {
  if (S.info && maxId > S.info.maxId) reloadEverything();
}

async function reloadEverything() {
  try {
    const [info, data] = await Promise.all([api.get('/api/info'), api.get('/api/times')]);
    S.info = info;
    timeline.setData(data);
    renderChrome();
    requestTree();
  } catch {
    // the banner shows connection problems
  }
}

const refreshSoon = debounce(() => requestTree(), 160);
function onVersions(allRows) {
  const rows = allRows.filter((r) => r.id > S.info.maxId); // never count a version twice
  if (rows.length === 0) return;
  S.info.versions += rows.length;
  S.info.maxId = rows.at(-1).id;
  timeline.addTimes(rows.map((r) => r.time_ms));
  if (S.live) timeline.setNow(Date.now());
  for (const r of rows) preview.invalidate(r.path);
  if (S.selected && rows.some((r) => r.path === S.selected)) S.lastPreviewKey = null;
  renderChrome();
  refreshSoon();
}

// ---------------------------------------------------------------- stepping through versions

// Where the last arrow-key press is heading. Pressing again before the glide finishes builds on that.
let stepAnchor = null;

/** Jump to the previous/next version (of everything, or of just the selected file). */
function step(direction, fileOnly) {
  let times = timeline.times;
  if (fileOnly && S.selected) {
    const versions = preview.historyData.get(S.selected);
    if (versions) times = versions.map((v) => v.time_ms);
  }
  const current = stepAnchor ?? (S.live ? (timeline.times.at(-1) ?? 0) : S.t);
  if (direction < 0) {
    const i = lowerBound(times, current) - 1;
    if (i >= 0) jumpTo(times[i]);
  } else {
    const i = upperBound(times, current);
    if (i < times.length) jumpTo(times[i]);
    else goLive();
  }
}

function jumpTo(t) {
  stepAnchor = t;
  timeline.animateTo(t);
  setTimeout(() => timeline.reveal(), 0);
}

// ---------------------------------------------------------------- actions

function renderActions() {
  const entry = currentEntry();
  const here = S.live ? null : S.t;
  const canFile = here !== null && entry && entry.status !== 'added';
  ui.btnRestoreFile.disabled = !canFile;
  ui.btnRestoreFolder.disabled = here === null;
  const dl = entry && ui.btnDownload;
  ui.btnDownload.classList.toggle('disabled', !dl);
  if (dl) {
    ui.btnDownload.href = `/api/version/${entry.id}/raw?download=1`;
    ui.btnDownload.removeAttribute('aria-disabled');
  } else {
    ui.btnDownload.removeAttribute('href');
    ui.btnDownload.setAttribute('aria-disabled', 'true');
  }
  ui.hint.textContent =
    here === null
      ? 'Drag the glowing scrubber back in time to restore something.'
      : !S.selected
        ? 'Pick a file on the left to restore just that file.'
        : entry?.status === 'added'
          ? "That file didn't exist yet at this moment."
          : '';
}

async function restoreFile() {
  const entry = currentEntry();
  if (!entry || S.live) return;
  ui.btnRestoreFile.disabled = true;
  setStatus('RESTORING…');
  try {
    const r = await api.post('/api/restore-file', { path: entry.path, time: S.t });
    if (r.unchanged) {
      toast(`${entry.path} already matches this moment. Nothing changed.`);
    } else {
      toast(`Restored ${entry.path} to its version from ${fmtFull(r.fromMs)}.`, {
        action: { label: 'Undo this restore', onClick: () => undo('/api/restore-file', { path: entry.path, time: r.beforeMs }, `Put ${entry.path} back as it was.`) },
      });
    }
    afterChange(entry.path);
  } catch (err) {
    toast(err.message, { type: 'error', ms: 14000 });
  } finally {
    setStatus();
    renderActions();
  }
}

async function restoreFolder() {
  if (S.live) return;
  const time = S.t;
  try {
    const plan = await api.get(`/api/plan-folder?t=${time}`);
    if (plan.restore.length + plan.trash.length === 0) {
      toast('The folder already matches this moment. Nothing to restore.');
      return;
    }
    if (!(await confirmFolderRestore(plan, time))) return;
    setStatus('RESTORING…');
    const r = await api.post('/api/restore-folder', { time, confirm: true });
    const parts = [`${r.restored} file${r.restored === 1 ? '' : 's'} restored`];
    if (r.trashed) parts.push(`${r.trashed} moved to ${r.trashDir.replaceAll('\\', '/')}`);
    if (r.problems.length > 0) {
      toast(`Restored with problems: ${r.problems.slice(0, 3).map((p) => `${p.path} (${p.message})`).join('; ')}${r.problems.length > 3 ? '…' : ''}`, { type: 'warn', ms: 20000 });
    }
    toast(`Folder restored: ${parts.join(', ')}.`, {
      action: { label: 'Undo this restore', onClick: () => undo('/api/restore-folder', { time: r.preMs, confirm: true }, 'Folder put back as it was before the restore.') },
      ms: 15000,
    });
    afterChange(null);
  } catch (err) {
    toast(err.message, { type: 'error', ms: 14000 });
  } finally {
    setStatus();
  }
}

async function undo(path, body, doneMessage) {
  try {
    await api.post(path, body);
    toast(doneMessage);
    afterChange(S.selected);
  } catch (err) {
    toast(`Couldn't undo: ${err.message}`, { type: 'error', ms: 14000 });
  }
}

function afterChange(path) {
  if (path) preview.invalidate(path);
  else for (const f of S.files) preview.invalidate(f.path);
  S.lastPreviewKey = null;
  requestTree();
  refreshInfo();
}

async function addLabel() {
  const time = S.live ? Date.now() : S.t;
  const text = await promptLabel(time);
  if (!text) return;
  try {
    const made = await api.post('/api/label', { time, text });
    timeline.setLabels([...timeline.labels, made]);
    toast(`Labelled ${fmtFull(time)}: ${text}`);
  } catch (err) {
    toast(err.message, { type: 'error' });
  }
}

// ---------------------------------------------------------------- wiring

ui.btnRestoreFile.addEventListener('click', restoreFile);
ui.btnRestoreFolder.addEventListener('click', restoreFolder);
ui.btnLabel.addEventListener('click', addLabel);
$('#btn-now').addEventListener('click', goLive);
$('#btn-prev').addEventListener('click', () => step(-1, false));
$('#btn-next').addEventListener('click', () => step(1, false));
$('#btn-zoom-in').addEventListener('click', () => timeline.zoom(0.5));
$('#btn-zoom-out').addEventListener('click', () => timeline.zoom(2));
$('#btn-fit').addEventListener('click', () => {
  timeline.fit();
  timeline.reveal();
});
$('#show-added').addEventListener('change', (e) => tree.setShowAdded(e.target.checked));
ui.btnDownload.addEventListener('click', (e) => {
  if (ui.btnDownload.getAttribute('aria-disabled') === 'true') e.preventDefault();
});
bus.on('jump', (t) => jumpTo(t));
bus.on('file-events', (data) => {
  timeline.setFileEvents(data);
  ui.legend.hidden = !data; // the colour key only matters while a file's events are on the timeline
});
initCrt($('#btn-crt'));

document.addEventListener('keydown', (e) => {
  if (modalIsOpen() || e.target.matches('input, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
  const handlers = {
    ArrowLeft: () => step(-1, e.shiftKey),
    ArrowRight: () => step(1, e.shiftKey),
    Home: () => timeline.times.length && jumpTo(timeline.times[0]),
    End: goLive,
    n: goLive,
    '+': () => timeline.zoom(0.6),
    '=': () => timeline.zoom(0.6),
    '-': () => timeline.zoom(1.6),
  };
  const fn = handlers[e.key];
  if (fn) {
    e.preventDefault();
    fn();
  }
});

start();
