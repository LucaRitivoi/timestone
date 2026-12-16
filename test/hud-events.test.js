// Tests for the HUD's plain-words event logic (src/hud/js/events.js): what a file's versions are called,
// which one is "in force" at the scrubber's moment, and what the next event is. Pure functions, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { describeEvents, activeIndex, nextEvent, fmtDelta, eventTip } from '../src/hud/js/events.js';

const v = (id, time_ms, kind, size = 10) => ({ id, time_ms, kind, size });

test('each kind of version gets a plain name and a colour', () => {
  const versions = [v(1, 1000, 'baseline', 10), v(2, 2000, 'modify', 31), v(3, 3000, 'delete', 0), v(4, 4000, 'add', 5), v(5, 5000, 'restore', 5)];
  const events = describeEvents(versions);
  assert.deepEqual(events.map((e) => e.name), ['FIRST SEEN', 'CHANGED', 'DELETED', 'CREATED', 'RESTORED']);
  assert.deepEqual(events.map((e) => e.css), ['created', 'changed', 'deleted', 'created', 'restored']);
});

test('a change shows how much the file grew or shrank, but a re-created file does not', () => {
  const events = describeEvents([v(1, 1000, 'baseline', 10), v(2, 2000, 'modify', 31), v(3, 3000, 'modify', 28), v(4, 4000, 'delete', 0), v(5, 5000, 'add', 7)]);
  assert.deepEqual(events.map((e) => e.delta), [null, 21, -3, null, null]);
  assert.equal(fmtDelta(21), '+21 B');
  assert.equal(fmtDelta(-3), '-3 B');
  assert.equal(fmtDelta(0), 'same size');
  assert.equal(fmtDelta(-2048), '-2.0 KB');
});

test('the safety copy saved right before a restore is named as such, the restore itself is RESTORED', () => {
  const events = describeEvents([v(1, 1000, 'baseline'), v(2, 60_000, 'modify', 20), v(3, 90_000, 'restore', 20), v(4, 90_002, 'restore', 10)]);
  assert.deepEqual(events.map((e) => e.name), ['FIRST SEEN', 'CHANGED', 'SAVED BEFORE RESTORE', 'RESTORED']);
  assert.equal(events[2].delta, null);
  assert.equal(events[3].delta, -10);
  // two restores far apart are two separate restores
  const apart = describeEvents([v(1, 1000, 'restore'), v(2, 600_000, 'restore')]);
  assert.deepEqual(apart.map((e) => e.name), ['RESTORED', 'RESTORED']);
});

test('the version in force at a moment is the last one at or before it', () => {
  const versions = [v(1, 1000, 'baseline'), v(2, 2000, 'modify'), v(3, 3000, 'delete')];
  assert.equal(activeIndex(versions, 500), -1); // not seen yet
  assert.equal(activeIndex(versions, 1000), 0); // exactly on the event counts as being at it
  assert.equal(activeIndex(versions, 2999), 1);
  assert.equal(activeIndex(versions, 3000), 2);
  assert.equal(activeIndex(versions, null), 2); // null = the present
  assert.equal(activeIndex([], 5), -1);
});

test('"next event" is the first change after the scrubber, or nothing at the present', () => {
  const versions = [v(1, 1000, 'baseline'), v(2, 2000, 'modify', 12), v(3, 3000, 'delete', 0)];
  const events = describeEvents(versions);
  assert.equal(nextEvent(versions, events, 500).name, 'FIRST SEEN'); // before the file existed
  assert.equal(nextEvent(versions, events, 1500).name, 'CHANGED');
  assert.equal(nextEvent(versions, events, 2500).name, 'DELETED');
  assert.equal(nextEvent(versions, events, 3000), null); // already deleted: nothing later
  assert.equal(nextEvent(versions, events, null), null); // the present: this is the current version
});

test('the timeline tooltip names the event, the file and the exact time', () => {
  const when = new Date(2026, 11, 16, 15, 20, 11).getTime(); // 16 Dec 2026, local time
  const [event] = describeEvents([v(1, when, 'delete', 0)]);
  assert.equal(eventTip(event, 'essay.md'), 'DELETED · essay.md · Wed 16 Dec 15:20:11');
});
