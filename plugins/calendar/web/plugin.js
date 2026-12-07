import {
  confirmDialog, promptDialog, controlButton, button, emptyState, field, input, modal, select, textarea, toast,
  toggleRow, setTileGlow, glowGradient, largeTitle, metaLine, hairlineList, hairlineRow, listReveal, paneStack,
  toolButton, segmented, swatches, icon, chip, spinner,
} from '../../ui/index.js';
/**
 * plugin.js — the Calendar plugin's window.
 *
 * Four views share one window: **month** (the editorial grid: a large month
 * title that hands over to the bar on scroll, mono numerals, today as an ink
 * pill, events as coloured dot lines, the selected day's events in a detail
 * pane), **week** and **day** (a time grid with an all-day strip; events are
 * placed by time, overlapping ones side by side), and **agenda** (the
 * upcoming days as hairline rows).
 *
 * Events belong to calendars (each with a colour; hidden calendars drop
 * out). Recurring events show every occurrence; editing, moving or deleting
 * one asks whether it applies to this occurrence, this and the following
 * ones, or all of them. Events are dragged to another day (month) or time
 * (week/day) and resized at their bottom edge (week/day). The Calendars
 * panel manages calendars, ICS import/export and CalDAV accounts.
 *
 * Reminders are fired by the plugin process and shown by `hud.js`, with or
 * without this window, so the window has no polling of its own.
 *
 * Data: GET /api/calendar/range for what a view shows; the event, calendar,
 * import/export and account routes for changes (docs/routes.md).
 *
 * Tasks and birthdays: when the Tasks or Contacts plugin is installed, the
 * window also asks `/api/tasks/due` and `/api/contacts/birthdays` for the
 * same range and merges them in as `kind: "task"` / `"birthday"` items, each
 * a pseudo-calendar the Calendars panel can hide (kept in localStorage).
 * They are read-only here except that a task can be ticked off; a click
 * opens it in its own window. A missing plugin or a failed request simply
 * leaves them out.
 *
 * Phone: the body is a pane stack (month floor, day detail over it), the
 * bar folds to icons, and a bottom action bar holds New event.
 */

import { apiFetch } from '../../js/api.js';
import { t, tp, getLocale } from '../../js/i18n.js';
import { pickFiles, saveOrDownload, onOpenFromFiles, fileFromHome } from '../../js/files.js';
import { refreshPluginCatalog } from '../../js/activePlugins.js';
import * as M from './model.js';

export const CALENDAR_PLUGIN = 'calendar';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAY_KEYS = ['plugin.calendar.grid.sun', 'plugin.calendar.grid.mon', 'plugin.calendar.grid.tue',
  'plugin.calendar.grid.wed', 'plugin.calendar.grid.thu', 'plugin.calendar.grid.fri', 'plugin.calendar.grid.sat'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_KEYS = ['plugin.calendar.month.january', 'plugin.calendar.month.february', 'plugin.calendar.month.march',
  'plugin.calendar.month.april', 'plugin.calendar.month.may', 'plugin.calendar.month.june',
  'plugin.calendar.month.july', 'plugin.calendar.month.august', 'plugin.calendar.month.september',
  'plugin.calendar.month.october', 'plugin.calendar.month.november', 'plugin.calendar.month.december'];
const VIEWS = ['month', 'week', 'day', 'agenda'];
const VIEW_KEY = 'calendar.view';
const HOUR_PX = 44;
const AGENDA_STEP = 60;
const DRAG_THRESHOLD = 5;
const LONG_PRESS_MS = 380;
const EXTRA_KEY = 'calendar.extras';
const EXTRA_COLORS = { tasks: '#10b981', birthdays: '#ec4899' };
const PALETTE = ['#3b82f6', '#ef4444', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#14b8a6', '#64748b'];

let tileEl = null;
let monthLabelEl = null;
let scrollEl = null;
let mainEl = null;          // the floor pane: hero + the current view
let viewEl = null;          // the current view's content
let nav = null;
let hero = null;
let detailHeadEl = null;
let detailMetaEl = null;
let detailEl = null;
let viewSwitch = null;
let lastRevealKey = '';
let shownTitleKey = '';
let resizeObs = null;
let compact = false;

let view = readView();
let selectedDate = M.isoDate(new Date());
let items = [];             // events plus the shown tasks and birthdays
let events = [];            // what /api/calendar/range answered
let extraItems = { tasks: [], birthdays: [] };
let extraAvail = { tasks: false, birthdays: false };
let extraShown = readExtraShown();
let calendars = [];
let accounts = [];
let loaded = { from: '', to: '' };
let agendaDays = AGENDA_STEP;
let loadSeq = 0;
let scrolledToMorning = false;

/* ── Small helpers ─────────────────────────────────────────── */

function readView() {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return VIEWS.includes(v) ? v : 'month';
  } catch (_) { return 'month'; }
}

function readExtraShown() {
  try {
    const v = JSON.parse(localStorage.getItem(EXTRA_KEY) || '{}');
    return { tasks: v.tasks !== false, birthdays: v.birthdays !== false };
  } catch (_) { return { tasks: true, birthdays: true }; }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function weekStart() { return M.weekStartDay(getLocale()); }
function today() { return M.isoDate(new Date()); }
function monthName(m) { return t(MONTH_KEYS[m], null, MONTHS[m]); }
function weekdayName(d) { return t(WEEKDAY_KEYS[d], null, WEEKDAYS[d]); }

function dayLabel(iso, { year = true } = {}) {
  const d = M.parseIso(iso);
  const base = `${weekdayName(d.getDay())} ${d.getDate()} ${monthName(d.getMonth())}`;
  return year ? `${base} ${d.getFullYear()}` : base;
}

function calendarOf(item) {
  if (M.isExtra(item)) return null;
  return calendars.find((c) => c.calendar_id === item.calendar_id) || null;
}

function colorOf(item) {
  return item.color || calendarOf(item)?.color || 'var(--accent)';
}

function calendarName(cal) {
  if (!cal) return '';
  if (cal.is_default && cal.name === 'Personal') return t('plugin.calendar.calendars.personal', null, 'Personal');
  return cal.name;
}

function writableCalendars() {
  return calendars.filter((c) => !c.read_only);
}

function fmtTime(item, day = item.date) {
  if (item.kind === 'task') return item.start_time || t('plugin.calendar.task.due', null, 'Due');
  if (item.all_day || !item.start_time) return t('plugin.calendar.event.allDay', null, 'All day');
  const last = M.endDateOf(item);
  if (day !== item.date && day !== last) return t('plugin.calendar.event.allDay', null, 'All day');
  if (item.date !== last) {
    if (day === item.date) return `${item.start_time} →`;
    return `→ ${item.end_time || ''}`;
  }
  if (item.end_time) return `${item.start_time}–${item.end_time}`;
  return item.start_time;
}

function reminderText(minutes) {
  const r = M.reminderLabel(minutes);
  if (r.key === 'atTime') return t('plugin.calendar.reminder.atTime', null, r.text);
  return tp(`plugin.calendar.reminder.${r.key}`, r.params.count, null, r.text);
}

function recurrenceText(rrule) {
  const s = M.ruleSummary(rrule);
  if (!s) return '';
  const unit = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }[s.freq];
  if (!unit) return t('plugin.calendar.repeat.custom', null, 'Custom');
  let text = s.interval > 1
    ? tp(`plugin.calendar.repeat.every.${unit}`, s.interval, null, `Every ${s.interval} ${unit}s`)
    : t(`plugin.calendar.repeat.${s.freq}`, null, s.freq);
  if (s.freq === 'weekly' && s.byday.length) {
    const names = s.byday.map((code) => weekdayName(M.WEEKDAY_CODES.indexOf(code.slice(-2)))).filter(Boolean);
    text += ` · ${names.join(', ')}`;
  }
  if (s.until) text += ` · ${t('plugin.calendar.repeat.untilShort', { date: dayLabel(s.until) }, 'until {date}')}`;
  else if (s.count) text += ` · ${tp('plugin.calendar.repeat.times', s.count, null, `${s.count} times`)}`;
  return text;
}

/** The days a view covers. */
function viewRange() {
  if (view === 'month') {
    const d = M.parseIso(selectedDate);
    const cells = M.monthGrid(d.getFullYear(), d.getMonth(), weekStart());
    return { from: cells[0], to: cells[cells.length - 1], days: cells };
  }
  if (view === 'week') {
    const n = compact ? 3 : 7;
    const from = compact ? selectedDate : M.startOfWeek(selectedDate, weekStart());
    const days = Array.from({ length: n }, (_, i) => M.addDays(from, i));
    return { from, to: days[days.length - 1], days };
  }
  if (view === 'day') return { from: selectedDate, to: selectedDate, days: [selectedDate] };
  const from = selectedDate < today() ? selectedDate : today();
  return { from, to: M.addDays(from, agendaDays - 1), days: [] };
}

function titleText() {
  const d = M.parseIso(selectedDate);
  if (view === 'month') return `${monthName(d.getMonth())} ${d.getFullYear()}`;
  if (view === 'day') return dayLabel(selectedDate);
  if (view === 'agenda') return t('plugin.calendar.view.agenda', null, 'Agenda');
  const { from, to } = viewRange();
  const a = M.parseIso(from);
  const b = M.parseIso(to);
  if (a.getMonth() === b.getMonth()) return `${a.getDate()}–${b.getDate()} ${monthName(a.getMonth())} ${a.getFullYear()}`;
  return `${a.getDate()} ${monthName(a.getMonth())}–${b.getDate()} ${monthName(b.getMonth())} ${b.getFullYear()}`;
}

function ensureStylesheet() {
  const id = 'calendar-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = new URL('./plugin.css', import.meta.url).href;
  document.head.appendChild(link);
}

/* ── API ────────────────────────────────────────────────────── */

async function api(path, opts = {}) {
  const res = await apiFetch(path, opts);
  return res?.data;
}

const send = (method, path, body) => api(path, { method, body: body == null ? undefined : JSON.stringify(body) });

async function loadCalendars() {
  const data = await api('/api/calendar/calendars');
  calendars = data?.calendars || [];
  accounts = data?.accounts || [];
}

/** Load what the current view shows and repaint. */
async function load() {
  const seq = ++loadSeq;
  const range = viewRange();
  const extras = loadExtras(range);
  try {
    const qs = new URLSearchParams({ from: range.from, to: range.to, limit: '3000' });
    const data = await api(`/api/calendar/range?${qs}`);
    if (seq !== loadSeq) return;
    events = data?.items || [];
    calendars = data?.calendars || calendars;
    loaded = { from: range.from, to: range.to };
  } catch (e) {
    if (seq !== loadSeq) return;
    toast(e.message || t('plugin.calendar.toast.loadFailed', null, 'Could not load events'), { type: 'error' });
  }
  const extra = await extras;
  if (seq !== loadSeq) return;
  extraItems = extra;
  items = M.mergeExtras(events, extraItems, extraShown);
  render();
}

/** Tasks and birthdays for a range, from the plugins that own them. Never
 *  throws and never toasts: a plugin that is missing, stopped or failing
 *  just contributes nothing. */
async function loadExtras({ from, to }) {
  const out = { tasks: [], birthdays: [] };
  let names = new Set();
  try {
    names = new Set((await refreshPluginCatalog()).map((p) => p?.name));
  } catch (_) { /* no catalog: no extras */ }
  extraAvail = { tasks: names.has('tasks'), birthdays: names.has('contacts') };
  const quiet = { authRedirect: false };
  const jobs = [];
  if (extraAvail.tasks && extraShown.tasks) {
    const r = M.clipRange(from, to, 366);
    jobs.push(apiFetch(`/api/tasks/due?${new URLSearchParams({ from: r.from, to: r.to })}`, quiet)
      .then((res) => { out.tasks = M.taskItems(res?.data?.tasks, EXTRA_COLORS.tasks); })
      .catch(() => {}));
  }
  if (extraAvail.birthdays && extraShown.birthdays) {
    const r = M.clipRange(from, to, 730);
    jobs.push(apiFetch(`/api/contacts/birthdays?${new URLSearchParams({ from: r.from, to: r.to })}`, quiet)
      .then((res) => { out.birthdays = M.birthdayItems(res?.data?.birthdays, EXTRA_COLORS.birthdays); })
      .catch(() => {}));
  }
  await Promise.all(jobs);
  return out;
}

/** Show or hide the Tasks / Birthdays pseudo-calendar. */
function setExtraShown(which, on) {
  extraShown = { ...extraShown, [which]: !!on };
  try { localStorage.setItem(EXTRA_KEY, JSON.stringify(extraShown)); } catch (_) { /* private mode */ }
  void load().then(() => { if (panel?.dlg.isOpen?.()) void refreshPanel(); });
}

/** Tick a task off (or back on) through the Tasks plugin. */
async function toggleTask(item) {
  const done = !item.completed;
  item.completed = done;
  render();
  try {
    await apiFetch(`/api/tasks/items/${encodeURIComponent(item.task_id)}/complete`, {
      method: 'POST',
      authRedirect: false,
      body: JSON.stringify({ done }),
    });
    // The Tasks window (and this one, below) refresh.
    window.dispatchEvent(new CustomEvent('tasks:changed', { detail: { task_id: item.task_id } }));
  } catch (_) {
    item.completed = !done;
    render();
    toast(t('plugin.calendar.toast.taskFailed', null, 'Could not update the task'), { type: 'error' });
  }
}

/** Open a task in Tasks or a birthday's contact in Contacts. */
function openExtra(item) {
  const detail = item.kind === 'task'
    ? { name: 'tasks', task_id: item.task_id }
    : { name: 'contacts', contact_id: item.contact_id };
  window.dispatchEvent(new CustomEvent('plugin:focus', { detail }));
}

/** The checkbox that ticks a task off. */
function taskCheck(item) {
  const box = controlButton();
  box.type = 'button';
  box.className = 'calendar-task-check';
  box.setAttribute('role', 'checkbox');
  box.setAttribute('aria-checked', String(!!item.completed));
  box.style.setProperty('--cal-color', colorOf(item));
  const label = item.completed
    ? t('plugin.calendar.task.markOpen', null, 'Mark as not done')
    : t('plugin.calendar.task.markDone', null, 'Mark as done');
  box.setAttribute('aria-label', label);
  box.title = label;
  box.appendChild(icon('ui/check', { size: 10 }));
  box.addEventListener('pointerdown', (e) => e.stopPropagation());
  box.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); void toggleTask(item); });
  return box;
}

