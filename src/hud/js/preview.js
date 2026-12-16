// The right-hand side: a preview of the selected file as it was at the scrubber's moment, a toggle
// for "differences from now" (text and Word), an old-vs-now slider for images, and the file's history.
import { get } from './api.js';
import { el, fmtBytes, fmtFull, fmtAgo, bus } from './util.js';
import { describeEvents, fmtDelta, activeIndex, nextEvent } from './events.js';

const MAX_RENDERED_LINES = 4000;
const CONTEXT = 3; // unchanged lines kept around each change in a diff

export class Preview {
  constructor({ head, body, history }) {
    Object.assign(this, { head, body, historyEl: history });
    this.cache = new Map(); // version id -> preview (versions never change, so this is safe forever)
    this.token = 0;
    this.mode = 'then'; // 'then' | 'diff'
    this.imageMode = 'slider'; // 'slider' | 'side'
    this.shown = null;
    this.historyData = new Map(); // path -> versions
    this.emitted = null; // the versions list the timeline was last given markers for
    this.showEmpty('Select a file to see how it looked at this moment.');
  }

  /** The version id the page is showing now (for downloads), or null. */
  get versionId() {
    return this.shown?.id ?? null;
  }

  invalidate(path) {
    this.historyData.delete(path);
  }

  /** Which version of `path` is in force at moment `t` (null = now), from the history we already have. */
  activeIdAt(path, t) {
    const versions = this.historyData.get(path);
    if (!versions) return 'unknown';
    return versions[activeIndex(versions, t)]?.id ?? 'none';
  }

  showEmpty(message) {
    this.token++;
    this.shown = null;
    this.head.replaceChildren();
    this.body.replaceChildren(el('div', 'placeholder', message));
    this.historyEl.replaceChildren();
    this.historyEl.classList.add('hidden');
    if (this.emitted !== null) {
      this.emitted = null;
      bus.emit('file-events', null); // nothing selected: the timeline clears its markers
    }
  }

  /**
   * @param {string} path
   * @param {number|null} t scrubber time (null = now)
   * @param {object|null} entry the file's row from /api/tree, or null if it isn't in the tree
   */
  async show(path, t, entry) {
    const token = ++this.token;
    if (this.emitted !== null && this.emittedPath !== path) {
      this.emitted = null;
      bus.emit('file-events', null); // another file: drop the old file's markers until its history arrives
    }
    this.path = path;
    this.t = t;
    this.entry = entry;
    if (!entry) {
      this.shown = null;
      this.#header(path, null, 'This file is not there at this moment.');
      this.body.replaceChildren(el('div', 'placeholder', 'Nothing to show for this file at this moment.'));
      this.#history(path, token);
      return;
    }

    const isNewer = entry.status === 'added'; // did not exist yet at this moment
    const id = entry.id;
    let data;
    try {
      data = await this.#preview(id);
    } catch (err) {
      if (token === this.token) this.body.replaceChildren(el('div', 'placeholder error', err.message));
      return;
    }
    if (token !== this.token) return; // the scrubber moved on
    this.shown = data;
    this.#header(path, entry, isNewer ? 'Did not exist yet at this moment. Showing its first saved version.' : null);
    this.#history(path, token); // in parallel with drawing the body: it fills in the "next event" line
    await this.#renderBody(data, entry, token);
  }

