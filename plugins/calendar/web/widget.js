/**
 * widget.js — Calendar's desktop widget (see web/js/widgets/widgetHost.js
 * for the contract and widgets.json for its sizes).
 *
 *   today  2x2  today's events
 *          2x3  today and the next days, grouped by day
 *          4x3  a mini month beside the days' list
 *
 * Each event shows its calendar's colour bar, title, time and place; a tap
 * opens the Calendar window on it (the window's `plugin:focus` hand-off,
 * `{ event_id, date }`). Reads `/api/calendar/range`, every minute while
 * the desktop is visible.
 */
import { widgetEmpty, widgetHead } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';
import * as M from './model.js';

const REFRESH_MS = 60000;
const AHEAD_DAYS = 7;

function ensureCss() {
  const id = 'calendar-widget-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = new URL('./widget.css', import.meta.url).href;
  document.head.appendChild(link);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function dayLabel(day, today, locale) {
  const delta = M.daysBetween(today, day);
  if (delta === 0) return t('plugin.calendar.toolbar.today', null, 'Today');
  if (delta === 1) return t('plugin.calendar.widget.tomorrow', null, 'Tomorrow');
  const opts = delta < 7 ? { weekday: 'long', day: 'numeric' } : { weekday: 'short', day: 'numeric', month: 'short' };
  try {
    return new Intl.DateTimeFormat(locale, opts).format(M.parseIso(day));
  } catch (_) {
    return day;
  }
}

/** The time shown for an occurrence on `day`; `range` adds the end. */
function timeText(item, day, range) {
  if (item.all_day || !item.start_time) return t('plugin.calendar.event.allDay', null, 'All day');
  const last = M.endDateOf(item);
  if (day !== item.date && day !== last) return t('plugin.calendar.event.allDay', null, 'All day');
  if (item.date !== last) return day === item.date ? `${item.start_time} →` : `→ ${item.end_time || ''}`;
  return range && item.end_time ? `${item.start_time}–${item.end_time}` : item.start_time;
}

/** Whether a timed occurrence on `day` (today) is over. */
function isOver(item, day, nowIso, nowMin) {
  if (day !== nowIso || item.all_day || !item.start_time) return false;
  if (M.endDateOf(item) > day) return false;
  const end = M.minutesOf(item.end_time) ?? (M.minutesOf(item.start_time) + 60);
  return end <= nowMin;
}

const today = {
  mount(root, ctx) {
    ensureCss();
    root.classList.add('calendar-w');
    let size = ctx.size;
    let items = [];
    let calendars = [];
    let loaded = false;
    let failed = false;
    let timer = 0;
    let gen = 0;

    const colorOf = (item) => item.color || calendars.find((c) => c.calendar_id === item.calendar_id)?.color || 'var(--accent)';

    function range() {
      const now = new Date();
      const from = M.isoDate(now);
      let to = M.addDays(from, size.h >= 3 ? AHEAD_DAYS - 1 : 0);
      let start = from;
      if (size.w >= 4) {
        // The mini month's whole grid, for its dots.
        const grid = M.monthGrid(now.getFullYear(), now.getMonth(), M.weekStartDay(getLocale()));
        if (grid[0] < start) start = grid[0];
        if (grid[grid.length - 1] > to) to = grid[grid.length - 1];
      }
      return { from, start, to };
    }

    async function load() {
      const my = ++gen;
      const { start, to } = range();
      try {
        const res = await apiFetch(`/api/calendar/range?from=${start}&to=${to}&limit=500`, { authRedirect: false });
        if (my !== gen) return;
        items = res?.data?.items || [];
        calendars = res?.data?.calendars || calendars;
        failed = false;
      } catch (_) {
        if (my !== gen) return;
        failed = !loaded;
      }
      loaded = true;
      draw();
    }

    function row(item, day, nowIso, nowMin) {
      const b = el('button', 'calendar-w-event');
      b.type = 'button';
      b.style.setProperty('--cal-color', colorOf(item));
      if (isOver(item, day, nowIso, nowMin)) b.classList.add('is-over');
      b.append(el('span', 'calendar-w-bar'));
      const text = el('span', 'calendar-w-text');
      text.append(el('span', 'calendar-w-title', item.title || t('plugin.calendar.widget.untitled', null, 'Untitled')));
      const when = timeText(item, day, size.w >= 4);
      text.append(el('span', 'calendar-w-sub', item.location ? `${when} · ${item.location}` : when));
      b.append(text);
      b.title = item.title || '';
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        ctx.open({ event_id: item.event_id, date: day });
      });
      return b;
    }

    function miniMonth(now, nowIso) {
      const locale = getLocale();
      const ws = M.weekStartDay(locale);
      const box = el('div', 'calendar-w-month');
      let title = '';
      try {
        title = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' }).format(now);
      } catch (_) { title = nowIso.slice(0, 7); }
      box.append(el('div', 'calendar-w-month-title', title));
      const grid = el('div', 'calendar-w-month-grid');
      const names = new Intl.DateTimeFormat(locale, { weekday: 'narrow' });
      for (const wd of M.weekdayOrder(ws)) {
        // 2024-01-07 was a Sunday.
        grid.append(el('span', 'calendar-w-wd', names.format(new Date(2024, 0, 7 + wd))));
      }
      const month = now.getMonth();
      for (const day of M.monthGrid(now.getFullYear(), month, ws)) {
        const cell = el('span', 'calendar-w-day', String(Number(day.slice(8))));
        if (M.parseIso(day).getMonth() !== month) cell.classList.add('is-out');
        if (day === nowIso) cell.classList.add('is-today');
        const on = M.itemsOn(items, day);
        if (on.length) {
          cell.classList.add('has-events');
          cell.style.setProperty('--cal-color', colorOf(on[0]));
        }
        grid.append(cell);
      }
      box.append(grid);
      return box;
    }

    /** Drop the rows that do not fit; the head counts what is left out. */
    function fit(list, head) {
      const rows = [...list.querySelectorAll('.calendar-w-event')];
      let hidden = 0;
      const over = () => list.scrollHeight > list.clientHeight + 1;
      // What is over today goes first, then the latest rows.
      for (const r of rows.filter((x) => x.classList.contains('is-over'))) {
        if (!over() || rows.length < 2) break;
        rows.splice(rows.indexOf(r), 1);
        const group = r.closest('.calendar-w-group');
        r.remove();
        if (group && !group.querySelector('.calendar-w-event')) group.remove();
      }
      while (rows.length > 1 && over()) {
        const last = rows.pop();
        const group = last.closest('.calendar-w-group');
        last.remove();
        hidden += 1;
        if (group && !group.querySelector('.calendar-w-event')) group.remove();
      }
      if (hidden) {
        head.querySelector('.ui-widget-head-tail')?.remove();
        const more = el('span', 'ui-widget-head-tail', `+${hidden}`);
        head.append(more);
      }
    }

    function draw() {
      const now = new Date();
      const nowIso = M.isoDate(now);
      const nowMin = now.getHours() * 60 + now.getMinutes();
      const locale = getLocale();
      const { from } = range();
      const to = M.addDays(from, size.h >= 3 ? AHEAD_DAYS - 1 : 0);
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      root.onclick = () => ctx.open();

      const shown = items.filter((i) => i.date <= to && M.endDateOf(i) >= from);
      const days = M.agendaDays(shown, from, to);
      const todayItems = days.find((d) => d.day === nowIso)?.items || [];

      let label;
      if (size.h >= 3) {
        try {
          label = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short' }).format(now);
        } catch (_) { label = nowIso; }
      } else {
        label = t('plugin.calendar.toolbar.today', null, 'Today');
      }
      const head = widgetHead({ icon: 'ui/calendar', label, trailing: todayItems.length ? String(todayItems.length) : null });

      const body = el('div', 'calendar-w-body');
      if (size.w >= 4) body.append(miniMonth(now, nowIso));
      const side = el('div', 'calendar-w-side');
      body.append(side);
      if (size.w >= 4) side.append(head); else root.append(head);
      root.append(body);

      if (!loaded) return;
      if (failed || !days.length || (size.h < 3 && !todayItems.length)) {
        side.append(widgetEmpty({
          icon: 'ui/calendar',
          text: failed
            ? t('plugin.calendar.widget.unavailable', null, 'Calendar not available')
            : (size.h >= 3
              ? t('plugin.calendar.widget.nothingSoon', null, 'Nothing in the next days')
              : t('plugin.calendar.widget.nothingToday', null, 'Nothing today')),
        }));
        return;
      }
      const list = el('div', 'calendar-w-list');
      side.append(list);
      if (size.h < 3) {
        for (const item of todayItems) list.append(row(item, nowIso, nowIso, nowMin));
      } else {
        for (const { day, items: dayItems } of days) {
          const group = el('div', 'calendar-w-group');
          group.append(el('div', 'calendar-w-day-label', dayLabel(day, nowIso, locale)));
          for (const item of dayItems) group.append(row(item, day, nowIso, nowMin));
          list.append(group);
        }
      }
      fit(list, head);
    }

    function tick() {
      clearTimeout(timer);
      void load();
      timer = setTimeout(tick, REFRESH_MS);
    }

    const onChange = () => { if (ctx.visible()) void load(); };
    window.addEventListener('agent:actions', onChange);
    const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
    draw();
    if (ctx.visible()) tick(); else void load();

    return {
      resize(next) {
        const grew = next.h > size.h || next.w > size.w;
        size = next;
        draw();
        if (grew) void load();
      },
      unmount() {
        gen += 1;
        clearTimeout(timer);
        off();
        window.removeEventListener('agent:actions', onChange);
      },
    };
  },
};

export default { today };