/** A birthday's second line: the age reached, when the year is known. */
function birthdayText(item) {
  if (item.age == null) return t('plugin.calendar.birthday.label', null, 'Birthday');
  return t('plugin.calendar.birthday.turns', { age: item.age }, `Turns ${item.age}`);
}

/** Ask which occurrences a change applies to. Resolves 'this' |
 *  'following' | 'all', or null when cancelled. Non-recurring: 'all'. */
function askScope(item, { deleting = false } = {}) {
  if (!item?.recurring) return Promise.resolve('all');
  return new Promise((resolve) => {
    let choice = 'this';
    let done = false;
    const seg = segmented({
      label: t('plugin.calendar.scope.label', null, 'Apply to'),
      options: [
        { value: 'this', label: t('plugin.calendar.scope.this', null, 'This event') },
        { value: 'following', label: t('plugin.calendar.scope.following', null, 'This and following') },
        { value: 'all', label: t('plugin.calendar.scope.all', null, 'All events') },
      ],
      value: choice,
      onChange: (v) => { choice = v; },
    });
    seg.classList.add('calendar-scope');
    const actions = el('div', 'ui-row calendar-dialog-actions');
    const cancel = button({ icon: 'ui/close', label: t('plugin.calendar.dialog.cancel', null, 'Cancel'), variant: 'ghost', size: 'sm' });
    const okBtn = button({
      icon: deleting ? 'ui/trash' : 'ui/check',
      label: deleting ? t('plugin.calendar.detail.delete', null, 'Delete') : t('plugin.calendar.dialog.save', null, 'Save event'),
      variant: 'primary',
      size: 'sm',
    });
    actions.append(cancel, okBtn);
    const dlg = modal({
      title: deleting ? t('plugin.calendar.scope.deleteTitle', null, 'Delete recurring event') : t('plugin.calendar.scope.title', null, 'Change recurring event'),
      body: [seg, actions],
      removeOnClose: true,
      onClose: () => { if (!done) { done = true; resolve(null); } seg.destroy?.(); },
    });
    cancel.addEventListener('click', () => dlg.close());
    okBtn.addEventListener('click', () => { done = true; resolve(choice); dlg.close(); });
    dlg.open();
  });
}

/** Apply a patch to an occurrence (asks the scope for recurring ones). */
async function changeItem(item, patch, { quiet = false } = {}) {
  const scope = await askScope(item);
  if (!scope) { render(); return false; }
  try {
    await send('PUT', `/api/calendar/events/${encodeURIComponent(item.event_id)}`, {
      ...patch, scope, occurrence_date: item.occurrence_date,
    });
    await load();
    if (!quiet) toast(t('plugin.calendar.toast.updated', null, 'Event updated'), { type: 'info' });
    return true;
  } catch (e) {
    toast(e.message || t('plugin.calendar.toast.saveFailed', null, 'Could not save event'), { type: 'error' });
    render();
    return false;
  }
}

async function deleteItem(item) {
  let scope = 'all';
  if (item.recurring) {
    scope = await askScope(item, { deleting: true });
    if (!scope) return false;
  } else if (!await confirmDialog(t('plugin.calendar.confirm.deleteEvent', { title: item.title }, 'Delete "{title}"?'))) {
    return false;
  }
  try {
    const qs = new URLSearchParams({ scope, occurrence_date: item.occurrence_date || item.date });
    await api(`/api/calendar/events/${encodeURIComponent(item.event_id)}?${qs}`, { method: 'DELETE' });
    await load();
    toast(t('plugin.calendar.toast.deleted', null, 'Event deleted'), { type: 'info' });
    return true;
  } catch (e) {
    toast(e.message || t('plugin.calendar.toast.deleteFailed', null, 'Could not delete event'), { type: 'error' });
    return false;
  }
}

/* ── Rendering: shared ─────────────────────────────────────── */

function render() {
  if (!tileEl) return;
  tileEl.dataset.view = view;
  viewSwitch?.setValue?.(view, { silent: true });
  if (monthLabelEl) monthLabelEl.textContent = titleText();
  renderHero();
  if (!viewEl) return;
  viewEl.textContent = '';
  if (view === 'month') renderMonth();
  else if (view === 'agenda') renderAgenda();
  else renderTimeGrid();
  renderDetail();
  updateGlow();
}

function renderHero() {
  if (!hero) return;
  const d = M.parseIso(selectedDate);
  const key = `${view}:${d.getFullYear()}-${d.getMonth()}`;
  const title = view === 'agenda' ? t('plugin.calendar.view.agenda', null, 'Agenda') : monthName(d.getMonth());
  hero.setTitle(title, { decode: !!shownTitleKey && shownTitleKey !== key });
  shownTitleKey = key;
  const inRange = view === 'month'
    ? events.filter((it) => it.date <= M.addDays(`${d.getFullYear()}-${M.pad(d.getMonth() + 1)}-01`, 40)
      && M.endDateOf(it) >= `${d.getFullYear()}-${M.pad(d.getMonth() + 1)}-01`).length
    : events.length;
  hero.setMeta([String(d.getFullYear()), tp('plugin.calendar.count.events', inRange)]);
}

/** Ambient glow from theme tokens, placed by the selected day. */
function updateGlow() {
  const d = M.parseIso(selectedDate);
  const load = Math.min(M.itemsOn(items, selectedDate).length / 4, 1);
  const a = `color-mix(in srgb, var(--accent) ${Math.round(70 + load * 30)}%, transparent)`;
  const b = `color-mix(in srgb, var(--accent-2) ${Math.round(60 + load * 40)}%, transparent)`;
  const x = Math.round(((d.getDate() - 1) / 30) * 80 + 10);
  setTileGlow(tileEl, glowGradient(a, b, { x, y: 0, x2: 100 - x, y2: 100 }));
}

function selectDate(date, { open = false } = {}) {
  const before = viewRange();
  selectedDate = date;
  const after = viewRange();
  if (after.from < loaded.from || after.to > loaded.to || before.from !== after.from) void load();
  else render();
  if (open && view === 'month') nav?.show('day');
}

function step(delta) {
  const d = M.parseIso(selectedDate);
  if (view === 'month') {
    const target = new Date(d.getFullYear(), d.getMonth() + delta, 1);
    const dim = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
    target.setDate(Math.min(d.getDate(), dim));
    selectedDate = M.isoDate(target);
  } else if (view === 'week') {
    selectedDate = M.addDays(selectedDate, delta * (compact ? 3 : 7));
  } else if (view === 'day') {
    selectedDate = M.addDays(selectedDate, delta);
  } else {
    selectedDate = M.addDays(selectedDate, delta * 30);
  }
  void load();
}

function gotoToday() {
  selectedDate = today();
  scrolledToMorning = false;
  void load();
}

function setView(next) {
  if (!VIEWS.includes(next) || next === view) return;
  view = next;
  try { localStorage.setItem(VIEW_KEY, view); } catch (_) { /* private mode */ }
  agendaDays = AGENDA_STEP;
  scrolledToMorning = false;
  nav?.reset?.();
  void load();
}

/** A coloured dot line for an item (month cells, lists). */
function chipFor(item, day) {
  const node = el('span', 'calendar-chip');
  node.title = item.title;
  node.style.setProperty('--cal-color', colorOf(item));
  if (item.kind) node.classList.add(`is-${item.kind}`);
  if (item.completed) node.classList.add('is-done');
  if (item.date !== M.endDateOf(item)) {
    node.classList.add('is-span');
    if (day !== item.date) node.classList.add('is-continued');
    if (day !== M.endDateOf(item)) node.classList.add('continues');
  }
  const dot = el('span', 'calendar-chip-dot');
  dot.setAttribute('aria-hidden', 'true');
  const label = el('span', 'calendar-chip-label', item.title);
  node.append(dot, label);
  return node;
}

/* ── Month ─────────────────────────────────────────────────── */

