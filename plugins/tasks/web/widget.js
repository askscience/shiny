/**
 * widget.js — Tasks' desktop widget (see web/js/widgets/widgetHost.js for
 * the contract and widgets.json for its sizes).
 *
 *   todo  2x2  a checklist of open tasks, one line each
 *         2x4  the same with the due date under each title
 *         4x2  two columns, the due date at the end of the line
 *
 * Open tasks come due-first (`/api/tasks/items?view=all`, sorted here too
 * for a single list); the box ticks a task off with
 * `/api/tasks/items/:id/complete` (tap again within a moment to undo), the
 * title opens it in the window (`plugin:focus` with `{ task_id }`). The
 * settings pick one list or all of them (`config.list`). Reloads every
 * minute while visible and on `tasks:changed`.
 */
import { icon, widgetEmpty, widgetHead } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';
import { dueInfo } from './model.js';

const REFRESH_MS = 60000;
const SETTLE_MS = 1600;

/** Lists seen by any mounted widget, for the synchronous settings menu. */
let knownLists = [];

function ensureCss() {
  const id = 'tasks-widget-css';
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

function listName(list) {
  if (!list) return '';
  return list.builtin ? t('plugin.tasks.view.inbox', null, list.name || 'Inbox') : list.name;
}

/** Due tasks first (by date and time), then the rest in their order. */
function dueFirst(tasks) {
  return tasks
    .map((task, i) => ({ task, i }))
    .sort((a, b) => {
      const da = a.task.due_date || '';
      const db = b.task.due_date || '';
      if (!da !== !db) return da ? -1 : 1;
      return da.localeCompare(db)
        || Number(!a.task.due_time) - Number(!b.task.due_time)
        || (a.task.due_time || '').localeCompare(b.task.due_time || '')
        || a.i - b.i;
    })
    .map((x) => x.task);
}

async function fetchLists() {
  const res = await apiFetch('/api/tasks/lists', { authRedirect: false });
  knownLists = res?.data?.lists || [];
  return knownLists;
}

const todo = {
  mount(root, ctx) {
    ensureCss();
    root.classList.add('tasks-w');
    let size = ctx.size;
    let tasks = [];
    let loaded = false;
    let failed = false;
    let timer = 0;
    let gen = 0;
    const ticked = new Map(); // task_id → settle timer

    async function load() {
      const my = ++gen;
      const list = ctx.config.list || '';
      const params = new URLSearchParams({ view: 'all', limit: '60' });
      if (list) params.set('list', list);
      try {
        const [res] = await Promise.all([
          apiFetch(`/api/tasks/items?${params}`, { authRedirect: false }),
          fetchLists().catch(() => knownLists),
        ]);
        if (my !== gen) return;
        tasks = dueFirst(res?.data?.tasks || []);
        failed = false;
      } catch (_) {
        if (my !== gen) return;
        failed = !loaded;
      }
      loaded = true;
      draw();
    }

    async function toggle(task, row) {
      const done = !ticked.has(task.task_id);
      if (done) {
        ticked.set(task.task_id, 0);
      } else {
        clearTimeout(ticked.get(task.task_id));
        ticked.delete(task.task_id);
      }
      row.classList.toggle('is-done', done);
      row.querySelector('.tasks-w-check')?.setAttribute('aria-checked', String(done));
      try {
        await apiFetch(`/api/tasks/items/${encodeURIComponent(task.task_id)}/complete`, {
          method: 'POST',
          authRedirect: false,
          body: JSON.stringify({ done }),
        });
        window.dispatchEvent(new CustomEvent('tasks:changed', { detail: { task_id: task.task_id, source: 'widget' } }));
      } catch (_) {
        ticked.delete(task.task_id);
        row.classList.toggle('is-done', !done);
        row.querySelector('.tasks-w-check')?.setAttribute('aria-checked', String(!done));
        return;
      }
      if (done) {
        // Let the tick show, then drop the row.
        ticked.set(task.task_id, setTimeout(() => {
          ticked.delete(task.task_id);
          tasks = tasks.filter((x) => x.task_id !== task.task_id);
          draw();
          void load();
        }, SETTLE_MS));
      }
    }

    function row(task, now, locale) {
      const r = el('div', 'tasks-w-row');
      if (task.priority) r.dataset.priority = String(task.priority);
      const done = ticked.has(task.task_id);
      if (done) r.classList.add('is-done');
      const box = el('button', 'tasks-w-check');
      box.type = 'button';
      box.setAttribute('role', 'checkbox');
      box.setAttribute('aria-checked', String(done));
      box.setAttribute('aria-label', t('plugin.tasks.widget.complete', null, 'Complete'));
      box.append(icon('ui/check', { size: 14 }));
      box.addEventListener('click', (e) => {
        e.stopPropagation();
        void toggle(task, r);
      });
      r.append(box);
      const open = el('button', 'tasks-w-open');
      open.type = 'button';
      open.title = task.title;
      open.addEventListener('click', (e) => {
        e.stopPropagation();
        ctx.open({ task_id: task.task_id });
      });
      open.append(el('span', 'tasks-w-title', task.title));
      const due = dueInfo(task, now, t, locale);
      if (due.text && (size.h >= 3 || size.w >= 4)) {
        const d = el('span', 'tasks-w-due', due.text);
        if (due.tone) d.dataset.tone = due.tone;
        open.append(d);
      } else if (due.tone === 'overdue') {
        r.classList.add('is-overdue');
      }
      r.append(open);
      return r;
    }

    function fit(list) {
      const rows = [...list.children];
      const over = () => (size.w >= 4
        ? list.scrollHeight > list.clientHeight + 1 || list.scrollWidth > list.clientWidth + 1
        : list.scrollHeight > list.clientHeight + 1);
      while (rows.length > 1 && over()) rows.pop().remove();
    }

    function draw() {
      const now = new Date();
      const locale = getLocale();
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      const listId = ctx.config.list || '';
      const list = listId ? knownLists.find((l) => l.list_id === listId) : null;
      const label = list ? listName(list) : t('plugin.tasks.widget.tasks', null, 'Tasks');
      const open = tasks.filter((x) => !x.completed || ticked.has(x.task_id));
      const head = widgetHead({ icon: 'ui/check', label, trailing: loaded && !failed ? String(open.length) : null });
      root.append(head);
      if (!loaded) return;
      if (failed || !open.length) {
        root.append(widgetEmpty({
          icon: 'ui/check',
          text: failed
            ? t('plugin.tasks.widget.unavailable', null, 'Tasks not available')
            : t('plugin.tasks.widget.allDone', null, 'Nothing to do'),
          action: failed ? null : { label: t('plugin.tasks.widget.openTasks', null, 'Open Tasks'), onClick: () => ctx.open() },
        }));
        return;
      }
      const box = el('div', 'tasks-w-list');
      for (const task of open) box.append(row(task, now, locale));
      root.append(box);
      fit(box);
    }

    function tick() {
      clearTimeout(timer);
      void load();
      timer = setTimeout(tick, REFRESH_MS);
    }

    // The window, Calendar or a reminder changed a task; our own ticks
    // reload once they settle.
    const onChanged = (e) => {
      if (e.detail?.source === 'widget') return;
      if (ctx.visible()) void load();
    };
    const onAgent = (e) => {
      if ((e.detail || []).some((a) => /^tasks_/.test(a?.action || ''))) onChanged({});
    };
    const onConfig = () => void load();
    window.addEventListener('tasks:changed', onChanged);
    window.addEventListener('agent:actions', onAgent);
    window.addEventListener('tasks-widget:config', onConfig);
    const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
    draw();
    if (ctx.visible()) tick(); else void load();

    return {
      resize(next) { size = next; draw(); },
      unmount() {
        gen += 1;
        clearTimeout(timer);
        for (const id of ticked.values()) clearTimeout(id);
        off();
        window.removeEventListener('tasks:changed', onChanged);
        window.removeEventListener('agent:actions', onAgent);
        window.removeEventListener('tasks-widget:config', onConfig);
      },
    };
  },

  settings(ctx) {
    const current = ctx.config.list || '';
    const pick = (list) => () => {
      ctx.setConfig({ list });
      // The host keeps the widget mounted: tell it to reload.
      window.dispatchEvent(new CustomEvent('tasks-widget:config'));
    };
    return [
      { label: t('plugin.tasks.widget.allLists', null, 'All lists'), checked: !current, onClick: pick('') },
      ...knownLists.map((l) => ({ label: listName(l), checked: current === l.list_id, onClick: pick(l.list_id) })),
    ];
  },
};

export default { todo };
