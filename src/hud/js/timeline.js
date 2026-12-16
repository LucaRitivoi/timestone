// The timeline: a block-graph activity strip (when files changed), a ruler with day/hour labels,
// flags for labelled moments, markers for the selected file's events, and the scrubber.
// Scroll to zoom, drag the background to pan, click to jump, drag the scrubber to move through time.
import { lowerBound, upperBound, fmtFull, fmtClock, fmtDayName, fmtShortDate, fmtMonthYear, prefersReducedMotion, bus } from './util.js';
import { describeEvents, eventTip } from './events.js';
import { crtIsOn } from './crt.js';

const STEPS = [1e3, 2e3, 5e3, 10e3, 15e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 10800e3, 21600e3, 43200e3, 86400e3, 2 * 86400e3, 7 * 86400e3, 14 * 86400e3, 30 * 86400e3];
const DAY = 86400e3;
const BAR_PX = 4;
const TOP = 62; // room above the strip: the scrubber handle, then two rows of flags
const RULER = 44; // ruler height at the bottom (hour ticks, then day names)
const CELL = 4; // one block of a bar (3 px of light and 1 px gap)
const GREEN = '61, 255, 114';
const CYAN = '124, 246, 255';
const PIXEL = '"VT323", "Lucida Console", Consolas, monospace';
// colours of a file's events: changed = amber, deleted = red (and a cross), created = bright green, restored = cyan
const EVENT_COLORS = { changed: '255, 182, 46', deleted: '255, 91, 75', created: '166, 255, 90', restored: '124, 246, 255' };
const EVENT_HIT_PX = 7; // how close the pointer must be to a marker to count as pointing at it