function renderMonth() {
  const d = M.parseIso(selectedDate);
  const ws = weekStart();
  const head = el('div', 'calendar-weekdays');
  for (const wd of M.weekdayOrder(ws)) head.appendChild(el('div', 'calendar-weekday', weekdayName(wd)));
  const grid = el('div', 'calendar-grid');
  const cells = M.monthGrid(d.getFullYear(), d.getMonth(), ws);
  const todayIso = today();
  for (const date of cells) {
    const cd = M.parseIso(date);
    const cell = controlButton();
    cell.type = 'button';
    cell.className = 'calendar-day';
    cell.dataset.date = date;
    if (cd.getMonth() !== d.getMonth()) cell.classList.add('is-other');
    const num = el('span', 'calendar-day-num', String(cd.getDate()));
    cell.appendChild(num);
    const dayItems = M.sortItems(M.itemsOn(items, date));
    const shown = dayItems.slice(0, 3);
    if (shown.length) {
      const wrap = el('span', 'calendar-day-chips');
      for (const item of shown) {
        const c = chipFor(item, date);
        wireMonthDrag(c, item, date);
        wrap.appendChild(c);
      }
      if (dayItems.length > shown.length) wrap.appendChild(el('span', 'calendar-chip-more', `+${dayItems.length - shown.length}`));
      cell.appendChild(wrap);
    }
    cell.setAttribute('aria-label', `${dayLabel(date)} · ${tp('plugin.calendar.count.events', dayItems.length)}`);
    if (date === todayIso) cell.classList.add('is-today');
    if (date === selectedDate) cell.classList.add('is-selected');
    cell.addEventListener('click', () => selectDate(date, { open: true }));
    cell.addEventListener('dblclick', () => openNew({ date }));
    grid.appendChild(cell);
  }
  viewEl.append(head, grid);
}

/** Drag a month chip onto another day. A plain click selects the day; on
 *  touch the drag starts after a long press. */
function wireMonthDrag(node, item, day) {
  if (M.isExtra(item) || calendarOf(item)?.read_only) return;
  node.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let ghost = null;
    let armed = e.pointerType !== 'touch';
    const timer = e.pointerType === 'touch' ? setTimeout(() => { armed = true; begin(); }, LONG_PRESS_MS) : null;
    const target = (x, y) => document.elementFromPoint(x, y)?.closest?.('.calendar-day[data-date]');
    const begin = () => {
      if (ghost) return;
      ghost = chipFor(item, day);
      ghost.classList.add('calendar-drag-ghost');
      document.body.appendChild(ghost);
      node.classList.add('is-dragging');
      try { node.setPointerCapture(e.pointerId); } catch (_) { /* gone */ }
    };
    const move = (ev) => {
      const far = Math.hypot(ev.clientX - startX, ev.clientY - startY) > DRAG_THRESHOLD;
      if (!ghost && far) {
        if (!armed) { cleanup(); return; }
        begin();
      }
      if (!ghost) return;
      ev.preventDefault();
      ghost.style.left = `${ev.clientX + 8}px`;
      ghost.style.top = `${ev.clientY + 8}px`;
      tileEl?.querySelectorAll('.calendar-day.is-drop').forEach((c) => c.classList.remove('is-drop'));
      target(ev.clientX, ev.clientY)?.classList.add('is-drop');
    };
    const up = (ev) => {
      const dragging = !!ghost;
      const cell = dragging ? target(ev.clientX, ev.clientY) : null;
      cleanup();
      if (!dragging) return;
      ev.preventDefault();
      ev.stopPropagation();
      // The click that follows a drag must not select the source day.
      node.closest('.calendar-day')?.addEventListener('click', (c) => c.stopPropagation(), { capture: true, once: true });
      const dest = cell?.dataset.date;
      if (dest && dest !== day) {
        const shift = M.daysBetween(day, dest);
        void changeItem(item, M.moveToDay(item, M.addDays(item.date, shift)));
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      ghost?.remove();
      node.classList.remove('is-dragging');
      tileEl?.querySelectorAll('.calendar-day.is-drop').forEach((c) => c.classList.remove('is-drop'));
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cleanup);
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cleanup);
  });
}

/* ── Day detail (month view) ───────────────────────────────── */

/** A task or birthday in the day detail and the agenda. */
function extraRow(item, day) {
  const time = el('span', 'calendar-detail-time', fmtTime(item, day));
  const sub = item.kind === 'task' ? item.list_name : birthdayText(item);
  const row = hairlineRow({ lead: time, title: item.title, sub, onClick: () => openExtra(item) });
  row.classList.add('calendar-detail-item', `is-${item.kind}`);
  if (item.completed) row.classList.add('is-done');
  row.style.setProperty('--cal-color', colorOf(item));
  const title = row.querySelector('.ui-hairline-title');
  if (item.kind === 'task') {
    title?.prepend(taskCheck(item));
  } else {
    const mark = icon('ui/user', { size: 12 });
    mark.classList.add('calendar-repeat-mark');
    mark.setAttribute('aria-label', t('plugin.calendar.birthday.label', null, 'Birthday'));
    title?.prepend(mark);
  }
  return row;
}

function eventRow(item, day) {
  if (M.isExtra(item)) return extraRow(item, day);
  const time = el('span', 'calendar-detail-time', fmtTime(item, day));
  const actions = el('div', 'calendar-detail-actions');
  const readOnly = !!calendarOf(item)?.read_only;
  if (!readOnly) {
    actions.append(
      toolButton('ui/pencil', t('plugin.calendar.detail.edit', null, 'Edit'), (e) => { e.stopPropagation(); openEdit(item); }),
      toolButton('ui/trash', t('plugin.calendar.detail.delete', null, 'Delete'), (e) => { e.stopPropagation(); void deleteItem(item); }, { danger: true }),
    );
  }
  const sub = [item.description, item.recurring ? recurrenceText(item.rrule) : ''].filter(Boolean).join(' · ');
  const row = hairlineRow({ lead: time, title: item.title, sub, meta: item.location || '', trail: actions, onClick: () => openEdit(item) });
  row.classList.add('calendar-detail-item');
  row.style.setProperty('--cal-color', colorOf(item));
  if (item.recurring) {
    const mark = icon('ui/loop', { size: 12 });
    mark.classList.add('calendar-repeat-mark');
    mark.setAttribute('aria-label', t('plugin.calendar.event.recurring', null, 'Repeats'));
    row.querySelector('.ui-hairline-title')?.prepend(mark);
  }
  return row;
}

function renderDetail() {
  if (!detailEl || !detailHeadEl) return;
  const dayItems = M.sortItems(M.itemsOn(items, selectedDate));
  detailHeadEl.textContent = dayLabel(selectedDate);
  detailMetaEl?.set([tp('plugin.calendar.count.events', dayItems.length)]);
  detailEl.textContent = '';
  if (!dayItems.length) {
    detailEl.appendChild(emptyState({
      title: t('plugin.calendar.empty.noEvents', null, 'No events'),
      body: t('plugin.calendar.empty.noEventsBody', null, 'Nothing scheduled. Add an event or ask the AI to schedule one.'),
    }));
    return;
  }
  const list = hairlineList('calendar-detail-rows');
  for (const item of dayItems) list.appendChild(eventRow(item, selectedDate));
  detailEl.appendChild(list);
  const key = `${selectedDate}|${dayItems.map((i) => `${i.event_id}@${i.occurrence_date}`).join(',')}`;
  if (key !== lastRevealKey) {
    lastRevealKey = key;
    void listReveal(list.children);
  }
}

/* ── Week / day time grid ──────────────────────────────────── */

function renderTimeGrid() {
  const { days } = viewRange();
  const todayIso = today();
  const tg = el('div', 'calendar-tg');
  tg.style.setProperty('--tg-days', String(days.length));
  tg.style.setProperty('--hour', `${HOUR_PX}px`);

  const head = el('div', 'calendar-tg-head');
  head.appendChild(el('div', 'calendar-tg-gutter'));
  for (const day of days) {
    const d = M.parseIso(day);
    const h = controlButton();
    h.type = 'button';
    h.className = 'calendar-tg-dayhead';
    if (day === todayIso) h.classList.add('is-today');
    if (day === selectedDate) h.classList.add('is-selected');
    h.append(el('span', 'calendar-tg-wd', weekdayName(d.getDay())), el('span', 'calendar-tg-num', String(d.getDate())));
    h.setAttribute('aria-label', dayLabel(day));
    h.addEventListener('click', () => {
      if (view === 'week') { selectedDate = day; setView('day'); } else selectDate(day);
    });
    head.appendChild(h);
  }
  tg.appendChild(head);

  // All-day strip: all-day and day-long events as bars across the days.
  const bars = M.stripBars(items, days);
  const strip = el('div', 'calendar-tg-strip');
  strip.appendChild(el('div', 'calendar-tg-gutter calendar-tg-allday', t('plugin.calendar.event.allDay', null, 'All day')));
  const lanes = el('div', 'calendar-tg-lanes');
  lanes.style.setProperty('--tg-lanes', String(Math.max(1, ...bars.map((b) => b.lane + 1))));
  for (const bar of bars) {
    if (M.isExtra(bar.item)) { lanes.appendChild(extraBar(bar)); continue; }
    const b = controlButton();
    b.type = 'button';
    b.className = 'calendar-tg-bar';
    b.style.gridColumn = `${bar.first + 1} / ${bar.last + 2}`;
    b.style.gridRow = String(bar.lane + 1);
    b.style.setProperty('--cal-color', colorOf(bar.item));
    b.textContent = bar.item.title;
    b.title = `${bar.item.title} · ${fmtTime(bar.item)}`;
    b.addEventListener('click', () => openEdit(bar.item));
    lanes.appendChild(b);
  }
  lanes.addEventListener('dblclick', (e) => {
    if (e.target !== lanes) return;
    const rect = lanes.getBoundingClientRect();
    const idx = Math.max(0, Math.min(days.length - 1, Math.floor(((e.clientX - rect.left) / rect.width) * days.length)));
    openNew({ date: days[idx], allDay: true });
  });
  strip.appendChild(lanes);
  tg.appendChild(strip);

  const body = el('div', 'calendar-tg-body');
  const grid = el('div', 'calendar-tg-grid');
  const gutter = el('div', 'calendar-tg-gutter calendar-tg-hours');
  for (let h = 1; h < 24; h++) {
    const lab = el('span', 'calendar-tg-hour', `${M.pad(h)}:00`);
    lab.style.top = `${h * HOUR_PX}px`;
    gutter.appendChild(lab);
  }
  grid.appendChild(gutter);
  const segs = M.timedSegments(items, days);
  const cols = days.map((day, i) => {
    const col = el('div', 'calendar-tg-col');
    col.dataset.date = day;
    if (day === todayIso) col.classList.add('is-today');
    for (const seg of M.layoutColumns(segs.filter((s) => s.dayIndex === i))) col.appendChild(segmentEl(seg, days, grid));
    if (day === todayIso) {
      const now = new Date();
      const line = el('div', 'calendar-tg-now');
      line.style.top = `${((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_PX}px`;
      col.appendChild(line);
    }
    wireSlotCreate(col, day);
    grid.appendChild(col);
    return col;
  });
  void cols;
  body.appendChild(grid);
  tg.appendChild(body);
  viewEl.appendChild(tg);

  // Open on the working day (07:00), or keep the user's scroll.
  if (!scrolledToMorning) {
    scrolledToMorning = true;
    requestAnimationFrame(() => { body.scrollTop = 7 * HOUR_PX; });
  } else if (lastGridScroll != null) {
    body.scrollTop = lastGridScroll;
  }
  body.addEventListener('scroll', () => { lastGridScroll = body.scrollTop; }, { passive: true });
}
let lastGridScroll = null;

