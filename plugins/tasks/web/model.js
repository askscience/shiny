/**
 * model.js — the Tasks window's pure helpers: dates, labels, grouping and
 * reordering. No DOM and no network, so `model.test.mjs` runs them in Node.
 */

export const VIEWS = [
  { id: 'today', icon: 'ui/calendar', labelKey: 'plugin.tasks.view.today', fallback: 'Today' },
  { id: 'upcoming', icon: 'ui/forward', labelKey: 'plugin.tasks.view.upcoming', fallback: 'Upcoming' },
  { id: 'overdue', icon: 'ui/warning', labelKey: 'plugin.tasks.view.overdue', fallback: 'Overdue' },
  { id: 'completed', icon: 'ui/check', labelKey: 'plugin.tasks.view.completed', fallback: 'Completed' },
];

/** Colours a list can carry; the window maps each to a CSS variable. */
export const LIST_COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray'];

/** Icons offered for a list (names from the icon catalogue). */
export const LIST_ICONS = [
  { icon: 'ui/list', labelKey: 'plugin.tasks.icon.list', fallback: 'List' },
  { icon: 'ui/star', labelKey: 'plugin.tasks.icon.star', fallback: 'Star' },
  { icon: 'ui/home', labelKey: 'plugin.tasks.icon.home', fallback: 'Home' },
  { icon: 'ui/user', labelKey: 'plugin.tasks.icon.user', fallback: 'Person' },
  { icon: 'ui/mail', labelKey: 'plugin.tasks.icon.mail', fallback: 'Mail' },
  { icon: 'ui/music', labelKey: 'plugin.tasks.icon.music', fallback: 'Music' },
  { icon: 'ui/car', labelKey: 'plugin.tasks.icon.car', fallback: 'Car' },
  { icon: 'ui/brain', labelKey: 'plugin.tasks.icon.brain', fallback: 'Ideas' },
];

export const REPEAT_UNITS = ['daily', 'weekly', 'monthly', 'yearly'];

function pad(n) { return String(n).padStart(2, '0'); }

export function isoDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function hm(d) {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A local Date from "YYYY-MM-DD" (midday, so DST never shifts the day). */
export function parseIso(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d, 12, 0, 0);
}

export function addDays(iso, n) {
  const d = parseIso(iso);
  if (!d) return '';
  d.setDate(d.getDate() + n);
  return isoDate(d);
}

/** Whole days from `fromIso` to `toIso`. */
export function daysBetween(fromIso, toIso) {
  const a = parseIso(fromIso);
  const b = parseIso(toIso);
  if (!a || !b) return 0;
  return Math.round((b - a) / 86400000);
}

/**
 * A short label for a date: Today / Tomorrow / Yesterday, the weekday for
 * the coming week, else day and month (and the year when it differs).
 * `t` is the translator, `locale` a BCP 47 tag.
 */
export function dateLabel(iso, now, t, locale) {
  if (!iso) return '';
  const today = isoDate(now);
  const delta = daysBetween(today, iso);
  if (delta === 0) return t('plugin.tasks.date.today', null, 'Today');
  if (delta === 1) return t('plugin.tasks.date.tomorrow', null, 'Tomorrow');
  if (delta === -1) return t('plugin.tasks.date.yesterday', null, 'Yesterday');
  const d = parseIso(iso);
  try {
    if (delta > 1 && delta < 7) {
      return new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(d);
    }
    const opts = { day: 'numeric', month: 'short' };
    if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
    return new Intl.DateTimeFormat(locale, opts).format(d);
  } catch (_) {
    return iso;
  }
}

/** The due part of a task row: label, time and a tone for its colour. */
export function dueInfo(task, now, t, locale) {
  if (!task?.due_date) return { text: '', tone: '' };
  const label = dateLabel(task.due_date, now, t, locale);
  const text = task.due_time ? `${label} ${task.due_time}` : label;
  let tone = '';
  if (!task.completed) {
    if (task.overdue) tone = 'overdue';
    else if (task.due_date === isoDate(now)) tone = 'today';
  }
  return { text, tone };
}

