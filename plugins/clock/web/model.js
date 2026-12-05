/**
 * model.js: the Clock window's pure logic (no DOM): formatting spans and
 * clock times, the weekday mask, the stopwatch state machine and the world
 * clock's offsets. Kept apart so `model.test.mjs` can run it under Node.
 */

export const DAY_COUNT = 7;
/** Monday-first weekday bits, as the server stores them. */
export const WEEKDAYS = 0b0011111;
export const WEEKEND = 0b1100000;
export const EVERY_DAY = 0b1111111;

const pad = (n, w = 2) => String(Math.trunc(n)).padStart(w, '0');

/** "1:05:09", "5:09", or with hundredths "05:09.42" (the stopwatch). */
export function formatSpan(ms, { hundredths = false, padMinutes = false } = {}) {
  const v = Math.max(0, Math.floor(ms || 0));
  const totalSec = hundredths ? Math.floor(v / 1000) : Math.ceil(v / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const head = h > 0 ? `${h}:${pad(m)}` : (padMinutes ? pad(m) : String(m));
  const base = `${head}:${pad(s)}`;
  return hundredths ? `${base}.${pad(Math.floor((v % 1000) / 10))}` : base;
}

/** Split a duration into hours, minutes and seconds (for the timer form). */
export function splitSpan(ms) {
  const total = Math.max(0, Math.round((ms || 0) / 1000));
  return { h: Math.floor(total / 3600), m: Math.floor((total % 3600) / 60), s: total % 60 };
}

/** Hours, minutes, seconds (strings or numbers) to milliseconds; NaN-safe. */
export function joinSpan(h, m, s) {
  const n = (x) => {
    const v = Number.parseInt(String(x ?? '').trim() || '0', 10);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  return ((n(h) * 3600) + (n(m) * 60) + n(s)) * 1000;
}

/** The weekday bit for a JS `Date#getDay()` value (0 = Sunday). */
export function dayBit(jsDay) {
  return 1 << ((jsDay + 6) % 7);
}

/** Monday-first indices set in `mask`. */
export function maskDays(mask) {
  const out = [];
  for (let i = 0; i < DAY_COUNT; i++) if (mask & (1 << i)) out.push(i);
  return out;
}

/** Which summary a repeat mask reads as: once, daily, weekdays, weekends or custom. */
export function repeatKind(mask) {
  const m = (mask || 0) & EVERY_DAY;
  if (m === 0) return 'once';
  if (m === EVERY_DAY) return 'daily';
  if (m === WEEKDAYS) return 'weekdays';
  if (m === WEEKEND) return 'weekends';
  return 'custom';
}

/**
 * Localised short weekday names, Monday first, from Intl (so they follow the
 * interface language without catalogue keys of their own).
 */
export function weekdayNames(locale = 'en', style = 'short') {
  // 2024-01-01 was a Monday.
  const fmt = new Intl.DateTimeFormat(locale, { weekday: style, timeZone: 'UTC' });
  return Array.from({ length: DAY_COUNT }, (_, i) => fmt.format(new Date(Date.UTC(2024, 0, 1 + i))));
}

/** "07:30" from hours and minutes. */
export function clockLabel(hour, minute) {
  return `${pad(hour)}:${pad(minute)}`;
}

/** Hours and minutes from an `<input type="time">` value. */
export function parseTimeInput(value) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(value || ''));
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  return hour < 24 && minute < 60 ? { hour, minute } : null;
}

/** A span until an instant, split for "in 7 h 12 min" style strings. */
export function untilParts(ms) {
  const totalMin = Math.max(0, Math.ceil((ms || 0) / 60000));
  return { d: Math.floor(totalMin / 1440), h: Math.floor((totalMin % 1440) / 60), m: totalMin % 60 };
}

/* ── Stopwatch ───────────────────────────────────────────────── */

/**
 * The stopwatch is a small immutable state: `startedAt` (epoch ms while
 * running, else null), `elapsed` (ms banked before the current run) and
 * `laps` (cumulative split times, oldest first). Reading the time never needs
 * a ticking counter, so it survives the window being closed and reopened.
 */
export function stopwatchNew() {
  return { startedAt: null, elapsed: 0, laps: [] };
}

export function stopwatchElapsed(sw, now = Date.now()) {
  return (sw?.elapsed || 0) + (sw?.startedAt ? Math.max(0, now - sw.startedAt) : 0);
}

export function stopwatchRunning(sw) {
  return !!sw?.startedAt;
}

export function stopwatchStart(sw, now = Date.now()) {
  if (sw.startedAt) return sw;
  return { ...sw, startedAt: now };
}

export function stopwatchPause(sw, now = Date.now()) {
  if (!sw.startedAt) return sw;
  return { ...sw, startedAt: null, elapsed: stopwatchElapsed(sw, now) };
}

export function stopwatchLap(sw, now = Date.now()) {
  const total = stopwatchElapsed(sw, now);
  if (total <= 0) return sw;
  return { ...sw, laps: [...sw.laps, total].slice(-999) };
}