function minutesAt(col, clientY) {
  const rect = col.getBoundingClientRect();
  return ((clientY - rect.top) / HOUR_PX) * 60;
}

/** Click (or tap) an empty slot: a new event there, one hour long. */
function wireSlotCreate(col, day) {
  col.addEventListener('click', (e) => {
    if (e.target !== col) return;
    const start = Math.max(0, Math.min(M.DAY_MINUTES - 60, M.snapMinutes(minutesAt(col, e.clientY) - 15, 30)));
    openNew({ date: day, start: M.hhmm(start), end: M.hhmm(start + 60) });
  });
}

/** One event block on the time grid, with drag-to-move and an edge to
 *  resize (pointer; on touch after a long press). */
function segmentEl(seg, days, grid) {
  const { item } = seg;
  if (M.isExtra(item)) return extraSegment(seg);
  const node = controlButton();
  node.type = 'button';
  node.className = 'calendar-tg-event';
  node.style.top = `${(seg.start / 60) * HOUR_PX}px`;
  node.style.height = `${Math.max(18, ((seg.end - seg.start) / 60) * HOUR_PX - 2)}px`;
  node.style.left = `calc(${(seg.col / seg.cols) * 100}% + 1px)`;
  node.style.width = `calc(${100 / seg.cols}% - 3px)`;
  node.style.setProperty('--cal-color', colorOf(item));
  if (seg.end - seg.start < 45) node.classList.add('is-short');
  node.append(el('span', 'calendar-tg-title', item.title), el('span', 'calendar-tg-time', fmtTime(item, seg.day)));
  if (item.location) node.appendChild(el('span', 'calendar-tg-loc', item.location));
  node.title = `${item.title} · ${fmtTime(item, seg.day)}`;
  const readOnly = !!calendarOf(item)?.read_only;
  const lastDay = seg.day === M.endDateOf(item);
  let handle = null;
  if (!readOnly && lastDay) {
    handle = el('span', 'calendar-tg-resize');
    handle.setAttribute('aria-hidden', 'true');
    node.appendChild(handle);
  }
  let suppressClick = false;
  node.addEventListener('click', (e) => {
    e.stopPropagation();
    if (suppressClick) { suppressClick = false; return; }
    openEdit(item);
  });
  if (readOnly) return node;

  node.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const resizing = handle && (e.target === handle);
    const startX = e.clientX;
    const startY = e.clientY;
    const grabOffset = minutesAt(node, e.clientY) ;
    let active = false;
    let armed = e.pointerType !== 'touch';
    let pending = null;
    const timer = e.pointerType === 'touch' ? setTimeout(() => { armed = true; start(); }, LONG_PRESS_MS) : null;
    const start = () => {
      if (active) return;
      active = true;
      node.classList.add('is-dragging');
      try { node.setPointerCapture(e.pointerId); } catch (_) { /* gone */ }
    };
    const colAt = (x) => {
      const colsEls = [...grid.querySelectorAll('.calendar-tg-col')];
      return colsEls.find((c) => { const r = c.getBoundingClientRect(); return x >= r.left && x < r.right; }) || null;
    };
    const move = (ev) => {
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) <= DRAG_THRESHOLD) return;
        if (!armed) { cleanup(); return; }
        start();
      }
      ev.preventDefault();
      const col = colAt(ev.clientX) || node.parentElement;
      if (resizing) {
        const end = minutesAt(node.parentElement, ev.clientY);
        const patch = M.resizeTo(item, end);
        const endMin = M.minutesOf(patch.end_time);
        node.style.height = `${Math.max(18, ((endMin - seg.start) / 60) * HOUR_PX - 2)}px`;
        node.querySelector('.calendar-tg-time').textContent = `${item.start_time}–${patch.end_time}`;
        pending = patch;
      } else {
        const minutes = minutesAt(col, ev.clientY) - grabOffset;
        const patch = M.moveToTime(item, col.dataset.date, minutes);
        if (col !== node.parentElement) col.appendChild(node);
        node.style.left = '1px';
        node.style.width = 'calc(100% - 3px)';
        node.style.top = `${(M.minutesOf(patch.start_time) / 60) * HOUR_PX}px`;
        node.querySelector('.calendar-tg-time').textContent = `${patch.start_time}–${patch.end_time}`;
        pending = patch;
      }
    };
    const up = (ev) => {
      const was = active;
      cleanup();
      if (!was) return;
      ev.preventDefault();
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 400);
      if (pending) void changeItem(item, pending);
      else render();
    };
    const cleanup = () => {
      clearTimeout(timer);
      node.classList.remove('is-dragging');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
    };
    const cancel = () => { const was = active; cleanup(); if (was) render(); };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  });
  return node;
}

/** A task or birthday on the all-day strip: a tick (tasks) and a title that
 *  opens it in its own window. */
function extraBar(bar) {
  const { item } = bar;
  const wrap = el('div', `calendar-tg-bar calendar-tg-extra is-${item.kind}`);
  if (item.completed) wrap.classList.add('is-done');
  wrap.style.gridColumn = `${bar.first + 1} / ${bar.last + 2}`;
  wrap.style.gridRow = String(bar.lane + 1);
  wrap.style.setProperty('--cal-color', colorOf(item));
  if (item.kind === 'task') wrap.appendChild(taskCheck(item));
  const open = controlButton();
  open.type = 'button';
  open.className = 'calendar-tg-extra-open';
  open.textContent = item.kind === 'birthday' && item.age != null ? `${item.title} · ${item.age}` : item.title;
  open.title = item.kind === 'task' ? item.title : `${item.title} · ${birthdayText(item)}`;
  open.addEventListener('click', () => openExtra(item));
  wrap.appendChild(open);
  return wrap;
}

/** A timed task on the time grid: not draggable; its tick and title. */
function extraSegment(seg) {
  const { item } = seg;
  const node = el('div', `calendar-tg-event calendar-tg-extra is-${item.kind} is-short`);
  if (item.completed) node.classList.add('is-done');
  node.style.top = `${(seg.start / 60) * HOUR_PX}px`;
  node.style.height = `${Math.max(18, ((seg.end - seg.start) / 60) * HOUR_PX - 2)}px`;
  node.style.left = `calc(${(seg.col / seg.cols) * 100}% + 1px)`;
  node.style.width = `calc(${100 / seg.cols}% - 3px)`;
  node.style.setProperty('--cal-color', colorOf(item));
  if (item.kind === 'task') node.appendChild(taskCheck(item));
  const open = controlButton();
  open.type = 'button';
  open.className = 'calendar-tg-extra-open';
  open.append(el('span', 'calendar-tg-title', item.title), el('span', 'calendar-tg-time', fmtTime(item, seg.day)));
  open.title = `${item.title} · ${fmtTime(item, seg.day)}`;
  open.addEventListener('click', (e) => { e.stopPropagation(); openExtra(item); });
  node.appendChild(open);
  return node;
}

/* ── Agenda ────────────────────────────────────────────────── */

function renderAgenda() {
  const { from, to } = viewRange();
  const groups = M.agendaDays(items, from, to);
  const wrap = el('div', 'calendar-agenda');
  if (!groups.length) {
    wrap.appendChild(emptyState({
      title: t('plugin.calendar.empty.noUpcoming', null, 'Nothing coming up'),
      body: t('plugin.calendar.empty.noEventsBody', null, 'Nothing scheduled. Add an event or ask the AI to schedule one.'),
    }));
  }
  const todayIso = today();
  for (const g of groups) {
    const head = el('div', 'calendar-agenda-day');
    const label = g.day === todayIso
      ? t('plugin.calendar.toolbar.today', null, 'Today')
      : g.day === M.addDays(todayIso, 1) ? t('plugin.calendar.agenda.tomorrow', null, 'Tomorrow') : dayLabel(g.day, { year: false });
    head.append(el('span', 'calendar-agenda-date', label), metaLine([g.day === todayIso || g.day === M.addDays(todayIso, 1) ? dayLabel(g.day, { year: false }) : String(M.parseIso(g.day).getFullYear()), tp('plugin.calendar.count.events', g.items.length)]));
    if (g.day === todayIso) head.classList.add('is-today');
    wrap.appendChild(head);
    const list = hairlineList('calendar-detail-rows');
    for (const item of g.items) list.appendChild(eventRow(item, g.day));
    wrap.appendChild(list);
  }
  const more = el('div', 'calendar-agenda-more');
  more.appendChild(toolButton('ui/chevron-down', t('plugin.calendar.agenda.more', null, 'Show more days'), () => {
    agendaDays += AGENDA_STEP;
    void load();
  }));
  wrap.appendChild(more);
  viewEl.appendChild(wrap);
}

/* ── Event editor ──────────────────────────────────────────── */

let editor = null;

