/**
 * model.js — the Calendar window's pure logic: date arithmetic, the month
 * grid, laying events out on the week/day time grid (overlap columns, the
 * all-day strip), drag snapping, reminder labels and the recurrence form
 * <-> RRULE mapping. No DOM here, so `model.test.mjs` covers it in Node.
 */

export const DAY_MINUTES = 24 * 60;
export const WEEKDAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

export function pad(n) { return String(n).padStart(2, '0'); }

/** Local Date -> "YYYY-MM-DD". */
export function isoDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** "YYYY-MM-DD" -> local Date at midnight. */
export function parseIso(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function addDays(iso, n) {
  const d = parseIso(iso);
  d.setDate(d.getDate() + n);
  return isoDate(d);
}

/** Whole days from a to b (DST-safe: compares calendar dates). */
export function daysBetween(a, b) {
  const da = parseIso(a);
  const db = parseIso(b);
  return Math.round((Date.UTC(db.getFullYear(), db.getMonth(), db.getDate())
    - Date.UTC(da.getFullYear(), da.getMonth(), da.getDate())) / 86400000);
}

export function weekdayOf(iso) { return parseIso(iso).getDay(); }

/** First day of the week for a locale: 0 = Sunday, 1 = Monday. */
export function weekStartDay(locale) {
  try {
    const loc = new Intl.Locale(locale || 'en');
    const info = typeof loc.getWeekInfo === 'function' ? loc.getWeekInfo() : loc.weekInfo;
    if (info?.firstDay) return info.firstDay % 7;
  } catch (_) { /* older engines: guess below */ }
  const tag = String(locale || '').toLowerCase();
  return tag === 'en' || tag.startsWith('en-us') || tag.startsWith('en-ca') || tag === 'pt-br' ? 0 : 1;
}

export function startOfWeek(iso, weekStart = 1) {
  const back = (weekdayOf(iso) - weekStart + 7) % 7;
  return addDays(iso, -back);
}

/** The dates a month view shows: whole weeks around the month. */
export function monthGrid(year, month, weekStart = 1) {
  const first = isoDate(new Date(year, month, 1));
  const start = startOfWeek(first, weekStart);
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const lead = daysBetween(start, first);
  const weeks = Math.ceil((lead + daysInMonth) / 7);
  return Array.from({ length: weeks * 7 }, (_, i) => addDays(start, i));
}

/** The weekday order for headers, starting at `weekStart`. */
export function weekdayOrder(weekStart = 1) {
  return Array.from({ length: 7 }, (_, i) => (weekStart + i) % 7);
}

export function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function hhmm(minutes) {
  const m = Math.max(0, Math.min(DAY_MINUTES - 1, Math.round(minutes)));
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

export function snapMinutes(m, step = 15) {
  return Math.round(m / step) * step;
}

/** The occurrence's last day ("end_date", or the start date). */
export function endDateOf(item) {
  return item.end_date && item.end_date >= item.date ? item.end_date : item.date;
}

/** Whether an item lies on the all-day strip of the time grid: all-day
 *  events, and timed ones that last a day or more. Short overnight events
 *  (22:00 to 01:00) are drawn on the grid, split at midnight. */
export function isStripItem(item) {
  if (item.all_day || !item.start_time) return true;
  const span = daysBetween(item.date, endDateOf(item));
  if (span >= 2) return true;
  if (span === 1) {
    const s = minutesOf(item.start_time) ?? 0;
    const e = minutesOf(item.end_time) ?? DAY_MINUTES;
    return e >= s;
  }
  return false;
}

/** Items covering a given day. */
export function itemsOn(items, iso) {
  return items.filter((it) => it.date <= iso && endDateOf(it) >= iso);
}

export function sortItems(list) {
  return [...list].sort((a, b) => (a.date || '').localeCompare(b.date || '')
    || Number(!!b.all_day) - Number(!!a.all_day)
    || (a.start_time || '').localeCompare(b.start_time || '')
    || (a.title || '').localeCompare(b.title || ''));
}

/** Timed segments per day for the time grid: `{ item, day, dayIndex,
 *  start, end }` in minutes, clipped to the day (an overnight event gives
 *  two). Default length when there is no end: one hour. */
export function timedSegments(items, days) {
  const out = [];
  for (const item of items) {
    if (isStripItem(item)) continue;
    const startMin = minutesOf(item.start_time) ?? 0;
    const last = endDateOf(item);
    let endMin = minutesOf(item.end_time);
    if (endMin == null) endMin = Math.min(startMin + 60, DAY_MINUTES);
    days.forEach((day, dayIndex) => {
      if (day < item.date || day > last) return;
      const start = day === item.date ? startMin : 0;
      const end = day === last ? (last === item.date ? Math.max(endMin, startMin + 15) : endMin) : DAY_MINUTES;
      if (end <= start && day !== item.date) return;
      out.push({ item, day, dayIndex, start, end: Math.min(Math.max(end, start + 15), DAY_MINUTES) });
    });
  }
  return out;
}

/** Side-by-side columns for overlapping segments of one day: sets `col`
 *  and `cols` on each segment (clusters of overlapping events share a
 *  column count). */
export function layoutColumns(segments) {
  const sorted = [...segments].sort((a, b) => a.start - b.start || b.end - a.end);
  let cluster = [];
  let clusterEnd = -1;
  const flush = () => {
    const colEnds = [];
    for (const seg of cluster) {
      let col = colEnds.findIndex((end) => end <= seg.start);
      if (col < 0) { col = colEnds.length; colEnds.push(seg.end); } else colEnds[col] = seg.end;
      seg.col = col;
    }
    for (const seg of cluster) seg.cols = colEnds.length;
    cluster = [];
  };
  for (const seg of sorted) {
    if (cluster.length && seg.start >= clusterEnd) { flush(); clusterEnd = -1; }
    cluster.push(seg);
    clusterEnd = Math.max(clusterEnd, seg.end);
  }
  if (cluster.length) flush();
  return sorted;
}

/** All-day strip bars over `days`: `{ item, first, last, lane }` (day
 *  indexes, clipped to the view), lanes assigned greedily. */
export function stripBars(items, days) {
  if (!days.length) return [];
  const from = days[0];
  const to = days[days.length - 1];
  const bars = items
    .filter((it) => isStripItem(it) && it.date <= to && endDateOf(it) >= from)
    .map((item) => ({
      item,
      first: Math.max(0, daysBetween(from, item.date)),
      last: Math.min(days.length - 1, daysBetween(from, endDateOf(item))),
    }))
    .sort((a, b) => a.first - b.first || (b.last - b.first) - (a.last - a.first));
  const laneEnds = [];
  for (const bar of bars) {
    let lane = laneEnds.findIndex((end) => end < bar.first);
    if (lane < 0) { lane = laneEnds.length; laneEnds.push(bar.last); } else laneEnds[lane] = bar.last;
    bar.lane = lane;
  }
  return bars;
}

/** Group items by day for the agenda (a multi-day item on each of its
 *  days inside the range), days in order. */
export function agendaDays(items, from, to) {
  const map = new Map();
  for (const item of items) {
    let day = item.date < from ? from : item.date;
    const last = endDateOf(item) > to ? to : endDateOf(item);
    let guard = 0;
    while (day <= last && guard++ < 400) {
      if (!map.has(day)) map.set(day, []);
      map.get(day).push(item);
      day = addDays(day, 1);
    }
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, list]) => ({ day, items: sortItems(list) }));
}

