// The folder as it was at the scrubber's moment. Rows are updated in place (not rebuilt), so
// while scrubbing files visibly appear, flash when their contents change, and fade out when they vanish.
import { el, fmtBytes } from './util.js';

const BADGES = {
  changed: ['changed', 'Changed since this moment'],
  deleted: ['deleted', 'Deleted since this moment'],
  added: ['new', 'Added after this moment (did not exist yet)'],
};
const AUTO_EXPAND_LIMIT = 150; // small folders open fully; big ones start collapsed

export class Tree {
  constructor({ container, onSelect }) {
    this.container = container;
    this.onSelect = onSelect;
    this.rows = new Map(); // key -> element
    this.expanded = new Set();
    this.known = new Set(); // folders we have seen (so a brand-new folder can open itself)
    this.selected = null;
    this.showAdded = true;
    this.files = [];
    this.sig = null;
    this.rendered = false;
    container.addEventListener('click', (e) => {
      const row = e.target.closest('.row');
      if (!row) return;
      if (row.dataset.kind === 'dir') this.#toggle(row.dataset.path);
      else this.onSelect(row.dataset.path);
    });
  }

  setSelected(path) {
    this.selected = path;
    for (const [key, row] of this.rows) row.classList.toggle('selected', key === `f:${path}`);
  }

  setShowAdded(value) {
    this.showAdded = value;
    this.render(this.files, null, { force: true, animate: false });
  }