function buildEditor() {
  const f = {};
  f.title = input({ placeholder: t('plugin.calendar.dialog.titlePlaceholder', null, 'e.g. Team standup'), maxlength: 200 });
  f.calendar = select({ label: t('plugin.calendar.dialog.calendarField', null, 'Calendar'), options: [] });
  f.allDay = toggleRow({ label: t('plugin.calendar.event.allDay', null, 'All day'), onChange: () => syncEditor() });
  f.date = input({ type: 'date' });
  f.start = input({ type: 'time' });
  f.endDate = input({ type: 'date' });
  f.end = input({ type: 'time' });
  const startRow = el('div', 'calendar-form-pair');
  startRow.append(f.date, f.start);
  const endRow = el('div', 'calendar-form-pair');
  endRow.append(f.endDate, f.end);

  // Recurrence.
  f.repeat = select({
    label: t('plugin.calendar.dialog.repeatField', null, 'Repeat'),
    options: repeatOptions(false),
  });
  f.interval = input({ type: 'number', min: 1, max: 999, value: '1' });
  f.intervalUnit = el('span', 'calendar-form-unit');
  const intervalRow = el('div', 'calendar-form-inline');
  intervalRow.append(el('span', 'calendar-form-unit', t('plugin.calendar.repeat.everyLabel', null, 'Every')), f.interval, f.intervalUnit);
  f.weekdays = el('div', 'calendar-weekday-chips');
  f.weekdayChips = M.WEEKDAY_CODES.map((code, i) => {
    const c = chip({ label: weekdayName(i), onClick: () => c.setActive(c.getAttribute('aria-pressed') !== 'true') });
    c.dataset.code = code;
    return c;
  });
  for (const wd of M.weekdayOrder(weekStart())) f.weekdays.appendChild(f.weekdayChips[wd]);
  f.monthMode = select({ label: t('plugin.calendar.repeat.monthMode', null, 'Monthly on'), options: [] });
  f.ends = select({
    label: t('plugin.calendar.repeat.ends', null, 'Ends'),
    options: [
      { value: 'never', label: t('plugin.calendar.repeat.never', null, 'Never') },
      { value: 'until', label: t('plugin.calendar.repeat.onDate', null, 'On a date') },
      { value: 'count', label: t('plugin.calendar.repeat.afterCount', null, 'After a number of times') },
    ],
  });
  f.until = input({ type: 'date' });
  f.count = input({ type: 'number', min: 1, max: 999, value: '10' });
  f.repeatBox = el('div', 'calendar-repeat-box');
  f.untilField = field({ label: t('plugin.calendar.repeat.untilField', null, 'Last date'), control: f.until });
  f.countField = field({ label: t('plugin.calendar.repeat.countField', null, 'Occurrences'), control: f.count });
  f.weekdaysField = field({ label: t('plugin.calendar.repeat.onDays', null, 'On'), control: f.weekdays });
  f.monthField = field({ label: t('plugin.calendar.repeat.monthMode', null, 'Monthly on'), control: f.monthMode });
  f.repeatBox.append(intervalRow, f.weekdaysField, f.monthField,
    field({ label: t('plugin.calendar.repeat.ends', null, 'Ends'), control: f.ends }), f.untilField, f.countField);

  // Reminders.
  f.reminders = [];
  f.reminderList = el('div', 'calendar-reminder-chips');
  f.reminderAdd = select({
    label: t('plugin.calendar.reminder.add', null, 'Add reminder'),
    options: [],
  });
  f.customValue = input({ type: 'number', min: 0, max: 999, value: '' });
  f.customValue.setAttribute('aria-label', t('plugin.calendar.reminder.amount', null, 'Amount'));
  f.customUnit = select({
    label: t('plugin.calendar.reminder.unit', null, 'Unit'),
    options: [
      { value: 'minutes', label: t('plugin.calendar.reminder.unitMinutes', null, 'minutes before') },
      { value: 'hours', label: t('plugin.calendar.reminder.unitHours', null, 'hours before') },
      { value: 'days', label: t('plugin.calendar.reminder.unitDays', null, 'days before') },
      { value: 'weeks', label: t('plugin.calendar.reminder.unitWeeks', null, 'weeks before') },
    ],
  });
  const customRow = el('div', 'calendar-form-inline');
  customRow.append(f.customValue, f.customUnit, toolButton('ui/plus', t('plugin.calendar.reminder.add', null, 'Add reminder'), () => {
    const raw = f.customValue.value.trim();
    if (raw === '') return;
    addReminder(M.reminderMinutes(raw, f.customUnit.select.value));
    f.customValue.value = '';
  }));
  f.reminderAdd.select.addEventListener('change', () => {
    const v = f.reminderAdd.select.value;
    if (v !== '') addReminder(Number(v));
    f.reminderAdd.select.value = '';
  });
  const reminderBox = el('div', 'calendar-reminder-box');
  reminderBox.append(f.reminderList, f.reminderAdd, customRow);

  f.location = input({ placeholder: t('plugin.calendar.dialog.locationPlaceholder', null, 'Location (optional)'), maxlength: 500 });
  f.notes = textarea({ placeholder: t('plugin.calendar.dialog.notesPlaceholder', null, 'Notes (optional)'), rows: 3 });

  const actions = el('div', 'ui-row calendar-dialog-actions');
  f.deleteBtn = toolButton('ui/trash', t('plugin.calendar.detail.delete', null, 'Delete'), () => void deleteFromEditor(), { danger: true });
  f.exportBtn = toolButton('ui/download', t('plugin.calendar.dialog.export', null, 'Export as .ics'), () => void exportEvent(editor.item));
  const spacer = el('span', 'calendar-spacer');
  const cancel = button({ icon: 'ui/close', label: t('plugin.calendar.dialog.cancel', null, 'Cancel'), variant: 'ghost', size: 'sm' });
  f.saveBtn = button({ icon: 'ui/check', label: t('plugin.calendar.dialog.save', null, 'Save event'), variant: 'primary', size: 'sm' });
  actions.append(f.deleteBtn, f.exportBtn, spacer, cancel, f.saveBtn);

  f.startField = field({ label: t('plugin.calendar.dialog.startField', null, 'Starts'), control: startRow });
  f.endField = field({ label: t('plugin.calendar.dialog.endField', null, 'Ends'), control: endRow });
  const dlg = modal({
    title: t('plugin.calendar.dialog.title', null, 'Event'),
    wide: true,
    body: [
      field({ label: t('plugin.calendar.dialog.titleField', null, 'Title'), control: f.title }),
      field({ label: t('plugin.calendar.dialog.calendarField', null, 'Calendar'), control: f.calendar }),
      f.allDay,
      f.startField,
      f.endField,
      field({ label: t('plugin.calendar.dialog.repeatField', null, 'Repeat'), control: f.repeat }),
      f.repeatBox,
      field({ label: t('plugin.calendar.dialog.remindersField', null, 'Reminders'), control: reminderBox }),
      field({ label: t('plugin.calendar.dialog.locationField', null, 'Location'), control: f.location }),
      field({ label: t('plugin.calendar.dialog.notesField', null, 'Notes'), control: f.notes }),
      actions,
    ],
  });
  dlg.card.classList.add('calendar-editor');
  cancel.addEventListener('click', () => dlg.close());
  f.saveBtn.addEventListener('click', () => void saveEditor());
  f.interval.addEventListener('input', () => syncEditor());
  f.repeat.select.addEventListener('change', () => syncEditor());
  f.ends.select.addEventListener('change', () => syncEditor());
  f.date.addEventListener('change', () => {
    // Keep the length when the start moves.
    if (editor?.span != null && f.date.value) f.endDate.value = M.addDays(f.date.value, editor.span);
    refreshMonthModes();
    syncEditor();
  });
  f.endDate.addEventListener('change', () => {
    if (f.date.value && f.endDate.value) editor.span = Math.max(0, M.daysBetween(f.date.value, f.endDate.value));
  });
  f.start.addEventListener('change', () => {
    const s = M.minutesOf(f.start.value);
    const e = M.minutesOf(f.end.value);
    if (s != null && editor?.duration != null) {
      const endAbs = s + editor.duration;
      f.end.value = M.hhmm(endAbs % M.DAY_MINUTES);
      f.endDate.value = M.addDays(f.date.value, Math.floor(endAbs / M.DAY_MINUTES));
    } else if (s != null && e == null) {
      f.end.value = M.hhmm(Math.min(s + 60, M.DAY_MINUTES - 1));
    }
  });
  f.end.addEventListener('change', () => {
    const s = M.minutesOf(f.start.value);
    const e = M.minutesOf(f.end.value);
    if (s != null && e != null) editor.duration = M.daysBetween(f.date.value, f.endDate.value || f.date.value) * M.DAY_MINUTES + e - s;
  });
  return { dlg, f, item: null, span: 0, duration: 60 };
}

function repeatOptions(withCustom) {
  const opts = [
    { value: 'none', label: t('plugin.calendar.repeat.none', null, 'Does not repeat') },
    { value: 'daily', label: t('plugin.calendar.repeat.daily', null, 'Every day') },
    { value: 'weekly', label: t('plugin.calendar.repeat.weekly', null, 'Every week') },
    { value: 'monthly', label: t('plugin.calendar.repeat.monthly', null, 'Every month') },
    { value: 'yearly', label: t('plugin.calendar.repeat.yearly', null, 'Every year') },
  ];
  if (withCustom) opts.push({ value: 'custom', label: t('plugin.calendar.repeat.custom', null, 'Custom') });
  return opts;
}

function refreshMonthModes() {
  const { f } = editor;
  const date = f.date.value || selectedDate;
  const d = M.parseIso(date);
  const nth = M.nthWeekday(date);
  const current = f.monthMode.select.value || 'day';
  f.monthMode.setOptions([
    { value: 'day', label: t('plugin.calendar.repeat.onDay', { day: d.getDate() }, 'Day {day}') },
    { value: 'weekday', label: nth === -1
      ? t('plugin.calendar.repeat.onLastWeekday', { weekday: weekdayName(d.getDay()) }, '{weekday} of the last week')
      : t('plugin.calendar.repeat.onWeekday', { n: nth, weekday: weekdayName(d.getDay()) }, '{weekday} of week {n}') },
  ]);
  f.monthMode.select.value = current;
}

function addReminder(minutes) {
  const { f } = editor;
  if (!f.reminders.includes(minutes)) f.reminders.push(minutes);
  f.reminders.sort((a, b) => a - b);
  renderReminders();
}

function renderReminders() {
  const { f } = editor;
  f.reminderList.textContent = '';
  if (!f.reminders.length) {
    f.reminderList.appendChild(el('span', 'calendar-form-muted', t('plugin.calendar.reminder.none', null, 'No reminders')));
  }
  for (const m of f.reminders) {
    const c = el('span', 'calendar-reminder-chip');
    c.appendChild(el('span', '', reminderText(m)));
    c.appendChild(toolButton('ui/close', t('plugin.calendar.reminder.remove', null, 'Remove reminder'), () => {
      f.reminders = f.reminders.filter((x) => x !== m);
      renderReminders();
    }));
    f.reminderList.appendChild(c);
  }
  f.reminderAdd.setOptions([
    { value: '', label: t('plugin.calendar.reminder.add', null, 'Add reminder') },
    ...M.REMINDER_PRESETS.filter((m) => !f.reminders.includes(m)).map((m) => ({ value: String(m), label: reminderText(m) })),
  ]);
  f.reminderAdd.select.value = '';
}

/** Show/hide the parts of the form that apply. */
function syncEditor() {
  const { f } = editor;
  const allDay = f.allDay.toggle.isChecked();
  f.start.hidden = allDay;
  f.end.hidden = allDay;
  const freq = f.repeat.select.value;
  const on = freq !== 'none' && freq !== 'custom';
  f.repeatBox.hidden = !on;
  const unit = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }[freq] || 'day';
  const n = Math.max(1, Number(f.interval.value) || 1);
  f.intervalUnit.textContent = tp(`plugin.calendar.repeat.unit.${unit}`, n, null, unit);
  f.weekdaysField.hidden = freq !== 'weekly';
  f.monthField.hidden = freq !== 'monthly';
  const ends = f.ends.select.value;
  f.untilField.hidden = ends !== 'until';
  f.countField.hidden = ends !== 'count';
}

function fillCalendarSelect(selectedId) {
  const { f } = editor;
  const list = writableCalendars();
  f.calendar.setOptions(list.map((c) => ({ value: c.calendar_id, label: calendarName(c) })));
  const def = list.find((c) => c.is_default) || list[0];
  f.calendar.select.value = selectedId && list.some((c) => c.calendar_id === selectedId) ? selectedId : (def?.calendar_id || '');
}

function fillRecurrence(rrule, date) {
  const { f } = editor;
  const form = M.formFromRule(rrule, date);
  editor.form = form;
  f.repeat.setOptions(repeatOptions(form.freq === 'custom'));
  f.repeat.select.value = form.freq;
  f.interval.value = String(form.interval);
  for (const c of f.weekdayChips) c.setActive(form.byday.includes(c.dataset.code));
  refreshMonthModes();
  f.monthMode.select.value = form.monthMode;
  f.ends.select.value = form.ends;
  f.until.value = form.until || '';
  f.count.value = String(form.count || 10);
}

