// Turns friendly times ("2h ago", "yesterday 3pm", "2026-12-16 09:30") into milliseconds.
// Everything is in the computer's local time zone. Throws a TimestoneError that explains the options.
import { TimestoneError } from './util.js';

const UNITS = [
  [/^(s|sec|secs|second|seconds)$/, 1000],
  [/^(m|min|mins|minute|minutes)$/, 60_000],
  [/^(h|hr|hrs|hour|hours)$/, 3_600_000],
  [/^(d|day|days)$/, 86_400_000],
  [/^(w|wk|wks|week|weeks)$/, 7 * 86_400_000],
];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const HELP =
  'Try things like: "2h ago", "30 minutes ago", "yesterday 3pm", "today 9:30", "friday 14:00", "15:30", or "2026-12-16 09:30".';

function fail(text) {
  return new TimestoneError(`I couldn't understand the time "${text}". ${HELP}`, 'ETIME');
}

/** "3pm", "3:30pm", "15:30", "15:30:10" -> {h, m, s}, or null. */
function parseClock(text) {
  const m = /^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(am|pm)?$/i.exec(text.trim());
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] === undefined ? 0 : Number(m[2]);
  const sec = m[3] === undefined ? 0 : Number(m[3]);
  const mer = m[4]?.toLowerCase();
  if (m[2] === undefined && !mer) return null; // a bare "15" is too ambiguous
  if (mer) {
    if (h < 1 || h > 12) return null;
    if (mer === 'pm' && h !== 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
  }
  if (h > 23 || min > 59 || sec > 59) return null;
  return { h, m: min, s: sec };
}

const atClock = (day, c) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), c.h, c.m, c.s, 0);

/**
 * @param {string} input
 * @param {number} [now] milliseconds, for tests
 * @returns {number} milliseconds since 1970
 */
export function parseTime(input, now = Date.now()) {
  const text = String(input ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!text) throw fail(input);
  const today = new Date(now);
  let result;

  if (text === 'now') return now;

  // "2h ago", "30 minutes ago", "1.5 days ago"
  let m = /^(\d+(?:\.\d+)?)\s*([a-z]+)\s+ago$/.exec(text);
  if (m) {
    const unit = UNITS.find(([re]) => re.test(m[2]));
    if (!unit) throw fail(input);
    return Math.round(now - Number(m[1]) * unit[1]);
  }

  // ISO-style: 2026-12-16, 2026-12-16 09:30, 2026-12-16T09:30:15.250, optionally with Z or +01:00
  m = /^(\d{4})-(\d{2})-(\d{2})(?:[t ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?(z|[+-]\d{2}:?\d{2})?$/.exec(text);
  if (m) {
    const [, y, mo, d, h = '0', mi = '0', s = '0', frac = '0', zone] = m;
    const ms = Number(frac.padEnd(3, '0'));
    if (zone) {
      const iso = `${y}-${mo}-${d}T${h.padStart(2, '0')}:${mi}:${s.padStart(2, '0')}.${String(ms).padStart(3, '0')}${zone === 'z' ? 'Z' : zone}`;
      result = Date.parse(iso);
    } else {
      const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), ms);
      // reject things like 2026-02-31 that JavaScript would quietly roll over
      if (date.getMonth() !== Number(mo) - 1 || date.getDate() !== Number(d)) throw fail(input);
      result = date.getTime();
    }
    if (Number.isNaN(result)) throw fail(input);
    return checkNotFuture(result, now, input);
  }

  // "yesterday", "today 3pm", "yesterday at 15:30", "friday 14:00", "last monday 9am"
  m = /^(?:last )?(today|yesterday|[a-z]+day)(?: (?:at )?(.+))?$/.exec(text);
  if (m && (m[1] === 'today' || m[1] === 'yesterday' || WEEKDAYS.includes(m[1]))) {
    const clock = m[2] === undefined ? null : parseClock(m[2]);
    if (m[2] !== undefined && !clock) throw fail(input);
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    if (m[1] === 'yesterday') day.setDate(day.getDate() - 1);
    else if (m[1] !== 'today') {
      // the most recent such weekday (a week ago if today is that day and the time hasn't come yet)
      let back = (today.getDay() - WEEKDAYS.indexOf(m[1]) + 7) % 7;
      if (back === 0) {
        const earlierToday = !text.startsWith('last') && clock && atClock(day, clock).getTime() <= now;
        if (!earlierToday) back = 7;
      }
      day.setDate(day.getDate() - back);
    }
    if (clock) result = atClock(day, clock).getTime();
    else if (m[1] === 'today') result = now;
    else result = day.getTime() + (now - new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()); // same time of day
    return checkNotFuture(result, now, input);
  }

  // just a time of day: "3pm", "15:30". The most recent time like that (so "3pm" at 1pm means yesterday).
  const clock = parseClock(text);
  if (clock) {
    const t = atClock(today, clock).getTime();
    if (t <= now) return t;
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    return atClock(yesterday, clock).getTime();
  }

  throw fail(input);
}

function checkNotFuture(ms, now, input) {
  if (ms > now + 1000) {
    throw new TimestoneError(`"${input}" is in the future. timestone can only go back in time.`, 'ETIME');
  }
  return Math.min(ms, now);
}