  /** Make sure the folders above `path` are open. */
  reveal(path) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) this.expanded.add(parts.slice(0, i).join('/'));
  }

  #toggle(path) {
    if (this.expanded.has(path)) this.expanded.delete(path);
    else this.expanded.add(path);
    this.render(this.files, null, { force: true, animate: false });
  }

  /** @param {object[]} files rows from /api/tree  @param {number|null} sig fingerprint (skip if unchanged) */
  render(files, sig, { force = false, animate = true } = {}) {
    if (!force && sig !== null && sig === this.sig && this.rendered) return;
    this.sig = sig ?? this.sig;
    this.files = files;
    const visible = this.#flatten(files);
    const doAnimate = animate && this.rendered && visible.length < 600;
    this.#reconcile(visible, doAnimate);
    this.rendered = true;
    this.container.classList.toggle('empty', visible.length === 0);
  }

  // ---------------------------------------------------------------- building the visible list

  #flatten(files) {
    const root = { dirs: new Map(), files: [], counts: { changed: 0, deleted: 0, added: 0, total: 0 } };
    for (const f of files) {
      if (!this.showAdded && f.status === 'added') continue;
      const parts = f.path.split('/');
      let node = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const key = parts[i].toLowerCase();
        let dir = node.dirs.get(key);
        if (!dir) {
          dir = { name: parts[i], path: parts.slice(0, i + 1).join('/'), dirs: new Map(), files: [], counts: { changed: 0, deleted: 0, added: 0, total: 0 } };
          node.dirs.set(key, dir);
        }
        dir.counts.total++;
        if (f.status !== 'same') dir.counts[f.status]++;
        node = dir;
      }
      node.files.push({ name: parts.at(-1), file: f });
    }
    const autoOpen = files.length <= AUTO_EXPAND_LIMIT;
    const out = [];
    const walk = (node, depth) => {
      const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      for (const dir of dirs) {
        if (!this.known.has(dir.path)) {
          this.known.add(dir.path);
          if (autoOpen) this.expanded.add(dir.path);
        }
        const open = this.expanded.has(dir.path);
        out.push({ key: `d:${dir.path}`, kind: 'dir', path: dir.path, name: dir.name, depth, open, counts: dir.counts });
        if (open) walk(dir, depth + 1);
      }
      for (const { name, file } of node.files.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))) {
        out.push({ key: `f:${file.path}`, kind: 'file', path: file.path, name, depth, file });
      }
    };
    walk(root, 0);
    return out;
  }

  // ---------------------------------------------------------------- updating the page in place

  #reconcile(visible, animate) {
    const wanted = new Set(visible.map((r) => r.key));
    for (const [key, row] of this.rows) {
      if (wanted.has(key)) continue;
      this.rows.delete(key);
      if (animate) {
        row.classList.add('vanishing');
        row.addEventListener('animationend', () => row.remove(), { once: true });
        setTimeout(() => row.remove(), 700); // in case animations are off
      } else {
        row.remove();
      }
    }

    let cursor = this.container.firstChild;
    for (const item of visible) {
      let row = this.rows.get(item.key);
      const created = !row;
      if (created) {
        row = this.#makeRow(item);
        this.rows.set(item.key, row);
      }
      const changedNow = this.#update(row, item);
      if (animate) {
        if (created) this.#flash(row, 'flash-new');
        else if (changedNow) this.#flash(row, 'flash-changed');
      }
      while (cursor && cursor !== row && cursor.classList.contains('vanishing')) cursor = cursor.nextSibling;
      if (cursor === row) cursor = cursor.nextSibling;
      else this.container.insertBefore(row, cursor);
    }
  }

  #flash(row, cls) {
    row.classList.remove('flash-new', 'flash-changed');
    void row.offsetWidth; // restart the animation
    row.classList.add(cls);
  }

  #makeRow(item) {
    const row = el('div', 'row');
    row.dataset.key = item.key;
    row.dataset.kind = item.kind;
    row.dataset.path = item.path;
    row.setAttribute('role', 'treeitem');
    row.append(el('span', 'twisty'), el('span', 'ico'), el('span', 'name'), el('span', 'badge'), el('span', 'size'));
    return row;
  }

  /** Bring a row up to date. Returns true if a file's contents differ from what the row showed before. */
  #update(row, item) {
    const [twisty, ico, name, badge, size] = row.children;
    row.style.paddingLeft = `${10 + item.depth * 16}px`;
    if (name.textContent !== item.name) name.textContent = item.name;
    row.title = item.path;
    row.classList.toggle('selected', item.key === `f:${this.selected}`);

    if (item.kind === 'dir') {
      row.classList.add('dir');
      row.classList.toggle('open', item.open);
      twisty.className = 'twisty chevron';
      ico.className = 'ico folder';
      ico.textContent = '';
      const c = item.counts;
      const worst = c.deleted ? 'deleted' : c.changed ? 'changed' : c.added ? 'added' : null;
      badge.className = worst ? `badge dot ${worst}` : 'badge';
      badge.textContent = '';
      badge.title = worst ? [c.changed && `${c.changed} changed`, c.deleted && `${c.deleted} deleted`, c.added && `${c.added} new`].filter(Boolean).join(', ') : '';
      size.textContent = `${c.total}`;
      return false;
    }

    const f = item.file;
    const previousId = row._versionId;
    row._versionId = f.id;
    row.className = row.className.replace(/\bst-\w+/g, '').trim();
    row.classList.add('file', `st-${f.status}`);
    twisty.className = 'twisty';
    const ext = item.name.includes('.') ? item.name.split('.').pop().toLowerCase() : '';
    ico.className = `ico file ${typeOf(ext)}`;
    ico.textContent = ext.slice(0, 4);
    const info = BADGES[f.status];
    badge.className = info ? `badge ${f.status}` : 'badge';
    badge.textContent = info ? info[0] : '';
    badge.title = info ? info[1] : '';
    size.textContent = fmtBytes(f.size);
    return previousId !== undefined && previousId !== f.id;
  }
}

function typeOf(ext) {
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico'].includes(ext)) return 'img';
  if (['doc', 'docx', 'odt', 'rtf', 'pdf', 'pages'].includes(ext)) return 'doc';
  if (['xls', 'xlsx', 'csv', 'tsv', 'ods'].includes(ext)) return 'sheet';
  if (['js', 'ts', 'py', 'java', 'c', 'cpp', 'h', 'cs', 'go', 'rs', 'rb', 'php', 'html', 'css', 'json', 'xml', 'sh', 'bat', 'ps1', 'yml', 'yaml', 'sql'].includes(ext)) return 'code';
  if (['txt', 'md', 'log'].includes(ext)) return 'text';
  return 'other';
}