function openNew({ date = selectedDate, start = '', end = '', allDay = false } = {}) {
  editor ||= buildEditor();
  const { f, dlg } = editor;
  editor.item = null;
  dlg.card.querySelector('h2').textContent = t('plugin.calendar.toolbar.newEvent', null, 'New event');
  f.title.value = '';
  fillCalendarSelect(null);
  f.allDay.toggle.setChecked(allDay, { silent: true });
  f.date.value = date;
  f.endDate.value = start && end && end < start ? M.addDays(date, 1) : date;
  f.start.value = start;
  f.end.value = end;
  editor.span = M.daysBetween(f.date.value, f.endDate.value);
  editor.duration = start && end ? M.daysBetween(f.date.value, f.endDate.value) * M.DAY_MINUTES + M.minutesOf(end) - M.minutesOf(start) : 60;
  fillRecurrence('', date);
  f.reminders = allDay ? [] : [10];
  renderReminders();
  f.location.value = '';
  f.notes.value = '';
  f.deleteBtn.hidden = true;
  f.exportBtn.hidden = true;
  syncEditor();
  dlg.open();
  setTimeout(() => f.title.focus(), 60);
}

function openEdit(item) {
  editor ||= buildEditor();
  const { f, dlg } = editor;
  editor.item = item;
  const readOnly = !!calendarOf(item)?.read_only;
  dlg.card.querySelector('h2').textContent = readOnly
    ? item.title
    : t('plugin.calendar.dialog.editTitle', null, 'Edit event');
  f.title.value = item.title || '';
  fillCalendarSelect(item.calendar_id);
  f.allDay.toggle.setChecked(!!item.all_day, { silent: true });
  f.date.value = item.date;
  f.endDate.value = M.endDateOf(item);
  f.start.value = item.start_time || '';
  f.end.value = item.end_time || '';
  editor.span = M.daysBetween(item.date, M.endDateOf(item));
  const s = M.minutesOf(item.start_time);
  const e = M.minutesOf(item.end_time);
  editor.duration = s != null && e != null ? editor.span * M.DAY_MINUTES + e - s : 60;
  // An edited occurrence keeps the series' rule for "following/all".
  fillRecurrence(item.rrule || '', item.date);
  f.repeat.select.disabled = !!item.exception;
  f.reminders = [...(item.reminders || [])];
  renderReminders();
  f.location.value = item.location || '';
  f.notes.value = item.description || '';
  f.deleteBtn.hidden = readOnly;
  f.exportBtn.hidden = false;
  f.saveBtn.hidden = readOnly;
  syncEditor();
  dlg.open();
}

function editorPayload() {
  const { f } = editor;
  const allDay = f.allDay.toggle.isChecked();
  const freq = f.repeat.select.value;
  const form = {
    ...(editor.form || {}),
    freq,
    interval: Number(f.interval.value) || 1,
    byday: f.weekdayChips.filter((c) => c.getAttribute('aria-pressed') === 'true').map((c) => c.dataset.code),
    monthMode: f.monthMode.select.value,
    ends: f.ends.select.value,
    until: f.until.value,
    count: Number(f.count.value) || 1,
  };
  return {
    title: f.title.value.trim(),
    calendar_id: f.calendar.select.value,
    all_day: allDay,
    date: f.date.value,
    end_date: f.endDate.value || f.date.value,
    start_time: allDay ? '' : f.start.value,
    end_time: allDay ? '' : f.end.value,
    rrule: M.ruleFromForm(form, f.date.value),
    reminders: f.reminders,
    location: f.location.value.trim(),
    description: f.notes.value.trim(),
  };
}

async function saveEditor() {
  const payload = editorPayload();
  if (!payload.title) { toast(t('plugin.calendar.toast.titleRequired', null, 'Title is required'), { type: 'error' }); return; }
  if (!payload.date) { toast(t('plugin.calendar.toast.dateRequired', null, 'Date is required'), { type: 'error' }); return; }
  if (payload.end_date < payload.date) { toast(t('plugin.calendar.toast.endBeforeStart', null, 'The event ends before it starts'), { type: 'error' }); return; }
  const item = editor.item;
  try {
    if (item) {
      const patch = { ...payload };
      // An occurrence edit leaves the rule alone unless it was changed.
      if (item.exception || patch.rrule === (item.rrule || '')) delete patch.rrule;
      if (patch.calendar_id === item.calendar_id) delete patch.calendar_id;
      editor.dlg.close();
      if (!await changeItem(item, patch, { quiet: true })) return;
      toast(t('plugin.calendar.toast.updated', null, 'Event updated'), { type: 'info' });
    } else {
      await send('POST', '/api/calendar/events', payload);
      editor.dlg.close();
      selectedDate = payload.date;
      await load();
      toast(t('plugin.calendar.toast.scheduled', null, 'Event scheduled'), { type: 'info' });
    }
  } catch (e) {
    toast(e.message || t('plugin.calendar.toast.saveFailed', null, 'Could not save event'), { type: 'error' });
  }
}

async function deleteFromEditor() {
  const item = editor?.item;
  if (!item) return;
  editor.dlg.close();
  await deleteItem(item);
}

/* ── ICS ───────────────────────────────────────────────────── */

async function saveIcs(data) {
  const blob = new Blob([data.ics], { type: 'text/calendar' });
  await saveOrDownload(blob, { name: data.filename, dir: 'Documents', app: t('plugin.calendar.app', null, 'Calendar') });
}

async function exportEvent(item) {
  if (!item) return;
  try {
    await saveIcs(await api(`/api/calendar/export?event_id=${encodeURIComponent(item.event_id)}`));
  } catch (e) {
    toast(e.message || t('plugin.calendar.toast.exportFailed', null, 'Could not export'), { type: 'error' });
  }
}

async function exportCalendar(cal) {
  try {
    await saveIcs(await api(`/api/calendar/export?calendar_id=${encodeURIComponent(cal.calendar_id)}`));
  } catch (e) {
    toast(e.message || t('plugin.calendar.toast.exportFailed', null, 'Could not export'), { type: 'error' });
  }
}

/** Choose a writable calendar (skipped when there is only one). */
function pickCalendar(title) {
  const list = writableCalendars();
  if (list.length <= 1) return Promise.resolve(list[0]?.calendar_id || '');
  return new Promise((resolve) => {
    let done = false;
    const sel = select({
      label: t('plugin.calendar.dialog.calendarField', null, 'Calendar'),
      options: list.map((c) => ({ value: c.calendar_id, label: calendarName(c) })),
      value: (list.find((c) => c.is_default) || list[0]).calendar_id,
    });
    const actions = el('div', 'ui-row calendar-dialog-actions');
    const cancel = button({ icon: 'ui/close', label: t('plugin.calendar.dialog.cancel', null, 'Cancel'), variant: 'ghost', size: 'sm' });
    const okBtn = button({ icon: 'ui/upload', label: t('plugin.calendar.import.action', null, 'Import'), variant: 'primary', size: 'sm' });
    actions.append(cancel, okBtn);
    const dlg = modal({
      title,
      body: [field({ label: t('plugin.calendar.dialog.calendarField', null, 'Calendar'), control: sel }), actions],
      removeOnClose: true,
      onClose: () => { if (!done) { done = true; resolve(null); } },
    });
    cancel.addEventListener('click', () => dlg.close());
    okBtn.addEventListener('click', () => { done = true; resolve(sel.select.value); dlg.close(); });
    dlg.open();
  });
}

async function importText(text) {
  if (!calendars.length) await loadCalendars();
  const calendarId = await pickCalendar(t('plugin.calendar.import.title', null, 'Import events'));
  if (calendarId == null) return;
  try {
    const qs = calendarId ? `?${new URLSearchParams({ calendar_id: calendarId })}` : '';
    const res = await api(`/api/calendar/import${qs}`, { method: 'POST', body: text, headers: { 'Content-Type': 'text/calendar' } });
    await load();
    toast(t('plugin.calendar.import.done', { created: res?.created ?? 0, updated: res?.updated ?? 0 }, 'Imported: {created} new, {updated} updated'), { type: 'ok' });
  } catch (e) {
    toast(e.message || t('plugin.calendar.import.failed', null, 'Could not import this file'), { type: 'error' });
  }
}

async function importIcs() {
  const files = await pickFiles({ accept: '.ics,text/calendar' });
  const file = files?.[0];
  if (!file) return;
  await importText(await file.text());
}

/* ── Calendars panel ───────────────────────────────────────── */

let panel = null;

function openCalendars() {
  panel ||= buildPanel();
  void refreshPanel();
  panel.dlg.open();
}

function buildPanel() {
  const calList = el('div', 'calendar-cal-list');
  const accList = el('div', 'calendar-cal-list');
  const tools = el('div', 'ui-row calendar-panel-tools');
  tools.append(
    toolButton('ui/plus', t('plugin.calendar.calendars.add', null, 'New calendar'), () => void addCalendar()),
    toolButton('ui/upload', t('plugin.calendar.import.title', null, 'Import events'), () => void importIcs()),
    toolButton('ui/network', t('plugin.calendar.accounts.add', null, 'Add CalDAV account'), () => openAccountForm()),
    toolButton('ui/refresh', t('plugin.calendar.accounts.syncAll', null, 'Sync now'), () => void syncAll()),
  );
  const accHead = el('div', 'calendar-panel-section', t('plugin.calendar.accounts.title', null, 'CalDAV accounts'));
  const dlg = modal({
    title: t('plugin.calendar.calendars.title', null, 'Calendars'),
    wide: true,
    body: [tools, calList, accHead, accList],
  });
  dlg.card.classList.add('calendar-panel');
  return { dlg, calList, accList, accHead };
}

async function refreshPanel() {
  try { await loadCalendars(); } catch (_) { /* keep the last lists */ }
  if (!panel) return;
  const { calList, accList, accHead } = panel;
  calList.textContent = '';
  for (const cal of calendars) calList.appendChild(calendarRow(cal));
  if (extraAvail.tasks) calList.appendChild(extraCalendarRow('tasks'));
  if (extraAvail.birthdays) calList.appendChild(extraCalendarRow('birthdays'));
  accList.textContent = '';
  accHead.hidden = !accounts.length;
  for (const acc of accounts) accList.appendChild(accountRow(acc));
}