/* ── Moving and resizing ───────────────────────────────────── */

/** The update to send when an item is dropped on another day (month view):
 *  same times, same length. */
export function moveToDay(item, day) {
  const span = daysBetween(item.date, endDateOf(item));
  return { date: day, end_date: addDays(day, span) };
}

/** The update when a timed item is dropped at `day` + `minutes` (week/day
 *  view): same duration, may cross midnight. */
export function moveToTime(item, day, minutes) {
  const start = minutesOf(item.start_time) ?? 0;
  const endAbs = daysBetween(item.date, endDateOf(item)) * DAY_MINUTES + (minutesOf(item.end_time) ?? start + 60);
  const duration = Math.max(15, endAbs - start);
  const s = Math.max(0, Math.min(DAY_MINUTES - 15, snapMinutes(minutes)));
  const e = s + duration;
  return {
    date: day,
    start_time: hhmm(s),
    end_date: addDays(day, Math.floor(e / DAY_MINUTES)),
    end_time: hhmm(e % DAY_MINUTES),
    all_day: false,
  };
}

/** The update when a timed item's bottom edge is dragged to `minutes` on
 *  its last day (at least 15 minutes long). */
export function resizeTo(item, minutes) {
  const start = minutesOf(item.start_time) ?? 0;
  const last = endDateOf(item);
  let end = snapMinutes(minutes);
  if (last === item.date) end = Math.max(end, start + 15);
  end = Math.max(15, Math.min(DAY_MINUTES - 1, end));
  return { end_date: last, end_time: hhmm(end) };
}