export function stopwatchReset() {
  return stopwatchNew();
}

/** Restore from storage; anything unreadable is a fresh stopwatch. */
export function stopwatchParse(raw) {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!v || typeof v !== 'object') return stopwatchNew();
    const startedAt = Number.isFinite(v.startedAt) ? v.startedAt : null;
    const elapsed = Number.isFinite(v.elapsed) && v.elapsed > 0 ? v.elapsed : 0;
    const laps = Array.isArray(v.laps) ? v.laps.filter((x) => Number.isFinite(x) && x > 0) : [];
    return { startedAt, elapsed, laps };
  } catch {
    return stopwatchNew();
  }
}

/**
 * Lap rows, newest first: `{ index, split, total, best, worst }`. The
 * running lap (time since the last lap) is not included. Best and worst are
 * marked only once there are at least three laps.
 */
export function lapRows(sw) {
  const rows = sw.laps.map((total, i) => ({ index: i + 1, total, split: total - (i ? sw.laps[i - 1] : 0) }));
  if (rows.length >= 3) {
    const splits = rows.map((r) => r.split);
    const min = Math.min(...splits);
    const max = Math.max(...splits);
    for (const r of rows) {
      r.best = r.split === min;
      r.worst = r.split === max;
    }
  }
  return rows.reverse();
}

/* ── World clock ─────────────────────────────────────────────── */

/** Minutes east of UTC for `timeZone` at `date` (Intl, no tz database here). */
export function zoneOffsetMinutes(timeZone, date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(date);
    const get = (type) => Number(parts.find((p) => p.type === type)?.value);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
    return Math.round((asUtc - (date.getTime() - date.getMilliseconds())) / 60000);
  } catch {
    return 0;
  }
}

/** The local offset of this device, minutes east of UTC. */
export function localOffsetMinutes(date = new Date()) {
  return -date.getTimezoneOffset();
}

/** "+05:30" from minutes east of UTC. */
export function offsetLabel(min) {
  const sign = min < 0 ? '-' : '+';
  const a = Math.abs(min);
  return `${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** The calendar day of `timeZone` relative to this device: -1, 0 or 1. */
export function dayShift(timeZone, date = new Date()) {
  try {
    const fmt = (tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
    const there = fmt(timeZone);
    const here = fmt(undefined);
    if (there === here) return 0;
    return there > here ? 1 : -1;
  } catch {
    return 0;
  }
}

/** Wall-clock "HH:MM" in `timeZone`. */
export function timeIn(timeZone, date = new Date(), locale = 'en-GB') {
  try {
    return new Intl.DateTimeFormat(locale, { timeZone, hour: '2-digit', minute: '2-digit' }).format(date);
  } catch {
    return '';
  }
}

/** The hour (0..23) in `timeZone`. */
export function hourIn(timeZone, date = new Date()) {
  try {
    return Number(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(date)) % 24;
  } catch {
    return date.getHours();
  }
}

/**
 * The sun's elevation in degrees (NOAA's simplified solar position, the same
 * formula the server uses), so the day/night mark stays live between loads.
 */
export function sunElevation(lat, lon, date = new Date()) {
  const start = Date.UTC(date.getUTCFullYear(), 0, 1);
  const day = Math.floor((date.getTime() - start) / 86400000) + 1;
  const hour = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  const g = (2 * Math.PI / 365) * (day - 1 + (hour - 12) / 24);
  const eqtime = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g)
    - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g)
    + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  const ha = ((hour * 60 + eqtime + 4 * lon) / 4 - 180) * Math.PI / 180;
  const latR = lat * Math.PI / 180;
  const cz = Math.sin(latR) * Math.sin(decl) + Math.cos(latR) * Math.cos(decl) * Math.cos(ha);
  return 90 - Math.acos(Math.max(-1, Math.min(1, cz))) * 180 / Math.PI;
}

/** Day at a place: by the sun when coordinates are known, else 07:00 to 19:00. */
export function isDayAt(city, date = new Date()) {
  if (Number.isFinite(city?.lat) && Number.isFinite(city?.lon)) return sunElevation(city.lat, city.lon, date) > -0.833;
  const h = hourIn(city?.tz, date);
  return h >= 7 && h < 19;
}

/* ── Timers ──────────────────────────────────────────────────── */

/** What is left of a timer at `now`, given the server's view at `serverNow`. */
export function timerRemaining(timer, now = Date.now(), skew = 0) {
  if (!timer) return 0;
  if (timer.state === 'done') return 0;
  if (timer.state === 'running' && Number.isFinite(timer.ends_at)) return Math.max(0, timer.ends_at - (now + skew));
  return Math.max(0, timer.remaining_ms || 0);
}

/** The built-in presets (minutes). Saved presets come from the server. */
export const BUILTIN_PRESETS = [1, 3, 5, 10, 15, 30, 60].map((m) => m * 60000);