function calendarRow(cal) {
  const row = el('div', 'calendar-cal-row');
  const swatch = controlButton();
  swatch.type = 'button';
  swatch.className = 'calendar-cal-swatch';
  swatch.style.setProperty('--cal-color', cal.color);
  swatch.title = t('plugin.calendar.calendars.color', null, 'Colour');
  swatch.setAttribute('aria-label', swatch.title);
  const visible = controlButton();
  visible.type = 'button';
  visible.className = 'calendar-cal-visible';
  visible.setAttribute('role', 'checkbox');
  visible.setAttribute('aria-checked', String(!cal.hidden));
  visible.setAttribute('aria-label', t('plugin.calendar.calendars.show', null, 'Show in the calendar'));
  visible.title = visible.getAttribute('aria-label');
  visible.style.setProperty('--cal-color', cal.color);
  visible.appendChild(icon('ui/check', { size: 12 }));
  visible.addEventListener('click', () => void updateCalendar(cal, { hidden: !cal.hidden }));
  const name = el('div', 'calendar-cal-name');
  name.appendChild(el('span', 'calendar-cal-title', calendarName(cal)));
  const meta = [];
  if (cal.remote) meta.push(accounts.find((a) => a.account_id === cal.account_id)?.name || 'CalDAV');
  if (cal.read_only) meta.push(t('plugin.calendar.calendars.readOnly', null, 'Read-only'));
  if (cal.is_default) meta.push(t('plugin.calendar.calendars.default', null, 'Default'));
  if (meta.length) name.appendChild(metaLine(meta));
  const actions = el('div', 'calendar-detail-actions');
  actions.append(
    toolButton('ui/pencil', t('plugin.calendar.calendars.rename', null, 'Rename'), () => void renameCalendar(cal)),
    toolButton('ui/download', t('plugin.calendar.calendars.export', null, 'Export as .ics'), () => void exportCalendar(cal)),
  );
  if (!cal.is_default) {
    actions.appendChild(toolButton('ui/trash', t('plugin.calendar.calendars.delete', null, 'Delete calendar'), () => void deleteCalendar(cal), { danger: true }));
  }
  const colors = swatches({
    label: t('plugin.calendar.calendars.color', null, 'Colour'),
    options: [...new Set([...PALETTE, cal.color])].map((c) => ({ value: c, color: c, label: c })),
    value: cal.color,
    onChange: (c) => void updateCalendar(cal, { color: c }),
  });
  colors.classList.add('calendar-cal-colors');
  colors.hidden = true;
  swatch.addEventListener('click', () => { colors.hidden = !colors.hidden; });
  const line = el('div', 'calendar-cal-line');
  line.append(visible, swatch, name, actions);
  row.append(line, colors);
  return row;
}

/** The Tasks / Birthdays pseudo-calendar: only a visibility tick. */
function extraCalendarRow(which) {
  const row = el('div', 'calendar-cal-row calendar-cal-extra');
  const color = EXTRA_COLORS[which];
  const title = which === 'tasks'
    ? t('plugin.calendar.calendars.tasks', null, 'Tasks')
    : t('plugin.calendar.calendars.birthdays', null, 'Birthdays');
  const visible = controlButton();
  visible.type = 'button';
  visible.className = 'calendar-cal-visible';
  visible.setAttribute('role', 'checkbox');
  visible.setAttribute('aria-checked', String(!!extraShown[which]));
  visible.setAttribute('aria-label', t('plugin.calendar.calendars.show', null, 'Show in the calendar'));
  visible.title = visible.getAttribute('aria-label');
  visible.style.setProperty('--cal-color', color);
  visible.appendChild(icon('ui/check', { size: 12 }));
  visible.addEventListener('click', () => setExtraShown(which, !extraShown[which]));
  const swatch = el('span', 'calendar-cal-swatch');
  swatch.style.setProperty('--cal-color', color);
  swatch.setAttribute('aria-hidden', 'true');
  const name = el('div', 'calendar-cal-name');
  name.appendChild(el('span', 'calendar-cal-title', title));
  name.appendChild(metaLine([which === 'tasks'
    ? t('plugin.calendar.calendars.fromTasks', null, 'From Tasks')
    : t('plugin.calendar.calendars.fromContacts', null, 'From Contacts')]));
  const line = el('div', 'calendar-cal-line');
  line.append(visible, swatch, name);
  row.appendChild(line);
  return row;
}

async function updateCalendar(cal, patch) {
  try {
    await send('PUT', `/api/calendar/calendars/${encodeURIComponent(cal.calendar_id)}`, patch);
    await refreshPanel();
    await load();
  } catch (e) {
    toast(e.message || t('plugin.calendar.toast.saveFailed', null, 'Could not save'), { type: 'error' });
  }
}

async function addCalendar() {
  const name = await promptDialog(t('plugin.calendar.calendars.namePrompt', null, 'Calendar name'), '');
  if (!name?.trim()) return;
  try {
    await send('POST', '/api/calendar/calendars', { name: name.trim() });
    await refreshPanel();
    await load();
  } catch (e) {
    toast(e.message || t('plugin.calendar.toast.saveFailed', null, 'Could not save'), { type: 'error' });
  }
}

async function renameCalendar(cal) {
  const name = await promptDialog(t('plugin.calendar.calendars.namePrompt', null, 'Calendar name'), calendarName(cal));
  if (!name?.trim() || name.trim() === calendarName(cal)) return;
  await updateCalendar(cal, { name: name.trim() });
}

async function deleteCalendar(cal) {
  if (!await confirmDialog(t('plugin.calendar.calendars.confirmDelete', { name: calendarName(cal) }, 'Delete "{name}" and all its events?'))) return;
  try {
    await api(`/api/calendar/calendars/${encodeURIComponent(cal.calendar_id)}`, { method: 'DELETE' });
    await refreshPanel();
    await load();
  } catch (e) {
    toast(e.message || t('plugin.calendar.toast.deleteFailed', null, 'Could not delete'), { type: 'error' });
  }
}

function accountRow(acc) {
  const row = el('div', 'calendar-cal-row');
  const line = el('div', 'calendar-cal-line');
  const name = el('div', 'calendar-cal-name');
  name.appendChild(el('span', 'calendar-cal-title', acc.name));
  const meta = [acc.username ? `${acc.username} · ${hostOf(acc.url)}` : hostOf(acc.url)];
  if (acc.syncing) meta.push(t('plugin.calendar.accounts.syncing', null, 'Syncing'));
  else if (acc.last_sync) meta.push(t('plugin.calendar.accounts.lastSync', { time: syncTime(acc.last_sync) }, 'Synced {time}'));
  name.appendChild(metaLine(meta));
  if (acc.last_error) name.appendChild(el('span', 'calendar-cal-error', acc.last_error));
  const actions = el('div', 'calendar-detail-actions');
  actions.append(
    toolButton('ui/refresh', t('plugin.calendar.accounts.sync', null, 'Sync this account'), () => void syncAccount(acc)),
    toolButton('ui/pencil', t('plugin.calendar.accounts.edit', null, 'Edit account'), () => openAccountForm(acc)),
    toolButton('ui/trash', t('plugin.calendar.accounts.remove', null, 'Remove account'), () => void removeAccount(acc), { danger: true }),
  );
  const mark = el('span', 'calendar-cal-account');
  mark.appendChild(icon('ui/network', { size: 14 }));
  line.append(mark, name, actions);
  row.appendChild(line);
  return row;
}

function hostOf(url) {
  try { return new URL(url).host; } catch (_) { return url; }
}

function syncTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const sameDay = M.isoDate(d) === today();
  return sameDay ? `${M.pad(d.getHours())}:${M.pad(d.getMinutes())}` : `${d.getDate()} ${monthName(d.getMonth())} ${M.pad(d.getHours())}:${M.pad(d.getMinutes())}`;
}

function openAccountForm(acc = null) {
  const nameIn = input({ value: acc?.name || '', placeholder: t('plugin.calendar.accounts.namePlaceholder', null, 'e.g. Nextcloud'), maxlength: 100 });
  const urlIn = input({ type: 'url', value: acc?.url || '', placeholder: 'https://cloud.example.org/remote.php/dav' });
  urlIn.disabled = !!acc;
  const userIn = input({ value: acc?.username || '', autocomplete: 'username' });
  userIn.disabled = !!acc;
  const passIn = input({ type: 'password', autocomplete: 'current-password', placeholder: acc ? t('plugin.calendar.accounts.passwordKeep', null, 'Leave empty to keep it') : '' });
  const every = select({
    label: t('plugin.calendar.accounts.interval', null, 'Sync every'),
    options: [5, 15, 30, 60, 180].map((m) => ({ value: String(m), label: m < 60 ? t('plugin.calendar.accounts.minutes', { count: m }, '{count} min') : t('plugin.calendar.accounts.hours', { count: m / 60 }, '{count} h') })),
    value: String(acc?.sync_minutes || 15),
  });
  const actions = el('div', 'ui-row calendar-dialog-actions');
  const cancel = button({ icon: 'ui/close', label: t('plugin.calendar.dialog.cancel', null, 'Cancel'), variant: 'ghost', size: 'sm' });
  const save = button({ icon: 'ui/check', label: acc ? t('plugin.calendar.accounts.save', null, 'Save') : t('plugin.calendar.accounts.connect', null, 'Connect'), variant: 'primary', size: 'sm' });
  actions.append(cancel, save);
  const dlg = modal({
    title: acc ? t('plugin.calendar.accounts.edit', null, 'Edit account') : t('plugin.calendar.accounts.add', null, 'Add CalDAV account'),
    body: [
      field({ label: t('plugin.calendar.accounts.name', null, 'Name'), control: nameIn }),
      field({ label: t('plugin.calendar.accounts.url', null, 'Server address'), control: urlIn }),
      field({ label: t('plugin.calendar.accounts.username', null, 'User name'), control: userIn }),
      field({ label: t('plugin.calendar.accounts.password', null, 'Password'), control: passIn }),
      field({ label: t('plugin.calendar.accounts.interval', null, 'Sync every'), control: every }),
      actions,
    ],
    removeOnClose: true,
  });
  cancel.addEventListener('click', () => dlg.close());
  save.addEventListener('click', async () => {
    save.setLoading(true);
    try {
      if (acc) {
        await send('PUT', `/api/calendar/accounts/${encodeURIComponent(acc.account_id)}`, {
          name: nameIn.value.trim(), password: passIn.value || undefined, sync_minutes: Number(every.select.value),
        });
      } else {
        if (!urlIn.value.trim()) { toast(t('plugin.calendar.accounts.urlRequired', null, 'Enter the server address'), { type: 'error' }); return; }
        const res = await send('POST', '/api/calendar/accounts', {
          name: nameIn.value.trim(), url: urlIn.value.trim(), username: userIn.value.trim(), password: passIn.value,
          sync_minutes: Number(every.select.value),
        });
        toast(t('plugin.calendar.accounts.connected', { count: res?.sync?.calendars ?? 0 }, 'Connected: {count} calendars'), { type: 'ok' });
      }
      dlg.close();
      await refreshPanel();
      await load();
    } catch (e) {
      toast(e.message || t('plugin.calendar.accounts.failed', null, 'Could not connect to the server'), { type: 'error' });
    } finally {
      save.setLoading(false);
    }
  });
  dlg.open();
}

async function syncAccount(acc) {
  try {
    const rep = await send('POST', `/api/calendar/accounts/${encodeURIComponent(acc.account_id)}/sync`);
    if (rep?.errors?.length) toast(rep.errors[0], { type: 'error' });
    else toast(t('plugin.calendar.accounts.synced', null, 'Calendars synced'), { type: 'ok' });
  } catch (e) {
    toast(e.message || t('plugin.calendar.accounts.syncFailed', null, 'Sync failed'), { type: 'error' });
  }
  await refreshPanel();
  await load();
}

async function syncAll() {
  if (!accounts.length) {
    toast(t('plugin.calendar.accounts.none', null, 'No CalDAV account yet'), { type: 'info' });
    return;
  }
  const busy = spinner({ size: 14 });
  panel?.accHead.appendChild(busy);
  try {
    const res = await send('POST', '/api/calendar/sync');
    const failed = (res?.accounts || []).find((a) => a.error || a.result?.errors?.length);
    if (failed) toast(failed.error || failed.result.errors[0], { type: 'error' });
    else toast(t('plugin.calendar.accounts.synced', null, 'Calendars synced'), { type: 'ok' });
  } catch (e) {
    toast(e.message || t('plugin.calendar.accounts.syncFailed', null, 'Sync failed'), { type: 'error' });
  } finally {
    busy.remove();
  }
  await refreshPanel();
  await load();
}