/* ── Reminders ─────────────────────────────────────────────── */

/** A reminder's label as `{ key, params, text }` (key under
 *  plugin.calendar.reminder.*; `text` is the English fallback). */
export function reminderLabel(minutes) {
  const m = Number(minutes) || 0;
  if (m === 0) return { key: 'atTime', params: {}, text: 'At start time' };
  if (m % 10080 === 0) return { key: 'weeks', params: { count: m / 10080 }, text: `${m / 10080} wk before` };
  if (m % 1440 === 0) return { key: 'days', params: { count: m / 1440 }, text: `${m / 1440} d before` };
  if (m % 60 === 0) return { key: 'hours', params: { count: m / 60 }, text: `${m / 60} h before` };
  return { key: 'minutes', params: { count: m }, text: `${m} min before` };
}

export const REMINDER_PRESETS = [0, 5, 10, 15, 30, 60, 120, 1440, 2880, 10080];

/** Minutes from a value and a unit ('minutes' | 'hours' | 'days' | 'weeks'). */
export function reminderMinutes(value, unit) {
  const n = Math.max(0, Math.round(Number(value) || 0));
  const factor = { minutes: 1, hours: 60, days: 1440, weeks: 10080 }[unit] || 1;
  return Math.min(n * factor, 4 * 10080);
}

/* ── Recurrence ────────────────────────────────────────────── */

/** The recurrence form state for an RRULE (and the series' first date). */
export function formFromRule(rrule, date) {
  const form = {
    freq: 'none', interval: 1, byday: [WEEKDAY_CODES[weekdayOf(date)]],
    monthMode: 'day', ends: 'never', until: '', count: 10,
  };
  if (!rrule) return form;
  const parts = Object.fromEntries(String(rrule).split(';').map((p) => p.split('=')).filter((p) => p.length === 2)
    .map(([k, v]) => [k.toUpperCase(), v]));
  const freq = String(parts.FREQ || '').toLowerCase();
  if (['daily', 'weekly', 'monthly', 'yearly'].includes(freq)) form.freq = freq;
  else form.freq = 'custom';
  form.interval = Math.max(1, Number(parts.INTERVAL) || 1);
  if (parts.BYDAY) {
    const days = parts.BYDAY.split(',');
    if (form.freq === 'weekly') form.byday = days.map((d) => d.slice(-2));
    if (form.freq === 'monthly' && days.length === 1 && /^-?\d/.test(days[0])) form.monthMode = 'weekday';
  }
  if (parts.UNTIL) {
    const u = parts.UNTIL.slice(0, 8);
    form.ends = 'until';
    form.until = `${u.slice(0, 4)}-${u.slice(4, 6)}-${u.slice(6, 8)}`;
  } else if (parts.COUNT) {
    form.ends = 'count';
    form.count = Number(parts.COUNT) || 1;
  }
  // Parts the form cannot show keep the rule as it is (edited as "custom").
  const known = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'UNTIL', 'COUNT', 'WKST']);
  const extra = Object.keys(parts).filter((k) => !known.has(k));
  if (extra.length || (parts.BYDAY && form.freq !== 'weekly' && form.monthMode !== 'weekday')) form.freq = 'custom';
  form.raw = rrule;
  return form;
}

/** The nth weekday of a date within its month: 1..4, or -1 for the last. */
export function nthWeekday(date) {
  const d = parseIso(date);
  const daysInMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  if (d.getDate() + 7 > daysInMonth) return -1;
  return Math.ceil(d.getDate() / 7);
}