/** "Weekly", or "Every 2 weeks". */
export function repeatLabel(repeat, t) {
  if (!repeat?.unit) return '';
  const n = Number(repeat.interval) || 1;
  const keys = {
    daily: ['plugin.tasks.repeat.daily', 'Daily', 'plugin.tasks.repeat.everyDays', 'Every {n} days'],
    weekly: ['plugin.tasks.repeat.weekly', 'Weekly', 'plugin.tasks.repeat.everyWeeks', 'Every {n} weeks'],
    monthly: ['plugin.tasks.repeat.monthly', 'Monthly', 'plugin.tasks.repeat.everyMonths', 'Every {n} months'],
    yearly: ['plugin.tasks.repeat.yearly', 'Yearly', 'plugin.tasks.repeat.everyYears', 'Every {n} years'],
  }[repeat.unit];
  if (!keys) return '';
  return n === 1 ? t(keys[0], null, keys[1]) : t(keys[2], { n }, keys[3].replace('{n}', n));
}

/**
 * Sections for a view: the date views group by due date (overdue first),
 * Completed by the day of completion, a list keeps its own order with the
 * completed tasks (when shown) after the open ones.
 */
export function groupTasks(tasks, kind, id, now, t, locale) {
  const today = isoDate(now);
  if (kind === 'list' || kind === 'search') {
    const open = tasks.filter((x) => !x.completed);
    const done = tasks.filter((x) => x.completed);
    const out = [{ key: 'open', label: '', tasks: open }];
    if (done.length) out.push({ key: 'done', label: t('plugin.tasks.view.completed', null, 'Completed'), tasks: done });
    return out.filter((g) => g.tasks.length);
  }
  const groups = new Map();
  const add = (key, label, task) => {
    if (!groups.has(key)) groups.set(key, { key, label, tasks: [] });
    groups.get(key).tasks.push(task);
  };
  for (const task of tasks) {
    if (id === 'completed') {
      const day = String(task.completed_at || '').slice(0, 10);
      add(day, dateLabel(day, now, t, locale), task);
    } else if (id === 'today' && task.due_date < today) {
      add('overdue', t('plugin.tasks.view.overdue', null, 'Overdue'), task);
    } else {
      add(task.due_date || 'none', task.due_date ? dateLabel(task.due_date, now, t, locale) : t('plugin.tasks.date.noDate', null, 'No date'), task);
    }
  }
  return [...groups.values()];
}

/** `ids` with `moved` placed before (or after) `target`. */
export function moveId(ids, moved, target, after = false) {
  if (moved === target) return ids.slice();
  const out = ids.filter((x) => x !== moved);
  const at = out.indexOf(target);
  if (at === -1) return ids.slice();
  out.splice(after ? at + 1 : at, 0, moved);
  return out;
}

/** `ids` with `id` moved one step up (-1) or down (+1). */
export function stepId(ids, id, delta) {
  const at = ids.indexOf(id);
  const to = at + delta;
  if (at === -1 || to < 0 || to >= ids.length) return ids.slice();
  const out = ids.slice();
  out.splice(at, 1);
  out.splice(to, 0, id);
  return out;
}

/** "YYYY-MM-DDTHH:MM" for a datetime-local input, or ''. */
export function toLocalInput(moment) {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(moment || '') ? moment.slice(0, 16) : '';
}

/** Payload fields from a quick-add preview, for the chips under the field. */
export function previewParts(p, now, t, locale) {
  if (!p) return [];
  const parts = [];
  if (p.due_date) parts.push({ icon: 'ui/calendar', text: p.due_time ? `${dateLabel(p.due_date, now, t, locale)} ${p.due_time}` : dateLabel(p.due_date, now, t, locale) });
  else if (p.due_time) parts.push({ icon: 'ui/calendar', text: p.due_time });
  if (p.priority) parts.push({ icon: 'ui/star', text: priorityLabel(p.priority, t) });
  if (p.list) parts.push({ icon: 'ui/list', text: p.list });
  if (p.repeat) parts.push({ icon: 'ui/loop', text: repeatLabel(p.repeat, t) });
  if (p.remind) parts.push({ icon: 'ui/history', text: t('plugin.tasks.field.remind', null, 'Remind me') });
  return parts;
}

export function priorityLabel(p, t) {
  return [
    t('plugin.tasks.priority.none', null, 'None'),
    t('plugin.tasks.priority.low', null, 'Low'),
    t('plugin.tasks.priority.medium', null, 'Medium'),
    t('plugin.tasks.priority.high', null, 'High'),
  ][Math.max(0, Math.min(3, Number(p) || 0))];
}
