// Tests for friendly times ("2h ago", "yesterday 3pm"...). "Now" is fixed: Wednesday 16 Dec 2026, 14:30.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTime } from '../src/timeparse.js';

const NOW = new Date(2026, 11, 16, 14, 30, 0, 0).getTime();
const at = (y, mo, d, h = 0, mi = 0, s = 0, ms = 0) => new Date(y, mo - 1, d, h, mi, s, ms).getTime();
const parse = (text) => parseTime(text, NOW);

test('"X ago" in many spellings', () => {
  assert.equal(parse('2h ago'), NOW - 2 * 3_600_000);
  assert.equal(parse('2 hours ago'), NOW - 2 * 3_600_000);
  assert.equal(parse('30m ago'), NOW - 30 * 60_000);
  assert.equal(parse('30 minutes ago'), NOW - 30 * 60_000);
  assert.equal(parse('45 sec ago'), NOW - 45_000);
  assert.equal(parse('3 days ago'), NOW - 3 * 86_400_000);
  assert.equal(parse('1w ago'), NOW - 7 * 86_400_000);
  assert.equal(parse('1.5 hours ago'), NOW - 5_400_000);
  assert.equal(parse('  2H   AGO '), NOW - 7_200_000);
});

test('now, today, yesterday', () => {
  assert.equal(parse('now'), NOW);
  assert.equal(parse('today'), NOW);
  assert.equal(parse('yesterday'), at(2026, 12, 15, 14, 30));
  assert.equal(parse('yesterday 3pm'), at(2026, 12, 15, 15, 0));
  assert.equal(parse('yesterday at 15:30'), at(2026, 12, 15, 15, 30));
  assert.equal(parse('today 9:30'), at(2026, 12, 16, 9, 30));
  assert.equal(parse('today 9am'), at(2026, 12, 16, 9, 0));
  assert.equal(parse('yesterday 12am'), at(2026, 12, 15, 0, 0));
  assert.equal(parse('yesterday 12pm'), at(2026, 12, 15, 12, 0));
});

test('a bare time of day means the most recent such time', () => {
  assert.equal(parse('9:30'), at(2026, 12, 16, 9, 30));
  assert.equal(parse('2pm'), at(2026, 12, 16, 14, 0));
  assert.equal(parse('3pm'), at(2026, 12, 15, 15, 0), '3pm hasn\'t happened yet today, so it is yesterday\'s');
  assert.equal(parse('15:30:10'), at(2026, 12, 15, 15, 30, 10));
});

test('weekday names mean the most recent such day', () => {
  assert.equal(parse('monday 9am'), at(2026, 12, 14, 9, 0));
  assert.equal(parse('wednesday 9am'), at(2026, 12, 16, 9, 0), 'today, earlier');
  assert.equal(parse('wednesday 5pm'), at(2026, 12, 9, 17, 0), 'today but not yet: a week ago');
  assert.equal(parse('friday 14:00'), at(2026, 12, 11, 14, 0));
  assert.equal(parse('last friday 14:00'), at(2026, 12, 11, 14, 0));
  assert.equal(parse('friday'), at(2026, 12, 11, 14, 30));
});

test('dates and ISO times (local time unless a zone is given)', () => {
  assert.equal(parse('2026-12-10'), at(2026, 12, 10));
  assert.equal(parse('2026-12-10 09:30'), at(2026, 12, 10, 9, 30));
  assert.equal(parse('2026-12-10T09:30:15'), at(2026, 12, 10, 9, 30, 15));
  assert.equal(parse('2026-12-16T09:28:11.532'), at(2026, 12, 16, 9, 28, 11, 532));
  assert.equal(parse('2026-12-16T09:28:11.5'), at(2026, 12, 16, 9, 28, 11, 500));
  assert.equal(parse('2026-12-10T09:30:00Z'), Date.UTC(2026, 11, 10, 9, 30));
  assert.equal(parse('2026-12-10T09:30:00+02:00'), Date.UTC(2026, 11, 10, 7, 30));
});

test('the future and nonsense are rejected with a helpful message', () => {
  assert.throws(() => parse('today 11pm'), { code: 'ETIME', message: /future/ });
  assert.throws(() => parse('2027-01-01'), { code: 'ETIME', message: /future/ });
  for (const bad of ['', 'banana', '25pm', '13pm', '2026-02-31', '2026-13-01', 'in 2 hours', '2 parsecs ago', 'tomorrow']) {
    assert.throws(() => parse(bad), { code: 'ETIME', message: /Try things like/ }, `"${bad}" should be rejected`);
  }
});