/** An RRULE from the form ('' = not recurring; `custom` keeps `raw`). */
export function ruleFromForm(form, date) {
  if (!form || form.freq === 'none') return '';
  if (form.freq === 'custom') return form.raw || '';
  const parts = [`FREQ=${form.freq.toUpperCase()}`];
  const interval = Math.max(1, Math.round(Number(form.interval) || 1));
  if (interval > 1) parts.push(`INTERVAL=${interval}`);
  if (form.ends === 'until' && form.until) parts.push(`UNTIL=${form.until.replace(/-/g, '')}`);
  if (form.ends === 'count') parts.push(`COUNT=${Math.max(1, Math.round(Number(form.count) || 1))}`);
  if (form.freq === 'weekly') {
    const days = (form.byday?.length ? form.byday : [WEEKDAY_CODES[weekdayOf(date)]]);
    const ordered = WEEKDAY_CODES.filter((c) => days.includes(c));
    parts.push(`BYDAY=${ordered.join(',')}`);
  }
  if (form.freq === 'monthly' && form.monthMode === 'weekday') {
    parts.push(`BYDAY=${nthWeekday(date)}${WEEKDAY_CODES[weekdayOf(date)]}`);
  }
  return parts.join(';');
}

/** What a rule says, as data the window turns into a sentence. */
export function ruleSummary(rrule) {
  if (!rrule) return null;
  const parts = Object.fromEntries(String(rrule).split(';').map((p) => p.split('=')).filter((p) => p.length === 2)
    .map(([k, v]) => [k.toUpperCase(), v]));
  return {
    freq: String(parts.FREQ || '').toLowerCase(),
    interval: Math.max(1, Number(parts.INTERVAL) || 1),
    byday: parts.BYDAY ? parts.BYDAY.split(',') : [],
    until: parts.UNTIL ? `${parts.UNTIL.slice(0, 4)}-${parts.UNTIL.slice(4, 6)}-${parts.UNTIL.slice(6, 8)}` : '',
    count: parts.COUNT ? Number(parts.COUNT) : 0,
  };
}

/* ── Tasks and birthdays from other plugins ────────────────── */

/** Items the window adds from Tasks and Contacts (not events). */
export function isExtra(item) {
  return item?.kind === 'task' || item?.kind === 'birthday';
}

/** Tasks (`GET /api/tasks/due`) as calendar items: on their due day, at their
 *  time (a 30-minute block) or on the all-day strip when they have none. */
export function taskItems(tasks, color = '') {
  return (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && t.task_id && /^\d{4}-\d{2}-\d{2}$/.test(String(t.date || '')))
    .map((t) => {
      const start = minutesOf(t.time);
      return {
        kind: 'task',
        event_id: `task:${t.task_id}`,
        task_id: t.task_id,
        title: t.title || '',
        date: t.date,
        end_date: t.date,
        occurrence_date: t.date,
        all_day: start == null,
        start_time: start == null ? '' : hhmm(start),
        end_time: start == null ? '' : hhmm(Math.min(start + 30, DAY_MINUTES - 1)),
        completed: !!t.completed,
        overdue: !!t.overdue,
        priority: Number(t.priority) || 0,
        list_name: t.list_name || '',
        color,
        read_only: true,
      };
    });
}

/** Birthdays (`GET /api/contacts/birthdays`) as all-day items. */
export function birthdayItems(birthdays, color = '') {
  return (Array.isArray(birthdays) ? birthdays : [])
    .filter((b) => b && b.contact_id && /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || '')))
    .map((b) => ({
      kind: 'birthday',
      event_id: `birthday:${b.contact_id}:${b.date}`,
      contact_id: b.contact_id,
      title: b.name || '',
      date: b.date,
      end_date: b.date,
      occurrence_date: b.date,
      all_day: true,
      start_time: '',
      end_time: '',
      age: Number.isFinite(b.age) ? b.age : null,
      photo_url: b.photo_url || '',
      color,
      read_only: true,
    }));
}

/** The range to ask another plugin for, clipped to what its route accepts
 *  (Tasks: 366 days; Contacts' birthdays: two years). */
export function clipRange(from, to, maxDays) {
  const last = addDays(from, Math.max(0, maxDays - 1));
  return { from, to: to > last ? last : to };
}

/** Events plus the shown extras, one list for every view. */
export function mergeExtras(events, extras, shown) {
  const out = [...(events || [])];
  if (shown?.tasks) out.push(...(extras?.tasks || []));
  if (shown?.birthdays) out.push(...(extras?.birthdays || []));
  return out;
}