export class Timeline {
  /**
   * @param {{track: HTMLElement, canvas: HTMLCanvasElement, scrubber: HTMLElement, tip: HTMLElement,
   *          onScrub: (t: number) => void, onFlag: (label: object) => void}} parts
   */
  constructor({ track, canvas, scrubber, tip, onScrub, onFlag }) {
    Object.assign(this, { track, canvas, scrubber, tip, onScrub, onFlag });
    this.ctx = canvas.getContext('2d');
    this.times = [];
    this.labels = [];
    this.oldest = Date.now() - 3600e3;
    this.now = Date.now();
    this.sel = this.now; // the selected moment (ms)
    this.live = true;
    this.view = { from: this.now - 3600e3, to: this.now + 120e3 };
    this.hoverX = null;
    this.flagBoxes = [];
    this.fileEvents = null; // {path, events, times} for the selected file, or null
    this.hoverEvent = null;
    this.drag = null;
    this.anim = null;
    this.pulseUntil = 0;
    this.dirty = true;
    this.w = 0;
    this.h = 0;

    new ResizeObserver(() => this.#resize()).observe(track);
    bus.on('crt', () => (this.dirty = true)); // glow switches on and off with the CRT effects
    document.fonts?.load('18px "VT323"').then(() => (this.dirty = true)); // the canvas needs the pixel font to be ready
    this.#bindPointer();
    this.#resize();
    const frame = () => {
      if (this.dirty || performance.now() < this.pulseUntil) this.#draw();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  // ---------------------------------------------------------------- data in

  setData({ times, labels }) {
    this.times = times;
    this.labels = labels;
    if (times.length > 0) this.oldest = times[0];
    this.dirty = true;
  }

  addTimes(newTimes) {
    for (const t of newTimes) {
      if (t >= (this.times.at(-1) ?? 0)) this.times.push(t);
      else this.times.splice(upperBound(this.times, t), 0, t);
    }
    this.pulseUntil = performance.now() + 900;
    this.dirty = true;
  }

  setLabels(labels) {
    this.labels = labels;
    this.dirty = true;
  }

  /** The selected file's history, drawn as coloured markers in the strip. `null` clears them. */
  setFileEvents(data) {
    this.hoverEvent = null;
    if (!data) this.fileEvents = null;
    else {
      const events = describeEvents(data.versions);
      this.fileEvents = { path: data.path, events, times: events.map((e) => e.v.time_ms) };
    }
    this.dirty = true;
  }

  /** The event marker closest to horizontal position `x` (within a few pixels), or null. */
  #eventNear(x) {
    const fe = this.fileEvents;
    if (!fe) return null;
    const ms = ((this.view.to - this.view.from) / this.w) * EVENT_HIT_PX;
    const t = this.tOf(x);
    let best = null;
    for (let i = Math.max(0, lowerBound(fe.times, t - ms) - 1); i < fe.times.length && fe.times[i] <= t + ms; i++) {
      if (!best || Math.abs(fe.times[i] - t) < Math.abs(best.v.time_ms - t)) best = fe.events[i];
    }
    return best;
  }

  /** The present moment (moves forward). While live, keep the end of the view in sight. */
  setNow(now) {
    this.now = now;
    if (this.live) {
      this.sel = now;
      const margin = (this.view.to - this.view.from) * 0.02;
      if (now > this.view.to - margin) this.#shiftView(now - (this.view.to - margin));
    }
    this.dirty = true;
  }

  /** Move the scrubber (does not call onScrub). `t` null means "the present". */
  setSelected(t) {
    this.live = t === null;
    this.sel = this.live ? this.now : t;
    this.dirty = true;
  }

  /** Show the whole history (up to a week) ending at the present. */
  fit() {
    const span = Math.max(this.now - this.oldest, 60e3);
    const shown = Math.min(span * 1.04, 7 * DAY);
    this.view = { from: this.now - shown * 0.98, to: this.now + shown * 0.04 };
    this.#clampView();
    this.dirty = true;
  }

  /** Scroll the view so the selected moment is visible. */
  reveal() {
    const { from, to } = this.view;
    const span = to - from;
    if (this.sel < from + span * 0.03) this.#shiftView(this.sel - span * 0.2 - from);
    else if (this.sel > to - span * 0.03) this.#shiftView(this.sel + span * 0.2 - to);
  }

  /** Glide the scrubber to `t`, telling the page along the way so the folder follows. */
  animateTo(t) {
    const from = this.sel;
    const start = performance.now();
    const duration = prefersReducedMotion() ? 0 : Math.min(450, 160 + Math.abs(Math.log10(1 + Math.abs(t - from) / 1000)) * 60);
    this.anim = { id: (this.anim?.id ?? 0) + 1 };
    const id = this.anim.id;
    const step = (now) => {
      if (this.anim?.id !== id) return;
      const k = duration === 0 ? 1 : Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - k, 3);
      const here = Math.round(from + (t - from) * eased);
      this.sel = here;
      this.live = false;
      this.dirty = true;
      this.onScrub(k === 1 ? t : here);
      if (k < 1) requestAnimationFrame(step);
      else this.anim = null;
    };
    requestAnimationFrame(step);
  }

  stopAnimation() {
    this.anim = null;
  }

  // ---------------------------------------------------------------- geometry

  xOf(t) {
    return ((t - this.view.from) / (this.view.to - this.view.from)) * this.w;
  }

  tOf(x) {
    return this.view.from + (x / this.w) * (this.view.to - this.view.from);
  }

  #limits() {
    const span = Math.max(this.now - this.oldest, 60e3);
    return { min: this.oldest - span * 0.06, max: this.now + span * 0.06 + 30e3 };
  }