async function removeAccount(acc) {
  if (!await confirmDialog(t('plugin.calendar.accounts.confirmRemove', { name: acc.name }, 'Remove "{name}"? Its calendars leave this device; the server keeps them.'))) return;
  try {
    await api(`/api/calendar/accounts/${encodeURIComponent(acc.account_id)}`, { method: 'DELETE' });
    await refreshPanel();
    await load();
  } catch (e) {
    toast(e.message || t('plugin.calendar.toast.deleteFailed', null, 'Could not delete'), { type: 'error' });
  }
}

/* ── Tile lifecycle ─────────────────────────────────────────── */

export function mountCalendarTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();

  tileEl = el('section', 'tile calendar-tile');
  tileEl.dataset.plugin = CALENDAR_PLUGIN;

  const bar = el('div', 'calendar-bar');
  bar.dataset.windowBar = '';
  const prevBtn = button({ icon: 'ui/chevron-left', variant: 'ghost', size: 'sm', onClick: () => step(-1) });
  prevBtn.classList.add('calendar-nav-btn');
  prevBtn.title = t('plugin.calendar.toolbar.previous', null, 'Previous');
  prevBtn.setAttribute('aria-label', prevBtn.title);
  prevBtn.dataset.keep = '';
  const nextBtn = button({ icon: 'ui/chevron-right', variant: 'ghost', size: 'sm', onClick: () => step(1) });
  nextBtn.classList.add('calendar-nav-btn');
  nextBtn.title = t('plugin.calendar.toolbar.next', null, 'Next');
  nextBtn.setAttribute('aria-label', nextBtn.title);
  nextBtn.dataset.keep = '';
  monthLabelEl = el('div', 'calendar-month-label');

  const newLabel = t('plugin.calendar.toolbar.newEvent', null, 'New event');
  const newBtn = button({ icon: 'ui/plus', label: newLabel, variant: 'primary', size: 'sm', onClick: () => openNew() });
  newBtn.dataset.keep = '';
  viewSwitch = segmented({
    label: t('plugin.calendar.view.label', null, 'View'),
    options: [
      { value: 'month', icon: 'ui/grid', label: t('plugin.calendar.view.month', null, 'Month') },
      { value: 'week', icon: 'ui/arranger', label: t('plugin.calendar.view.week', null, 'Week') },
      { value: 'day', icon: 'ui/calendar', label: t('plugin.calendar.view.day', null, 'Day') },
      { value: 'agenda', icon: 'ui/list', label: t('plugin.calendar.view.agenda', null, 'Agenda') },
    ],
    value: view,
    onChange: (v) => setView(v),
  });
  viewSwitch.classList.add('calendar-views');
  viewSwitch.dataset.foldable = '';
  const todayBtn = button({ icon: 'ui/history', label: t('plugin.calendar.toolbar.today', null, 'Today'), variant: 'ghost', size: 'sm', onClick: gotoToday });
  const calsBtn = button({ icon: 'ui/layers', label: t('plugin.calendar.calendars.title', null, 'Calendars'), variant: 'ghost', size: 'sm', onClick: openCalendars });
  bar.append(prevBtn, nextBtn, monthLabelEl, newBtn, viewSwitch, todayBtn, calsBtn);
  tileEl.appendChild(bar);

  scrollEl = el('div', 'calendar-scroll');
  tileEl.appendChild(scrollEl);
  mainEl = el('div', 'calendar-month');
  scrollEl.appendChild(mainEl);
  const heroScroller = {
    addEventListener: (type, fn, opts) => scrollEl?.addEventListener(type, fn, { ...(opts || {}), capture: true }),
    removeEventListener: (type, fn) => scrollEl?.removeEventListener(type, fn, { capture: true }),
    get scrollTop() { return (nav?.isStacked() ? mainEl?.scrollTop : scrollEl?.scrollTop) || 0; },
  };
  hero = largeTitle({ title: '', meta: [], scroller: heroScroller });
  // The viewed month is content (it changes with navigation), not a page title.
  hero.el.dataset.contentTitle = '';
  hero.el.classList.add('calendar-hero');
  mainEl.appendChild(hero.el);
  viewEl = el('div', 'calendar-view');
  mainEl.appendChild(viewEl);

  const detail = el('div', 'calendar-detail');
  const detailHead = el('div', 'calendar-detail-head');
  detailHead.dataset.paneBar = '';
  detailHeadEl = el('span', 'calendar-detail-date');
  detailMetaEl = metaLine([]);
  detailHead.append(detailHeadEl, detailMetaEl);
  detail.appendChild(detailHead);
  detailEl = el('div', 'calendar-detail-list');
  detail.appendChild(detailEl);
  scrollEl.appendChild(detail);

  nav = paneStack(scrollEl, {
    panes: [{ id: 'month', el: mainEl }, { id: 'day', el: detail }],
    onChange: () => hero?.sync(),
  });

  // The week view shows three days in a narrow window or on a phone.
  if (typeof ResizeObserver !== 'undefined') {
    resizeObs = new ResizeObserver(() => {
      const narrow = (tileEl?.clientWidth || 1000) < 620 || document.documentElement.dataset.phone === '1';
      if (narrow !== compact) {
        compact = narrow;
        if (view === 'week') void load();
      }
    });
    resizeObs.observe(tileEl);
  }

  render();
  void loadCalendars().catch(() => {}).finally(() => {
    // Opened from the desktop search: go to that event instead.
    const handOff = takeHandOff();
    if (handOff) void showEvent(handOff.event_id, handOff.date);
    else void load();
  });
  return tileEl;
}

export function unmountCalendarTile() {
  editor?.dlg.destroy?.();
  panel?.dlg.destroy?.();
  resizeObs?.disconnect();
  resizeObs = null;
  nav?.destroy();
  nav = null;
  hero?.dispose();
  hero = null;
  viewSwitch?.destroy?.();
  viewSwitch = null;
  tileEl?.remove();
  tileEl = null;
  monthLabelEl = null;
  scrollEl = null;
  mainEl = null;
  viewEl = null;
  detailHeadEl = null;
  detailMetaEl = null;
  detailEl = null;
  lastRevealKey = '';
  shownTitleKey = '';
  editor = null;
  panel = null;
}

export function getCalendarTileElement() {
  return tileEl;
}

/* ── AI wiring ──────────────────────────────────────────────── */

function onAgentActions(e) {
  const actions = e.detail || [];
  // The assistant changed tasks or contacts: the extras may have moved.
  if (tileEl && actions.some((a) => /^(tasks|contacts)_/.test(a?.action || ''))) void load();
  const calActions = actions.filter((a) => /^calendar_/.test(a?.action || ''));
  if (!calActions.length) return;
  window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: CALENDAR_PLUGIN } }));
  const touched = calActions.map((a) => a.data?.date).find((d) => /^\d{4}-\d{2}-\d{2}$/.test(d || ''));
  if (touched) selectedDate = touched;
  if (!tileEl) return;
  void loadCalendars().catch(() => {}).finally(() => void load());
  if (panel?.dlg.isOpen?.()) void refreshPanel();
}

/** The event a launcher search result handed to a window opening now. */
function takeHandOff() {
  const pending = window.__pendingPluginFocus;
  if (pending?.name !== CALENDAR_PLUGIN || typeof pending.event_id !== 'string') return null;
  window.__pendingPluginFocus = null;
  return Date.now() - (pending.ts || 0) < 60000 ? pending : null;
}

/** Show one event: its day, with the event open. */
async function showEvent(id, date) {
  if (!tileEl) return;
  let when = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : '';
  if (!when) {
    try {
      when = (await api(`/api/calendar/events/${encodeURIComponent(id)}`))?.date || '';
    } catch (_) {
      when = '';
    }
  }
  if (!tileEl) return;
  if (!when) { void load(); return; }
  selectedDate = when;
  await load();
  if (!tileEl || selectedDate !== when) return;
  if (view === 'month') nav?.show('day');
  const item = M.itemsOn(items, when).find((i) => i.kind === 'event' && (i.event_id === id || i.series_id === id));
  if (item) openEdit(item);
}

let wired = false;
export function wireCalendarEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', onAgentActions);
  // A desktop search result for an event in an open window.
  window.addEventListener('plugin:focus', (e) => {
    const d = e.detail;
    if (d?.name !== CALENDAR_PLUGIN || typeof d.event_id !== 'string' || !tileEl) return;
    if (window.__pendingPluginFocus?.name === CALENDAR_PLUGIN) window.__pendingPluginFocus = null;
    void showEvent(d.event_id, d.date);
  });
  // A task ticked here, in Tasks or from a reminder: redraw the extras.
  window.addEventListener('tasks:changed', () => { if (tileEl) void load(); });
  // An .ics opened from Files lands here.
  onOpenFromFiles(CALENDAR_PLUGIN, async ({ path, name }) => {
    try {
      const file = await fileFromHome(path, name, 'text/calendar');
      await importText(await file.text());
    } catch (e) {
      toast(e.message || t('plugin.calendar.import.failed', null, 'Could not import this file'), { type: 'error' });
    }
  });
}

export function calendarContextMenu() {
  return [
    { type: 'item', label: t('plugin.calendar.toolbar.newEvent', null, 'New event'), icon: 'ui/plus', onClick: () => openNew() },
    { type: 'item', label: t('plugin.calendar.toolbar.today', null, 'Today'), icon: 'ui/history', onClick: () => gotoToday() },
    { type: 'item', label: t('plugin.calendar.ctx.refresh', null, 'Refresh'), icon: 'ui/refresh', onClick: () => void load() },
    { type: 'separator' },
    { type: 'item', label: t('plugin.calendar.view.month', null, 'Month'), icon: 'ui/grid', onClick: () => setView('month') },
    { type: 'item', label: t('plugin.calendar.view.week', null, 'Week'), icon: 'ui/arranger', onClick: () => setView('week') },
    { type: 'item', label: t('plugin.calendar.view.day', null, 'Day'), icon: 'ui/calendar', onClick: () => setView('day') },
    { type: 'item', label: t('plugin.calendar.view.agenda', null, 'Agenda'), icon: 'ui/list', onClick: () => setView('agenda') },
    { type: 'separator' },
    { type: 'item', label: t('plugin.calendar.calendars.title', null, 'Calendars'), icon: 'ui/layers', onClick: () => openCalendars() },
    { type: 'item', label: t('plugin.calendar.import.title', null, 'Import events'), icon: 'ui/upload', onClick: () => void importIcs() },
    { type: 'item', label: t('plugin.calendar.accounts.syncAll', null, 'Sync now'), icon: 'ui/refresh', onClick: () => void syncAll() },
  ];
}

export default {
  name: 'calendar',
  icon: 'ui/calendar',
  mount: mountCalendarTile,
  unmount: unmountCalendarTile,
  getElement: getCalendarTileElement,
  wireEvents: wireCalendarEvents,
  contextMenu: calendarContextMenu,
};