  async #preview(id) {
    if (!this.cache.has(id)) this.cache.set(id, await get(`/api/version/${id}/preview`));
    return this.cache.get(id);
  }

  #header(path, entry, note) {
    const name = path.split('/').pop();
    const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
    const title = el('div', 'file-title');
    title.append(el('span', 'file-dir', folder), el('span', 'file-name', name));
    const meta = el('div', 'file-meta');
    if (entry) {
      meta.append(
        el('span', '', `Version from ${fmtFull(entry.time_ms)}`),
        el('span', 'dim', `(${fmtAgo(entry.time_ms)})`),
        el('span', 'dim', fmtBytes(entry.size)),
      );
      const status = { changed: 'Changed since', deleted: 'Deleted since', added: 'Added after', same: 'Same as now' }[entry.status];
      meta.append(el('span', `badge big ${entry.status}`, status));
    }
    // "Next event: …" is filled in as soon as the file's history has arrived
    this.nextLine = el('div', 'file-next dim', 'Looking up this file\u2019s history…');
    const kids = [title, meta, this.nextLine];
    if (note) kids.push(el('div', 'file-note', note));
    this.head.replaceChildren(...kids);
  }

  /** The line under the file name: what happens to this file next, counted from the scrubber's moment. */
  #fillNextLine(versions, events) {
    const line = this.nextLine;
    if (!line || !line.isConnected) return;
    const next = nextEvent(versions, events, this.t);
    line.className = 'file-next';
    if (!next) {
      const gone = versions.at(-1)?.kind === 'delete';
      line.replaceChildren(el('span', 'ev same', 'No later changes'), el('span', 'dim', gone ? ': the file stays deleted' : ': this is the current version'));
      return;
    }
    const go = el('button', 'next-go');
    go.type = 'button';
    go.title = 'Jump the timeline to that moment';
    go.append(
      el('span', `ev ${next.css}`, next.v.kind === 'modify' ? 'CHANGED again' : next.name),
      el('span', '', ` on ${fmtFull(next.v.time_ms)}`),
      el('span', 'dim', ` (${fmtAgo(next.v.time_ms)})`),
    );
    go.addEventListener('click', () => bus.emit('jump', next.v.time_ms));
    line.replaceChildren(el('span', 'dim', 'Next event: '), go);
  }

  // ---------------------------------------------------------------- body

  async #renderBody(data, entry, token) {
    const comparable = entry.status === 'changed' && entry.nowId;
    const toolbar = el('div', 'toolbar');

    if (data.type === 'text' || data.type === 'docx') {
      if (comparable) {
        toolbar.append(
          this.#toggle('then', 'At this moment', this.mode === 'then'),
          this.#toggle('diff', 'Differences from now', this.mode === 'diff'),
        );
      } else if (entry.status === 'same') toolbar.append(el('span', 'hint', 'Identical to the current version.'));
      else if (entry.status === 'deleted') toolbar.append(el('span', 'hint', 'This file no longer exists. Restore it to bring it back.'));
      const view = el('div', 'viewer');
      this.body.replaceChildren(toolbar, view);
      if (comparable && this.mode === 'diff') await this.#renderDiff(view, entry, token);
      else this.#renderText(view, data);
      return;
    }

    if (data.type === 'image') {
      const now = comparable ? await this.#preview(entry.nowId).catch(() => null) : null;
      if (token !== this.token) return;
      if (now) {
        toolbar.append(this.#imageToggle('slider', 'Slider'), this.#imageToggle('side', 'Side by side'));
      }
      const view = el('div', 'viewer image-view');
      this.body.replaceChildren(toolbar, view);
      if (now) this.#renderImageCompare(view, data.id, now.id);
      else view.append(this.#image(data.id, 'This moment'));
      return;
    }

    const card = el('div', 'info-card');
    card.append(
      el('div', 'info-title', data.type === 'deleted' ? 'This version is a deletion' : 'No preview for this kind of file'),
      el('div', 'dim', `${fmtBytes(data.size)} · saved ${fmtFull(data.time_ms)}`),
      el('div', 'dim', 'You can still restore it or download this version with the buttons below.'),
    );
    this.body.replaceChildren(card);
  }

  #toggle(mode, label, active) {
    const b = el('button', `seg${active ? ' active' : ''}`, label);
    b.type = 'button';
    b.addEventListener('click', () => {
      if (this.mode === mode) return;
      this.mode = mode;
      this.show(this.path, this.t, this.entry);
    });
    return b;
  }

  #imageToggle(mode, label) {
    const b = el('button', `seg${this.imageMode === mode ? ' active' : ''}`, label);
    b.type = 'button';
    b.addEventListener('click', () => {
      this.imageMode = mode;
      this.show(this.path, this.t, this.entry);
    });
    return b;
  }

  #renderText(view, data) {
    const lines = data.text.split(/\r\n|\n|\r/);
    if (lines.at(-1) === '') lines.pop();
    const frag = document.createDocumentFragment();
    lines.slice(0, MAX_RENDERED_LINES).forEach((text, i) => frag.append(this.#line('ctx', i + 1, text)));
    if (lines.length > MAX_RENDERED_LINES) frag.append(el('div', 'more', `… ${lines.length - MAX_RENDERED_LINES} more lines (download this version to see them all)`));
    if (data.truncated) frag.append(el('div', 'more', 'This file is large: only the first part is shown.'));
    if (lines.length === 0) frag.append(el('div', 'more', '(empty file)'));
    view.append(frag);
  }

  #line(kind, number, text) {
    const row = el('div', `ln ${kind}`);
    row.append(el('span', 'gutter', number === null ? '' : String(number)), el('span', 'mark', kind === 'add' ? '+' : kind === 'del' ? '−' : ''), el('span', 'code', text === '' ? ' ' : text));
    return row;
  }

  async #renderDiff(view, entry, token) {
    let diff;
    try {
      diff = await get(`/api/diff?from=${entry.id}&to=${entry.nowId}`);
    } catch (err) {
      view.append(el('div', 'placeholder error', err.message));
      return;
    }
    if (token !== this.token) return;
    const summary = el('div', 'diff-summary');
    summary.append(el('span', 'plus', `+${diff.added}`), el('span', 'minus', `−${diff.removed}`), el('span', 'dim', 'compared with the current version'));
    if (diff.approximate) summary.append(el('span', 'dim', '(very different: shown as removed and added)'));
    view.append(summary);
    if (diff.same) {
      view.append(el('div', 'more', 'No differences in the text.'));
      return;
    }

    // number the lines on each side, then hide long runs of unchanged lines
    let oldNo = 0;
    let newNo = 0;
    const rows = diff.ops.map((op) => {
      if (op.t !== 'add') oldNo++;
      if (op.t !== 'del') newNo++;
      return { ...op, no: op.t === 'add' ? newNo : oldNo };
    });
    const keep = new Array(rows.length).fill(false);
    rows.forEach((r, i) => {
      if (r.t === 'ctx') return;
      for (let j = Math.max(0, i - CONTEXT); j <= Math.min(rows.length - 1, i + CONTEXT); j++) keep[j] = true;
    });
    const frag = document.createDocumentFragment();
    let shown = 0;
    for (let i = 0; i < rows.length; i++) {
      if (keep[i]) {
        if (shown++ < MAX_RENDERED_LINES) frag.append(this.#line(rows[i].t, rows[i].no, rows[i].text));
        continue;
      }
      let j = i;
      while (j < rows.length && !keep[j]) j++;
      const hidden = rows.slice(i, j);
      const fold = el('button', 'fold', `⋯ ${hidden.length} unchanged line${hidden.length === 1 ? '' : 's'}`);
      fold.type = 'button';
      fold.addEventListener('click', () => {
        const inner = document.createDocumentFragment();
        hidden.forEach((r) => inner.append(this.#line('ctx', r.no, r.text)));
        fold.replaceWith(inner);
      });
      frag.append(fold);
      i = j - 1;
    }
    view.append(frag);
  }

  // ---------------------------------------------------------------- images

  #image(id, caption) {
    const fig = el('figure', 'image-card');
    const img = el('img');
    img.src = `/api/version/${id}/raw`;
    img.alt = caption;
    img.draggable = false;
    fig.append(img, el('figcaption', '', caption));
    return fig;
  }

  #renderImageCompare(view, thenId, nowId) {
    if (this.imageMode === 'side') {
      const row = el('div', 'side-by-side');
      row.append(this.#image(thenId, 'This moment'), this.#image(nowId, 'Now'));
      view.append(row);
      return;
    }
    const stage = el('div', 'compare');
    const base = el('img', 'then');
    base.src = `/api/version/${thenId}/raw`;
    const over = el('img', 'now');
    over.src = `/api/version/${nowId}/raw`;
    base.draggable = over.draggable = false;
    const handle = el('div', 'handle');
    handle.append(el('span', 'knob', '↔'));
    stage.append(base, over, handle, el('span', 'tag tag-then', 'THIS MOMENT'), el('span', 'tag tag-now', 'NOW'));
    const set = (pct) => {
      const p = Math.min(100, Math.max(0, pct));
      over.style.clipPath = `inset(0 0 0 ${p}%)`;
      handle.style.left = `${p}%`;
    };
    set(50);
    stage.addEventListener('pointerdown', (e) => {
      stage.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const r = stage.getBoundingClientRect();
        set(((ev.clientX - r.left) / r.width) * 100);
      };
      move(e);
      stage.addEventListener('pointermove', move);
      const stop = () => {
        stage.removeEventListener('pointermove', move);
        stage.removeEventListener('pointerup', stop);
        stage.removeEventListener('pointercancel', stop); // a cancelled touch must not leave the slider stuck to the pointer
      };
      stage.addEventListener('pointerup', stop);
      stage.addEventListener('pointercancel', stop);
    });
    view.append(stage);
  }

  // ---------------------------------------------------------------- history list

  async #history(path, token) {
    let versions = this.historyData.get(path);
    if (!versions) {
      try {
        versions = (await get(`/api/history?path=${encodeURIComponent(path)}`)).versions;
      } catch {
        return;
      }
      this.historyData.set(path, versions);
    }
    if (token !== this.token) return;
    const events = describeEvents(versions);
    const here = activeIndex(versions, this.t); // the event in force at the scrubber's moment
    this.#fillNextLine(versions, events);

    this.historyEl.classList.remove('hidden');
    const title = el('div', 'history-title', `File history · ${versions.length} event${versions.length === 1 ? '' : 's'}`);
    const list = el('div', 'history-list');
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      const row = el('button', `hv ${ev.css}${i === here ? ' active' : ''}`);
      row.type = 'button';
      const top = el('span', 'hv-top');
      top.append(el('span', `hv-kind ${ev.css}`, ev.name));
      if (ev.delta !== null) top.append(el('span', 'hv-delta', fmtDelta(ev.delta)));
      if (i === here) top.append(el('span', 'hv-here', 'YOU ARE HERE'));
      const when = el('span', 'hv-when');
      when.append(el('span', 'hv-time', fmtFull(ev.v.time_ms)), el('span', 'hv-ago', fmtAgo(ev.v.time_ms)));
      row.append(top, when);
      row.title = `${ev.hint} Click to jump the timeline to this exact moment.`;
      if (i === here) row.setAttribute('aria-current', 'true');
      row.addEventListener('click', () => bus.emit('jump', ev.v.time_ms));
      list.append(row);
    }
    this.historyEl.replaceChildren(title, list);
    // keep the marked row in view inside the list (scrolling only the list, never the whole page)
    const mark = list.querySelector('.active');
    if (mark) list.scrollTop = Math.max(0, mark.offsetTop - (list.clientHeight - mark.offsetHeight) / 2);

    if (this.emitted !== versions) {
      this.emitted = versions;
      this.emittedPath = path;
      bus.emit('file-events', { path, versions }); // the timeline draws this file's events
    }
  }
}