  #clampView() {
    const { min, max } = this.#limits();
    let { from, to } = this.view;
    const minSpan = 4e3;
    const maxSpan = Math.max((max - min) * 1.1, 120e3);
    let span = Math.min(Math.max(to - from, minSpan), maxSpan);
    const mid = (from + to) / 2;
    from = mid - span / 2;
    to = mid + span / 2;
    if (from < min) {
      to += min - from;
      from = min;
    }
    if (to > max && to - from <= max - min) {
      from -= to - max;
      to = max;
    }
    this.view = { from, to };
  }

  #shiftView(dt) {
    this.view = { from: this.view.from + dt, to: this.view.to + dt };
    this.#clampView();
    this.dirty = true;
  }

  zoom(factor, anchorX = this.w / 2) {
    const anchor = this.tOf(anchorX);
    const { from, to } = this.view;
    this.view = { from: anchor - (anchor - from) * factor, to: anchor + (to - anchor) * factor };
    this.#clampView();
    this.dirty = true;
  }

  // ---------------------------------------------------------------- input

  #bindPointer() {
    const { track } = this;
    const local = (e) => {
      const r = this.canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    track.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const { x, y } = local(e);
      const onGrip = e.target.closest('#scrubber') !== null; // the handle always wins over a flag beneath it
      const flag = onGrip ? null : this.flagBoxes.find((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
      if (flag) {
        this.onFlag(flag.label);
        return;
      }
      const onScrubber = onGrip || Math.abs(x - this.xOf(this.sel)) < 14;
      this.drag = { mode: onScrubber ? 'scrub' : 'pan', startX: x, from: this.view.from, to: this.view.to, moved: false };
      this.anim = null;
      track.setPointerCapture(e.pointerId);
      track.classList.add(onScrubber ? 'scrubbing' : 'panning');
      if (onScrubber) this.#scrubTo(x);
    });

    track.addEventListener('pointermove', (e) => {
      const { x } = local(e);
      this.hoverX = x;
      this.#updateTip(x);
      this.dirty = true;
      const drag = this.drag;
      if (!drag) return;
      if (Math.abs(x - drag.startX) > 3) drag.moved = true;
      if (drag.mode === 'scrub') this.#scrubTo(x);
      else if (drag.moved) {
        const dt = -((x - drag.startX) / this.w) * (drag.to - drag.from);
        this.view = { from: drag.from + dt, to: drag.to + dt };
        this.#clampView();
      }
    });

    const finish = (e) => {
      const drag = this.drag;
      if (!drag) return;
      this.drag = null;
      track.classList.remove('scrubbing', 'panning');
      if (drag.mode === 'pan' && !drag.moved) {
        const x = local(e).x;
        const marker = this.#eventNear(x); // clicking right on a marker goes to that exact event
        this.animateTo(marker ? marker.v.time_ms : this.#clampTime(this.tOf(x)));
      }
    };
    track.addEventListener('pointerup', finish);
    track.addEventListener('pointercancel', finish);
    track.addEventListener('pointerleave', () => {
      this.hoverX = null;
      this.hoverEvent = null;
      this.tip.classList.remove('show');
      this.dirty = true;
    });

    track.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const { x } = local(e);
        if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
          this.#shiftView(((e.deltaX || e.deltaY) / this.w) * (this.view.to - this.view.from));
        } else {
          this.zoom(Math.exp(e.deltaY * 0.0017), x);
        }
        this.#updateTip(x);
      },
      { passive: false },
    );
  }

  #clampTime(t) {
    return Math.min(Math.max(t, this.oldest), this.now);
  }

  #scrubTo(x) {
    const t = this.#clampTime(this.tOf(Math.min(Math.max(x, 0), this.w)));
    this.sel = t;
    this.live = false;
    this.dirty = true;
    this.onScrub(Math.round(t));
  }

  #updateTip(x) {
    const t = this.tOf(x);
    const bucket = ((this.view.to - this.view.from) / this.w) * BAR_PX;
    const n = upperBound(this.times, t + bucket / 2) - lowerBound(this.times, t - bucket / 2);
    const marker = this.#eventNear(x);
    this.hoverEvent = marker;
    this.tip.textContent = marker ? eventTip(marker, this.fileEvents.path) : `${fmtFull(t)}${n ? `  ·  ${n} version${n === 1 ? '' : 's'}` : ''}`;
    if (marker) this.tip.dataset.kind = marker.css;
    else delete this.tip.dataset.kind;
    this.tip.classList.add('show');
    const width = this.tip.offsetWidth;
    this.tip.style.transform = `translateX(${Math.max(4, Math.min(x - width / 2, this.w - width - 4))}px)`;
  }

  // ---------------------------------------------------------------- drawing

  #resize() {
    const r = this.track.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.w = Math.max(100, Math.floor(r.width));
    this.h = Math.max(100, Math.floor(r.height));
    this.canvas.width = Math.floor(this.w * dpr);
    this.canvas.height = Math.floor(this.h * dpr);
    this.canvas.style.width = `${this.w}px`;
    this.canvas.style.height = `${this.h}px`;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.dirty = true;
  }

  #draw() {
    this.dirty = false;
    const { ctx, w, h } = this;
    const actTop = TOP;
    const actBottom = h - RULER;
    this.glow = crtIsOn();
    ctx.clearRect(0, 0, w, h);
    this.#drawDays(actTop, actBottom);
    this.#drawGrid(actTop, actBottom);
    this.#drawActivity(actTop, actBottom);
    this.#drawFileEvents(actTop, actBottom);
    this.#drawNow(actTop, actBottom);
    this.#drawFlags(actTop, actBottom);
    this.#drawHover(actTop, actBottom);
    this.#placeScrubber();
  }

  #midnights() {
    const out = [];
    const d = new Date(this.view.from);
    d.setHours(0, 0, 0, 0);
    for (let guard = 0; d.getTime() < this.view.to && guard < 400; guard++) {
      out.push(d.getTime());
      d.setDate(d.getDate() + 1);
    }
    return out;
  }

  #drawDays(top, bottom) {
    const { ctx } = this;
    const days = this.#midnights();
    days.forEach((start, i) => {
      const next = new Date(start);
      next.setDate(next.getDate() + 1);
      const x0 = Math.max(0, this.xOf(start));
      const x1 = Math.min(this.w, this.xOf(next.getTime()));
      if (x1 <= x0) return;
      if (new Date(start).getDate() % 2 === 0) {
        ctx.fillStyle = `rgba(${GREEN}, 0.035)`;
        ctx.fillRect(x0, top - 8, x1 - x0, bottom - top + 8);
      }
      const dayPx = this.xOf(next.getTime()) - this.xOf(start);
      if (start >= this.view.from && dayPx > 30) {
        ctx.fillStyle = `rgba(${GREEN}, 0.3)`;
        ctx.fillRect(Math.round(this.xOf(start)), top - 8, 1, bottom - top + RULER + 8);
      }
      let label = null;
      if (dayPx >= 120) label = fmtDayName(start).toUpperCase();
      else if (dayPx >= 52) label = fmtShortDate(start).toUpperCase();
      else if (new Date(start).getDate() === 1) label = fmtMonthYear(start).toUpperCase();
      if (label) {
        ctx.font = `17px ${PIXEL}`;
        ctx.fillStyle = `rgba(${GREEN}, 0.85)`;
        ctx.textBaseline = 'alphabetic';
        const x = Math.max(this.xOf(start), 0) + 7;
        ctx.fillText(label, x, this.h - 7);
      }
    });
  }

  #drawGrid(top, bottom) {
    const { ctx, w } = this;
    const pxPerMs = w / (this.view.to - this.view.from);
    const step = STEPS.find((s) => s * pxPerMs >= 86) ?? STEPS.at(-1);
    const offset = new Date(this.view.from).getTimezoneOffset() * 60000;
    ctx.font = `17px ${PIXEL}`;
    ctx.textBaseline = 'alphabetic';
    ctx.lineWidth = 1;

    // horizontal guide lines in the activity strip
    ctx.fillStyle = `rgba(${GREEN}, 0.1)`;
    for (let i = 0; i <= 3; i++) ctx.fillRect(0, Math.round(top + ((bottom - top) * i) / 3), w, 1);

    if (step < DAY) {
      const first = Math.ceil((this.view.from - offset) / step) * step + offset;
      const minor = step / (step >= 3600e3 ? 4 : step >= 60e3 ? 5 : 4);
      for (let t = first - step; t < this.view.to + step; t += minor) {
        const x = Math.round(this.xOf(t)) + 0.5;
        const major = Math.abs(((t - offset) % step + step) % step) < 1;
        if (x < -1 || x > w + 1) continue;
        ctx.fillStyle = `rgba(${GREEN}, ${major ? 0.7 : 0.28})`;
        ctx.fillRect(x, bottom + 1, 1, major ? 9 : 5);
        if (major) {
          ctx.fillStyle = 'rgba(190, 255, 205, 0.85)';
          ctx.fillText(fmtClock(t, step < 60e3), x + 4, bottom + 19);
        }
      }
    }
  }

  /** The activity graph: a block-built bar for every few pixels, taller when more files changed then. */
  #drawActivity(top, bottom) {
    const { ctx, w } = this;
    const { from, to } = this.view;
    const n = Math.ceil(w / BAR_PX);
    const bucketMs = (to - from) / n;
    const counts = new Uint32Array(n);
    let max = 0;
    for (let i = lowerBound(this.times, from); i < this.times.length; i++) {
      const t = this.times[i];
      if (t >= to) break;
      const b = Math.min(n - 1, Math.floor((t - from) / bucketMs));
      if (++counts[b] > max) max = counts[b];
    }
    const height = bottom - top;
    const selBucket = Math.floor((this.sel - from) / bucketMs);
    // the line the bars stand on
    ctx.fillStyle = `rgba(${GREEN}, 0.55)`;
    ctx.fillRect(0, bottom, w, 1);

    // build two paths of square blocks (before the scrubber: bright, after it: dim) and paint each once
    const past = new Path2D();
    const future = new Path2D();
    for (let b = 0; b < n; b++) {
      if (counts[b] === 0) continue;
      const blocks = Math.max(1, Math.round((Math.sqrt(counts[b] / max) * (height - 6)) / CELL));
      const path = b <= selBucket ? past : future;
      for (let r = 0; r < blocks; r++) path.rect(b * BAR_PX, bottom - (r + 1) * CELL, BAR_PX - 1, CELL - 1);
    }
    ctx.fillStyle = `rgba(${GREEN}, 0.3)`;
    ctx.fill(future);
    ctx.fillStyle = `rgba(${GREEN}, 1)`;
    if (this.glow) {
      ctx.shadowColor = `rgba(${GREEN}, 0.8)`;
      ctx.shadowBlur = 9;
    }
    ctx.fill(past);
    ctx.shadowBlur = 0;

    // a ripple at the right edge when a new version has just arrived
    const left = this.pulseUntil - performance.now();
    if (left > 0) {
      const k = 1 - left / 900;
      const x = this.xOf(this.times.at(-1) ?? this.now);
      ctx.strokeStyle = `rgba(${GREEN}, ${0.8 * (1 - k)})`;
      ctx.lineWidth = 2;
      ctx.strokeRect(x - 6 - k * 30, bottom - 12 - k * 30, 12 + k * 60, 12 + k * 30);
    }
  }

  /** Markers for the selected file: a line through the strip and a shaped head (square, cross, plus, ring). */
  #drawFileEvents(top, bottom) {
    const fe = this.fileEvents;
    if (!fe) return;
    const { ctx } = this;
    const headY = bottom - 12; // at the foot of the strip: the hover read-out sits near the top, so it never covers a marker
    for (const ev of fe.events) {
      const x = this.xOf(ev.v.time_ms);
      if (x < -8 || x > this.w + 8) continue;
      const px = Math.round(x);
      const color = EVENT_COLORS[ev.css] ?? EVENT_COLORS.changed;
      const hot = ev === this.hoverEvent;
      ctx.fillStyle = `rgba(${color}, ${hot ? 1 : 0.75})`;
      ctx.fillRect(px - 1, top - 2, 2, bottom - top + 2);
      // dark plate so the head stays readable on top of the bars
      ctx.fillStyle = 'rgba(0, 6, 2, 0.92)';
      ctx.fillRect(px - 8, headY - 8, 17, 17);
      ctx.strokeStyle = ctx.fillStyle = `rgba(${color}, 1)`;
      if (this.glow) {
        ctx.shadowColor = `rgba(${color}, 0.9)`;
        ctx.shadowBlur = hot ? 14 : 7;
      }
      if (ev.css === 'deleted') {
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(px - 5, headY - 5);
        ctx.lineTo(px + 5, headY + 5);
        ctx.moveTo(px + 5, headY - 5);
        ctx.lineTo(px - 5, headY + 5);
        ctx.stroke();
      } else if (ev.css === 'created') {
        ctx.fillRect(px - 6, headY - 1, 13, 3);
        ctx.fillRect(px - 1, headY - 6, 3, 13);
      } else if (ev.css === 'restored') {
        ctx.lineWidth = 2;
        ctx.strokeRect(px - 5, headY - 5, 10, 10);
        ctx.fillRect(px - 1, headY - 1, 3, 3);
      } else {
        ctx.fillRect(px - 5, headY - 5, 10, 10);
      }
      ctx.shadowBlur = 0;
      if (hot) {
        ctx.lineWidth = 1;
        ctx.strokeStyle = `rgba(${color}, 1)`;
        ctx.strokeRect(px - 8.5, headY - 8.5, 17, 17);
      }
    }
  }

  #drawNow(top, bottom) {
    const x = this.xOf(this.now);
    if (x < 0 || x > this.w) return;
    const { ctx } = this;
    ctx.fillStyle = `rgba(${CYAN}, 0.7)`;
    ctx.fillRect(Math.round(x), top - 8, 1, bottom - top + 8);
    ctx.font = `17px ${PIXEL}`;
    ctx.fillStyle = `rgba(${CYAN}, 1)`;
    const text = 'NOW';
    const tw = ctx.measureText(text).width;
    ctx.fillText(text, Math.min(x - tw - 5, this.w - tw - 6), top + 6); // at the top of the strip: the foot is where markers sit
  }

  #drawFlags(top, bottom) {
    const { ctx } = this;
    this.flagBoxes = [];
    ctx.font = `17px ${PIXEL}`;
    ctx.textBaseline = 'middle';
    let lastEnd = -1e9;
    for (const label of this.labels) {
      const x = this.xOf(label.time_ms);
      if (x < -4 || x > this.w + 4) continue;
      const text = (label.text.length > 26 ? label.text.slice(0, 25) + '…' : label.text).toUpperCase();
      const tw = ctx.measureText(text).width;
      const boxW = tw + 18;
      const y = x < lastEnd + 4 ? 44 : 27; // stagger overlapping flags (below the scrubber handle)
      if (y === 27) lastEnd = x + boxW;
      ctx.strokeStyle = `rgba(${CYAN}, 0.6)`;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, y + 15);
      ctx.lineTo(Math.round(x) + 0.5, bottom);
      ctx.stroke();
      ctx.setLineDash([]);
      const boxX = Math.max(2, Math.min(Math.round(x), this.w - boxW - 2));
      ctx.fillStyle = 'rgba(2, 18, 22, 0.97)';
      ctx.fillRect(boxX, y, boxW, 15);
      if (this.glow) {
        ctx.shadowColor = `rgba(${CYAN}, 0.7)`;
        ctx.shadowBlur = 8;
      }
      ctx.strokeStyle = `rgba(${CYAN}, 0.9)`;
      ctx.lineWidth = 1;
      ctx.strokeRect(boxX + 0.5, y + 0.5, boxW - 1, 14);
      ctx.shadowBlur = 0;
      ctx.fillStyle = `rgba(${CYAN}, 1)`;
      ctx.fillText(text, boxX + 9, y + 8);
      this.flagBoxes.push({ x: boxX, y, w: boxW, h: 15, label });
    }
    ctx.textBaseline = 'alphabetic';
  }

  #drawHover(top, bottom) {
    if (this.hoverX === null || this.drag?.mode === 'scrub') return;
    const { ctx } = this;
    ctx.fillStyle = 'rgba(220, 255, 230, 0.32)';
    ctx.fillRect(Math.round(this.hoverX), top - 8, 1, bottom - top + 8);
  }

  #placeScrubber() {
    const x = this.xOf(this.sel);
    const clamped = Math.min(Math.max(x, 0), this.w);
    this.scrubber.style.transform = `translateX(${clamped}px)`;
    this.scrubber.classList.toggle('edge-left', x < 0);
    this.scrubber.classList.toggle('edge-right', x > this.w);
    this.scrubber.classList.toggle('live', this.live);
  }
}
