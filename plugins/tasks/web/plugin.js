import {
  badge, button, checkbox, confirmDialog, controlButton, emptyState, field, icon, input,
  modal, paneStack, toolButton, searchBar, segmented, selectControl, swatches, textarea, toast,
  toggleRow, eyebrow, listReveal,
} from '../../ui/index.js';
/**
 * plugin.js — the Tasks window.
 *
 * The window bar holds the search, New task and New list. Below it, three
 * panes in a ui paneStack: the rail (smart views, then the Inbox and the
 * user's lists, each with its open count), the stage (the quick-add field
 * and the tasks; no page title) and the detail (the selected task's
 * fields, edited in place). Wide, the panes sit side by side, the detail
 * only while a task is open; narrow or on a phone the rail is the floor,
 * the stage slides over it (the window opens on it) and the detail over
 * the stage.
 *
 * Tasks are dragged to reorder them inside a list, onto a list in the rail
 * to move them, onto Today to make them due today and onto Completed to
 * finish them; Alt+Up/Down reorders from the keyboard. Completing a task
 * shows an Undo bar.
 *
 * Reminders are not this file's job: `hud.js` (always loaded while the
 * plugin is installed) shows the ones the plugin process fired, and sends
 * `tasks:changed` when a notification's action changed a task.
 *
 * AI wiring: `tasks_*` outcomes arrive as `agent:actions`; the window
 * reloads and opens the task the assistant touched.
 */

import { apiFetch } from '../../js/api.js';
import { t, getLocale } from '../../js/i18n.js';

/** Something done, for a child's trophies (nothing on an adult's account or an older host). */
const familyEvent = (name, value) => { import('../../js/familyTrophies.js').then((m) => m.familyEvent(name, value)).catch(() => {}); };
import {
  VIEWS, LIST_COLORS, LIST_ICONS, REPEAT_UNITS, isoDate, dueInfo, repeatLabel, groupTasks, moveId,
  stepId, toLocalInput, previewParts, priorityLabel,
} from './model.js';

export const TASKS_PLUGIN = 'tasks';

let tileEl = null;
let shellEl = null;
let railEl = null;
let railListEl = null;
let stageEl = null;
let stageHeadTitleEl = null;
let stageActionsEl = null;
let quickRowEl = null;
let searchEl = null;
let scrollEl = null;
let listEl = null;
let quickInput = null;
let quickPreviewEl = null;
let detailEl = null;
let detailBodyEl = null;
let detailBarEl = null;
let undoEl = null;
let nav = null;

let lists = [];
let counts = {};
let current = { kind: 'view', id: 'today' };
let tasks = [];
let selectedId = null;
let showCompleted = false;
let query = '';
let dragId = null;
let undoTimer = null;
let refreshTimer = null;
let previewTimer = null;
let previewSeq = 0;
let loadSeq = 0;

/* ── Small helpers ──────────────────────────────────────────── */

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function locale() {
  try { return getLocale() || undefined; } catch (_) { return undefined; }
}

function listById(id) {
  return lists.find((l) => l.list_id === id) || null;
}

function listName(list) {
  if (!list) return '';
  return list.builtin ? t('plugin.tasks.view.inbox', null, 'Inbox') : list.name;
}

function currentTitle() {
  if (current.kind === 'search') return t('plugin.tasks.search.placeholder', null, 'Search tasks');
  if (current.kind === 'list') return listName(listById(current.id));
  const v = VIEWS.find((x) => x.id === current.id);
  return v ? t(v.labelKey, null, v.fallback) : '';
}

function selectedTask() {
  return tasks.find((x) => x.task_id === selectedId) || null;
}

function isPhone() {
  return document.documentElement.dataset.phone === '1';
}

/* ── API ────────────────────────────────────────────────────── */

const api = {
  lists: () => apiFetch('/api/tasks/lists').then((r) => r?.data || {}),
  items: (params) => apiFetch(`/api/tasks/items?${new URLSearchParams(params)}`).then((r) => r?.data?.tasks || []),
  create: (body) => apiFetch('/api/tasks/items', { method: 'POST', body: JSON.stringify(body) }).then((r) => r?.data),
  update: (id, body) => apiFetch(`/api/tasks/items/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }).then((r) => r?.data),
  remove: (id) => apiFetch(`/api/tasks/items/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  complete: (id, done) => apiFetch(`/api/tasks/items/${encodeURIComponent(id)}/complete`, { method: 'POST', body: JSON.stringify({ done }) }).then((r) => r?.data),
  reorder: (ids, listId) => apiFetch('/api/tasks/reorder', { method: 'POST', body: JSON.stringify({ ids, list_id: listId || undefined }) }),
  parse: (text) => apiFetch('/api/tasks/parse', { method: 'POST', body: JSON.stringify({ text }) }).then((r) => r?.data),
  createList: (body) => apiFetch('/api/tasks/lists', { method: 'POST', body: JSON.stringify(body) }).then((r) => r?.data),
  updateList: (id, body) => apiFetch(`/api/tasks/lists/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }).then((r) => r?.data),
  deleteList: (id) => apiFetch(`/api/tasks/lists/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

function fail(e, key, fallback) {
  toast(e?.message || t(key, null, fallback), { type: 'error' });
}

/* ── Loading ────────────────────────────────────────────────── */

async function loadLists() {
  try {
    const data = await api.lists();
    lists = data.lists || [];
    counts = data.counts || {};
  } catch (e) {
    fail(e, 'plugin.tasks.toast.loadFailed', 'Could not load tasks');
  }
  if (current.kind === 'list' && !listById(current.id)) current = { kind: 'list', id: 'inbox' };
  renderRail();
}

async function loadTasks() {
  const seq = ++loadSeq;
  const params = {};
  if (current.kind === 'view') params.view = current.id;
  else if (current.kind === 'list') {
    params.list = current.id;
    if (showCompleted) params.completed = 'true';
  } else if (current.kind === 'search') {
    params.q = query;
    params.completed = 'true';
  }
  if (current.id === 'completed') params.limit = '300';
  try {
    const got = await api.items(params);
    if (seq !== loadSeq) return;
    tasks = got;
  } catch (e) {
    if (seq !== loadSeq) return;
    fail(e, 'plugin.tasks.toast.loadFailed', 'Could not load tasks');
  }
  renderStage();
  if (selectedId && !selectedTask()) {
    // The open task left this view (completed, moved): keep showing it.
    try {
      const res = await apiFetch(`/api/tasks/items/${encodeURIComponent(selectedId)}`);
      if (res?.data) renderDetail(res.data);
      else closeDetail();
    } catch (_) { closeDetail(); }
  } else {
    renderDetail(selectedTask());
  }
}

async function reload() {
  await Promise.all([loadLists(), loadTasks()]);
}

function go(kind, id, { open = true } = {}) {
  current = { kind, id };
  if (kind !== 'search') {
    query = '';
    if (searchEl?.input) searchEl.input.value = '';
  }
  renderRail();
  renderStageChrome();
  void loadTasks();
  if (open) nav?.show('stage');
}

/* ── Rail ───────────────────────────────────────────────────── */

function navItem({ iconName, label, count, tone, active, color, onClick, drop }) {
  const b = controlButton();
  b.classList.add('tasks-nav-item');
  if (active) { b.classList.add('is-active'); b.setAttribute('aria-current', 'page'); }
  const ic = el('span', 'tasks-nav-icon');
  ic.appendChild(icon(iconName, { size: 16 }));
  if (color) { ic.dataset.color = color; }
  const name = el('span', 'tasks-nav-label', label);
  b.append(ic, name);
  if (count) b.appendChild(badge(String(count), { tone: tone || 'neutral' }));
  b.addEventListener('click', onClick);
  if (drop) wireDrop(b, drop);
  return b;
}

function renderRail() {
  if (!railListEl) return;
  railListEl.textContent = '';
  const c = counts || {};
  for (const v of VIEWS) {
    railListEl.appendChild(navItem({
      iconName: v.icon,
      label: t(v.labelKey, null, v.fallback),
      count: v.id === 'completed' ? 0 : c[v.id] || 0,
      tone: v.id === 'overdue' ? 'error' : null,
      active: current.kind === 'view' && current.id === v.id,
      onClick: () => go('view', v.id),
      drop: v.id === 'today' || v.id === 'completed' ? { view: v.id } : null,
    }));
  }
  railListEl.appendChild(eyebrow(t('plugin.tasks.rail.lists', null, 'Lists'), 'tasks-rail-eyebrow'));
  for (const l of lists) {
    railListEl.appendChild(navItem({
      iconName: l.icon || (l.builtin ? 'ui/archive' : 'ui/list'),
      label: listName(l),
      count: l.open_count,
      color: l.color,
      active: current.kind === 'list' && current.id === l.list_id,
      onClick: () => go('list', l.list_id),
      drop: { list: l.list_id },
    }));
  }
}

/* ── Stage ──────────────────────────────────────────────────── */

function renderStageChrome() {
  if (!stageEl) return;
  // The title only shows in the stacked stage's pane bar, next to Back.
  stageHeadTitleEl.textContent = currentTitle();
  stageActionsEl.textContent = '';
  if (current.kind === 'list') {
    const toggle = toolButton('ui/check', showCompleted
      ? t('plugin.tasks.action.hideCompleted', null, 'Hide completed')
      : t('plugin.tasks.action.showCompleted', null, 'Show completed'), () => {
      showCompleted = !showCompleted;
      renderStageChrome();
      void loadTasks();
    });
    toggle.setAttribute('aria-pressed', String(showCompleted));
    toggle.classList.toggle('is-on', showCompleted);
    stageActionsEl.appendChild(toggle);
    const l = listById(current.id);
    if (l && !l.builtin) {
      stageActionsEl.append(
        toolButton('ui/pencil', t('plugin.tasks.action.editList', null, 'Edit list'), () => openListDialog(l)),
        toolButton('ui/trash', t('plugin.tasks.action.deleteList', null, 'Delete list'), () => void removeList(l), { danger: true }),
      );
    }
  }
  const showQuick = current.id !== 'completed' && current.kind !== 'search';
  quickInput.closest('.tasks-quick').hidden = !showQuick;
}

function renderStage() {
  if (!listEl) return;
  renderStageChrome();
  const now = new Date();
  listEl.textContent = '';
  if (!tasks.length) {
    const title = current.id === 'today'
      ? t('plugin.tasks.empty.today', null, 'Nothing due today')
      : current.id === 'completed'
        ? t('plugin.tasks.empty.completed', null, 'Nothing completed yet')
        : t('plugin.tasks.empty.list', null, 'No tasks');
    listEl.appendChild(emptyState({ icon: current.id === 'completed' ? 'ui/check' : 'ui/list', title }));
    return;
  }
  const groups = groupTasks(tasks, current.kind, current.id, now, t, locale());
  const rows = [];
  for (const g of groups) {
    const section = el('section', 'tasks-group');
    if (g.label) {
      const head = el('h3', 'tasks-group-head', g.label);
      if (g.key === 'overdue') head.classList.add('is-overdue');
      section.appendChild(head);
    }
    const ul = el('div', 'tasks-rows');
    ul.setAttribute('role', 'list');
    for (const task of g.tasks) {
      const row = renderRow(task, now);
      rows.push(row);
      ul.appendChild(row);
    }
    section.appendChild(ul);
    listEl.appendChild(section);
  }
  void listReveal(rows);
}

function renderRow(task, now) {
  const row = el('div', 'tasks-row');
  row.setAttribute('role', 'listitem');
  row.tabIndex = 0;
  row.dataset.id = task.task_id;
  if (task.completed) row.classList.add('is-done');
  if (task.task_id === selectedId) row.classList.add('is-selected');
  row.dataset.priority = String(task.priority || 0);

  const check = controlButton();
  check.classList.add('tasks-check');
  check.setAttribute('aria-pressed', String(!!task.completed));
  const checkLabel = task.completed
    ? t('plugin.tasks.action.reopen', null, 'Mark as not done')
    : t('plugin.tasks.action.complete', null, 'Mark as done');
  check.setAttribute('aria-label', `${checkLabel}: ${task.title}`);
  check.title = checkLabel;
  check.appendChild(icon('ui/check', { size: 12 }));
  check.addEventListener('click', (e) => { e.stopPropagation(); void toggleDone(task); });

  const main = el('div', 'tasks-row-main');
  const title = el('span', 'tasks-row-title', task.title);
  main.appendChild(title);
  const meta = el('span', 'tasks-row-meta');
  const due = dueInfo(task, now, t, locale());
  const bit = (iconName, text, cls = '') => {
    const s = el('span', `tasks-chip ${cls}`.trim());
    s.appendChild(icon(iconName, { size: 12 }));
    if (text) s.appendChild(el('span', '', text));
    meta.appendChild(s);
    return s;
  };
  if (due.text) bit('ui/calendar', due.text, due.tone ? `is-${due.tone}` : '');
  if (task.repeat) bit('ui/loop', repeatLabel(task.repeat, t)).title = t('plugin.tasks.field.repeat', null, 'Repeat');
  if (task.remind_at && !task.completed) bit('ui/history', '').title = t('plugin.tasks.field.remindAt', null, 'Reminder');
  if (task.subtasks_total) bit('ui/list', `${task.subtasks_done}/${task.subtasks_total}`).title = t('plugin.tasks.field.subtasks', null, 'Steps');
  if (task.notes) bit('ui/doc', '').title = t('plugin.tasks.field.notes', null, 'Notes');
  if (current.kind !== 'list' && task.list_id !== 'inbox') {
    const s = bit('ui/list', task.list_name, 'tasks-chip-list');
    if (task.list_color) s.dataset.color = task.list_color;
  }
  if (meta.childNodes.length) main.appendChild(meta);
  row.append(check, main);

  if (task.priority) {
    const p = el('span', 'tasks-prio', '!'.repeat(task.priority));
    p.title = priorityLabel(task.priority, t);
    p.setAttribute('aria-label', p.title);
    row.appendChild(p);
  }

  const sortable = current.kind === 'list' && !task.completed;
  if (sortable && !isPhone()) {
    const grip = el('span', 'tasks-grip');
    grip.setAttribute('aria-hidden', 'true');
    grip.appendChild(icon('ui/grip', { size: 14 }));
    row.appendChild(grip);
  }
  if (!task.completed && !isPhone()) {
    row.draggable = true;
    row.addEventListener('dragstart', (e) => {
      dragId = task.task_id;
      row.classList.add('is-dragging');
      tileEl?.classList.add('is-dragging');
      try {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', task.title);
      } catch (_) { /* old engines */ }
    });
    row.addEventListener('dragend', () => {
      dragId = null;
      row.classList.remove('is-dragging');
      tileEl?.classList.remove('is-dragging');
      clearDropMarks();
    });
    if (sortable) wireRowDrop(row, task);
  }

  row.addEventListener('click', () => openTask(task.task_id));
  row.addEventListener('keydown', (e) => {
    if (e.target !== row) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openTask(task.task_id); }
    else if (sortable && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      void stepTask(task.task_id, e.key === 'ArrowUp' ? -1 : 1);
    }
  });
  return row;
}

/* ── Drag and drop ──────────────────────────────────────────── */

function clearDropMarks() {
  tileEl?.querySelectorAll('.drop-before, .drop-after, .drop-into').forEach((n) => n.classList.remove('drop-before', 'drop-after', 'drop-into'));
}

function wireRowDrop(row, task) {
  row.addEventListener('dragover', (e) => {
    if (!dragId || dragId === task.task_id) return;
    e.preventDefault();
    const r = row.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    row.classList.toggle('drop-after', after);
    row.classList.toggle('drop-before', !after);
  });
  row.addEventListener('dragleave', () => row.classList.remove('drop-before', 'drop-after'));
  row.addEventListener('drop', (e) => {
    if (!dragId || dragId === task.task_id) return;
    e.preventDefault();
    const after = row.classList.contains('drop-after');
    const moved = dragId;
    clearDropMarks();
    const ids = tasks.filter((x) => !x.completed).map((x) => x.task_id);
    void applyOrder(moveId(ids, moved, task.task_id, after));
  });
}

function wireDrop(target, spec) {
  target.addEventListener('dragover', (e) => {
    if (!dragId) return;
    e.preventDefault();
    target.classList.add('drop-into');
  });
  target.addEventListener('dragleave', () => target.classList.remove('drop-into'));
  target.addEventListener('drop', (e) => {
    if (!dragId) return;
    e.preventDefault();
    const id = dragId;
    clearDropMarks();
    void dropOn(id, spec);
  });
}

async function dropOn(id, spec) {
  const task = tasks.find((x) => x.task_id === id);
  try {
    if (spec.list) {
      if (task?.list_id === spec.list) return;
      await api.update(id, { list_id: spec.list });
    } else if (spec.view === 'today') {
      await api.update(id, { due_date: isoDate(new Date()) });
    } else if (spec.view === 'completed') {
      if (task) { await toggleDone(task); return; }
    }
    await reload();
  } catch (e) {
    fail(e, 'plugin.tasks.toast.saveFailed', 'Could not save');
  }
}

async function applyOrder(ids) {
  const byId = new Map(tasks.map((x) => [x.task_id, x]));
  const open = ids.map((id) => byId.get(id)).filter(Boolean);
  tasks = [...open, ...tasks.filter((x) => x.completed)];
  renderStage();
  try {
    await api.reorder(ids);
  } catch (e) {
    fail(e, 'plugin.tasks.toast.saveFailed', 'Could not save');
    void loadTasks();
  }
}

async function stepTask(id, delta) {
  const ids = tasks.filter((x) => !x.completed).map((x) => x.task_id);
  const next = stepId(ids, id, delta);
  if (next.join() === ids.join()) return;
  await applyOrder(next);
  listEl?.querySelector(`.tasks-row[data-id="${CSS.escape(id)}"]`)?.focus();
}

/* ── Quick add ──────────────────────────────────────────────── */

function quickDefaults() {
  const body = {};
  if (current.kind === 'list') body.list_id = current.id;
  if (current.kind === 'view' && current.id === 'today') body.due_date = isoDate(new Date());
  return body;
}

async function quickAdd() {
  const text = quickInput.value.trim();
  if (!text) return;
  quickInput.disabled = true;
  try {
    // Parsed fields win over the view's defaults, so "#work tomorrow"
    // typed in Today still lands in Work, due tomorrow.
    const preview = await api.parse(text).catch(() => null);
    const body = { ...quickDefaults(), quick: text };
    if (preview?.due_date || preview?.due_time) delete body.due_date;
    if (preview?.list) delete body.list_id;
    const task = await api.create(body);
    quickInput.value = '';
    renderPreview(null);
    await reload();
    if (task && !tasks.some((x) => x.task_id === task.task_id)) {
      toast(t('plugin.tasks.toast.addedElsewhere', { list: task.list_name === 'Inbox' ? t('plugin.tasks.view.inbox', null, 'Inbox') : task.list_name }, 'Added to {list}'), { type: 'info' });
    }
  } catch (e) {
    fail(e, 'plugin.tasks.toast.saveFailed', 'Could not save');
  } finally {
    quickInput.disabled = false;
    quickInput.focus();
  }
}

function renderPreview(p) {
  if (!quickPreviewEl) return;
  quickPreviewEl.textContent = '';
  const parts = previewParts(p, new Date(), t, locale());
  quickPreviewEl.hidden = !parts.length;
  for (const part of parts) {
    const chip = el('span', 'tasks-chip');
    chip.appendChild(icon(part.icon, { size: 12 }));
    chip.appendChild(el('span', '', part.text));
    quickPreviewEl.appendChild(chip);
  }
}

function onQuickInput() {
  clearTimeout(previewTimer);
  const text = quickInput.value.trim();
  if (!text) { renderPreview(null); return; }
  previewTimer = setTimeout(async () => {
    const seq = ++previewSeq;
    const p = await api.parse(text).catch(() => null);
    if (seq === previewSeq && quickInput.value.trim() === text) renderPreview(p);
  }, 250);
}

/* ── Completion with undo ───────────────────────────────────── */

async function toggleDone(task) {
  const done = !task.completed;
  try {
    const res = await api.complete(task.task_id, done);
    await reload();
    if (done) showUndo(res?.task || task, res?.next);
    // The whole list is done: that counts for a child's "Planner".
    if (done && listById(task.list_id)?.open_count === 0) familyEvent('tasks_done');
  } catch (e) {
    fail(e, 'plugin.tasks.toast.saveFailed', 'Could not save');
  }
}

function showUndo(task, next) {
  if (!undoEl) return;
  clearTimeout(undoTimer);
  undoEl.textContent = '';
  let text = t('plugin.tasks.toast.completed', { title: task.title }, 'Completed "{title}"');
  if (next?.due_date) {
    text += ` · ${t('plugin.tasks.toast.next', { date: dueInfo(next, new Date(), t, locale()).text }, 'Next: {date}')}`;
  }
  const msg = el('span', 'tasks-undo-text', text);
  const undo = button({
    icon: 'ui/undo', label: t('plugin.tasks.action.undo', null, 'Undo'), variant: 'ghost', size: 'sm',
    onClick: async () => {
      hideUndo();
      try {
        await api.complete(task.task_id, false);
        await reload();
      } catch (e) { fail(e, 'plugin.tasks.toast.saveFailed', 'Could not save'); }
    },
  });
  undoEl.append(msg, undo);
  undoEl.hidden = false;
  undoTimer = setTimeout(hideUndo, 6000);
}

function hideUndo() {
  clearTimeout(undoTimer);
  if (undoEl) undoEl.hidden = true;
}

/* ── Detail ─────────────────────────────────────────────────── */

let saveTimer = null;
let pendingPatch = {};

function openTask(id) {
  selectedId = id;
  listEl?.querySelectorAll('.tasks-row').forEach((r) => r.classList.toggle('is-selected', r.dataset.id === id));
  renderDetail(selectedTask());
  nav?.show('detail');
}

function closeDetail() {
  flushSave();
  selectedId = null;
  shellEl?.classList.remove('has-detail');
  listEl?.querySelectorAll('.tasks-row.is-selected').forEach((r) => r.classList.remove('is-selected'));
  if (nav?.top() === 'detail') nav.back();
  renderDetail(null);
}

function queueSave(patch, { now = false } = {}) {
  Object.assign(pendingPatch, patch);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, now ? 0 : 600);
}

async function flushSave() {
  clearTimeout(saveTimer);
  const id = selectedId;
  const patch = pendingPatch;
  pendingPatch = {};
  if (!id || !Object.keys(patch).length) return;
  try {
    const task = await api.update(id, patch);
    if (!task) return;
    const at = tasks.findIndex((x) => x.task_id === id);
    if (at !== -1) tasks[at] = task;
    // Structural fields change where the task belongs: reload the view.
    if ('due_date' in patch || 'due_time' in patch || 'list_id' in patch || 'priority' in patch) {
      await reload();
    } else {
      renderStage();
      void loadLists();
    }
    if (selectedId === id && ('due_date' in patch || 'due_time' in patch || 'remind' in patch || 'remind_at' in patch || 'repeat' in patch)) {
      renderDetail(task);
    }
  } catch (e) {
    fail(e, 'plugin.tasks.toast.saveFailed', 'Could not save');
  }
}

function detailField(labelKey, fallback, control) {
  const f = field({ label: t(labelKey, null, fallback), control });
  f.classList.add('tasks-field');
  return f;
}

function renderDetail(task) {
  if (!detailBodyEl) return;
  detailBodyEl.textContent = '';
  shellEl?.classList.toggle('has-detail', !!task);
  detailBarEl.querySelectorAll('.tasks-detail-action').forEach((n) => n.remove());
  if (!task) {
    detailBodyEl.appendChild(emptyState({ icon: 'ui/check', title: t('plugin.tasks.empty.select', null, 'Select a task') }));
    return;
  }
  const actions = el('div', 'tasks-detail-action tasks-detail-actions');
  const doneBtn = toolButton('ui/check', task.completed
    ? t('plugin.tasks.action.reopen', null, 'Mark as not done')
    : t('plugin.tasks.action.complete', null, 'Mark as done'), () => void toggleDone(task));
  doneBtn.setAttribute('aria-pressed', String(!!task.completed));
  doneBtn.classList.toggle('is-on', !!task.completed);
  const delBtn = toolButton('ui/trash', t('plugin.tasks.action.delete', null, 'Delete task'), () => void removeTask(task), { danger: true });
  const closeBtn = toolButton('ui/close', t('plugin.tasks.action.close', null, 'Close'), closeDetail, { className: 'tasks-detail-close' });
  actions.append(doneBtn, delBtn, closeBtn);
  detailBarEl.appendChild(actions);

  const title = input({ value: task.title, maxlength: 300, label: t('plugin.tasks.field.title', null, 'Title'), className: 'tasks-detail-title' });
  title.addEventListener('input', () => { if (title.value.trim()) queueSave({ title: title.value.trim() }); });
  title.addEventListener('change', () => { if (title.value.trim()) queueSave({ title: title.value.trim() }, { now: true }); else title.value = task.title; });
  title.addEventListener('keydown', (e) => { if (e.key === 'Enter') title.blur(); });

  const notes = textarea({ value: task.notes, rows: 4, placeholder: t('plugin.tasks.field.notes', null, 'Notes') });
  notes.setAttribute('aria-label', t('plugin.tasks.field.notes', null, 'Notes'));
  notes.classList.add('tasks-detail-notes');
  notes.addEventListener('input', () => queueSave({ notes: notes.value }));
  notes.addEventListener('change', () => queueSave({ notes: notes.value }, { now: true }));

  /* When */
  const due = input({ type: 'date', value: task.due_date });
  due.addEventListener('change', () => queueSave({ due_date: due.value }, { now: true }));
  const time = input({ type: 'time', value: task.due_time });
  time.addEventListener('change', () => queueSave({ due_time: time.value }, { now: true }));
  const when = el('div', 'tasks-field-row');
  when.append(
    detailField('plugin.tasks.field.due', 'Due date', due),
    detailField('plugin.tasks.field.time', 'Time', time),
  );

  /* Priority */
  const prio = segmented({
    label: t('plugin.tasks.field.priority', null, 'Priority'),
    value: String(task.priority || 0),
    options: [0, 1, 2, 3].map((n) => ({ value: String(n), label: priorityLabel(n, t) })),
    onChange: (v) => queueSave({ priority: Number(v) }, { now: true }),
  });

  /* List */
  const listSel = selectControl({
    label: t('plugin.tasks.field.list', null, 'List'),
    value: task.list_id,
    options: lists.map((l) => ({ value: l.list_id, label: listName(l) })),
    onChange: (v) => queueSave({ list_id: v }, { now: true }),
  });

  /* Repeat */
  const repeatSel = selectControl({
    label: t('plugin.tasks.field.repeat', null, 'Repeat'),
    value: task.repeat?.unit || '',
    options: [
      { value: '', label: t('plugin.tasks.repeat.none', null, 'Never') },
      ...REPEAT_UNITS.map((u) => ({ value: u, label: repeatLabel({ unit: u, interval: 1 }, t) })),
    ],
  });
  const every = input({ type: 'number', min: 1, max: 999, step: 1, value: String(task.repeat?.interval || 1), label: t('plugin.tasks.field.every', null, 'Every'), inputMode: 'numeric' });
  every.classList.add('tasks-every');
  const everyField = detailField('plugin.tasks.field.every', 'Every', every);
  everyField.hidden = !task.repeat;
  const saveRepeat = () => {
    const unit = repeatSel.value;
    everyField.hidden = !unit;
    queueSave({ repeat: unit ? { unit, interval: Math.max(1, Number(every.value) || 1) } : 'none' }, { now: true });
  };
  repeatSel.addEventListener('change', saveRepeat);
  every.addEventListener('change', saveRepeat);
  const repeatRow = el('div', 'tasks-field-row');
  repeatRow.append(detailField('plugin.tasks.field.repeat', 'Repeat', repeatSel), everyField);

  /* Reminder */
  const remindAt = input({ type: 'datetime-local', value: toLocalInput(task.remind_at), label: t('plugin.tasks.field.remindAt', null, 'Reminder') });
  remindAt.classList.add('tasks-remind-at');
  remindAt.hidden = !task.remind_at;
  const remindRow = toggleRow({
    label: t('plugin.tasks.field.remind', null, 'Remind me'),
    checked: !!task.remind_at,
    onChange: (on) => {
      remindAt.hidden = !on;
      if (on) queueSave(task.due_date || due.value ? { remind: true } : { remind_at: localNowPlus(60) }, { now: true });
      else queueSave({ remind: false }, { now: true });
    },
  });
  remindAt.addEventListener('change', () => { if (remindAt.value) queueSave({ remind_at: remindAt.value }, { now: true }); });

  /* Steps */
  const steps = el('div', 'tasks-steps');
  steps.setAttribute('role', 'list');
  const stepsState = (task.subtasks || []).map((s) => ({ subtask_id: s.subtask_id, title: s.title, done: s.done }));
  const saveSteps = () => queueSave({ subtasks: stepsState.map((s) => ({ ...s })) }, { now: true });
  const paintSteps = () => {
    steps.textContent = '';
    stepsState.forEach((s, i) => {
      const row = el('div', 'tasks-step');
      row.setAttribute('role', 'listitem');
      if (s.done) row.classList.add('is-done');
      const box = checkbox({ checked: s.done, onChange: (v) => { s.done = v; row.classList.toggle('is-done', v); saveSteps(); } });
      box.classList.add('tasks-step-check');
      box.setAttribute('aria-label', s.title);
      const name = input({ value: s.title, maxlength: 300, label: t('plugin.tasks.field.subtasks', null, 'Steps') });
      name.classList.add('tasks-step-title');
      name.addEventListener('change', () => {
        const v = name.value.trim();
        if (v) { s.title = v; saveSteps(); } else { name.value = s.title; }
      });
      const rm = toolButton('ui/close', t('plugin.tasks.action.removeSubtask', null, 'Remove step'), () => {
        stepsState.splice(i, 1);
        paintSteps();
        saveSteps();
      });
      row.append(box, name, rm);
      steps.appendChild(row);
    });
  };
  paintSteps();
  const addStep = input({ placeholder: t('plugin.tasks.action.addSubtask', null, 'Add a step'), maxlength: 300, label: t('plugin.tasks.action.addSubtask', null, 'Add a step') });
  addStep.classList.add('tasks-step-add');
  addStep.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const v = addStep.value.trim();
    if (!v) return;
    stepsState.push({ title: v, done: false });
    addStep.value = '';
    paintSteps();
    saveSteps();
  });

  const stepsSection = el('div', 'tasks-steps-section');
  stepsSection.append(eyebrow(t('plugin.tasks.field.subtasks', null, 'Steps')), steps, addStep);

  detailBodyEl.append(
    title,
    notes,
    when,
    detailField('plugin.tasks.field.priority', 'Priority', prio),
    detailField('plugin.tasks.field.list', 'List', listSel),
    repeatRow,
    remindRow,
    remindAt,
    stepsSection,
  );
}

function localNowPlus(minutes) {
  const d = new Date(Date.now() + minutes * 60000);
  return `${isoDate(d)}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

async function removeTask(task) {
  if (!await confirmDialog(t('plugin.tasks.confirm.deleteTask', { title: task.title }, 'Delete "{title}"?'))) return;
  try {
    pendingPatch = {};
    await api.remove(task.task_id);
    if (selectedId === task.task_id) closeDetail();
    await reload();
    toast(t('plugin.tasks.toast.deleted', null, 'Task deleted'), { type: 'info' });
  } catch (e) {
    fail(e, 'plugin.tasks.toast.saveFailed', 'Could not save');
  }
}

/* ── Lists ──────────────────────────────────────────────────── */

function openListDialog(list = null) {
  let color = list?.color || '';
  let iconName = list?.icon || 'ui/list';
  const name = input({ value: list?.name || '', maxlength: 60, placeholder: t('plugin.tasks.list.namePlaceholder', null, 'Groceries') });
  const colors = swatches({
    label: t('plugin.tasks.list.color', null, 'Colour'),
    value: color,
    options: [
      { value: '', label: t('plugin.tasks.color.none', null, 'No colour') },
      ...LIST_COLORS.map((c) => ({ value: c, color: `var(--tasks-c-${c})`, label: t(`plugin.tasks.color.${c}`, null, c) })),
    ],
    onChange: (v) => { color = v; },
  });
  const icons = el('div', 'tasks-icon-grid');
  icons.setAttribute('role', 'radiogroup');
  icons.setAttribute('aria-label', t('plugin.tasks.list.icon', null, 'Icon'));
  const iconButtons = LIST_ICONS.map((opt) => {
    const b = controlButton();
    b.classList.add('tasks-icon-choice');
    b.appendChild(icon(opt.icon, { size: 18 }));
    const label = t(opt.labelKey, null, opt.fallback);
    b.title = label;
    b.setAttribute('aria-label', label);
    b.setAttribute('role', 'radio');
    b.addEventListener('click', () => {
      iconName = opt.icon;
      iconButtons.forEach((x) => {
        x.setAttribute('aria-checked', String(x === b));
        x.tabIndex = x === b ? 0 : -1;
      });
    });
    b.addEventListener('keydown', (e) => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const next = iconButtons[(iconButtons.indexOf(b) + step + iconButtons.length) % iconButtons.length];
      next.focus();
      next.click();
    });
    b.setAttribute('aria-checked', String(opt.icon === iconName));
    b.tabIndex = opt.icon === iconName ? 0 : -1;
    icons.appendChild(b);
    return b;
  });

  const actions = el('div', 'ui-row tasks-dialog-actions');
  const cancel = button({ icon: 'ui/close', label: t('plugin.tasks.list.cancel', null, 'Cancel'), variant: 'ghost', size: 'sm' });
  const save = button({ icon: 'ui/check', label: t('plugin.tasks.list.save', null, 'Save'), variant: 'primary', size: 'sm' });
  actions.append(cancel, save);

  const dlg = modal({
    title: list ? t('plugin.tasks.action.editList', null, 'Edit list') : t('plugin.tasks.action.newList', null, 'New list'),
    body: [
      field({ label: t('plugin.tasks.list.name', null, 'Name'), control: name }),
      field({ label: t('plugin.tasks.list.color', null, 'Colour'), control: colors }),
      field({ label: t('plugin.tasks.list.icon', null, 'Icon'), control: icons }),
      actions,
    ],
  });
  const submit = async () => {
    const value = name.value.trim();
    if (!value) { name.focus(); return; }
    try {
      const saved = list
        ? await api.updateList(list.list_id, { name: value, color, icon: iconName })
        : await api.createList({ name: value, color, icon: iconName });
      dlg.close();
      await loadLists();
      if (saved?.list_id) go('list', saved.list_id);
    } catch (e) {
      fail(e, 'plugin.tasks.toast.saveFailed', 'Could not save');
    }
  };
  cancel.addEventListener('click', () => dlg.close());
  save.addEventListener('click', () => void submit());
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') void submit(); });
  dlg.open();
  setTimeout(() => name.focus(), 50);
}

async function removeList(list) {
  if (!await confirmDialog(t('plugin.tasks.confirm.deleteList', { name: list.name }, 'Delete the list "{name}"? Its tasks move to the Inbox.'))) return;
  try {
    await api.deleteList(list.list_id);
    current = { kind: 'list', id: 'inbox' };
    await reload();
    renderStageChrome();
    toast(t('plugin.tasks.toast.listDeleted', null, 'List deleted'), { type: 'info' });
  } catch (e) {
    fail(e, 'plugin.tasks.toast.saveFailed', 'Could not save');
  }
}

/* ── New task from anywhere ─────────────────────────────────── */

function focusQuickAdd() {
  if (current.id === 'completed' || current.kind === 'search') go('list', 'inbox');
  nav?.show('stage');
  setTimeout(() => quickInput?.focus(), 60);
}

/* ── Tile lifecycle ─────────────────────────────────────────── */

/** A list's actions: in the stacked stage's pane bar, else after the quick-add row's +. */
function placeStageActions(stacked) {
  const host = stacked ? stageHeadTitleEl?.parentElement : quickRowEl;
  if (host && stageActionsEl && stageActionsEl.parentElement !== host) host.appendChild(stageActionsEl);
}

function ensureStylesheet() {
  const id = 'tasks-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = new URL('./plugin.css', import.meta.url).href;
  document.head.appendChild(link);
}

export function mountTasksTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();

  tileEl = el('section', 'tile tasks-tile');
  tileEl.dataset.plugin = TASKS_PLUGIN;

  /* Window bar: the search, then New task (the primary action) and New
     list. The sections stay in the rail, they are nested with the lists. */
  const bar = el('div', 'tasks-bar');
  bar.dataset.windowBar = '';
  const newTaskLabel = t('plugin.tasks.action.newTask', null, 'New task');
  const newListLabel = t('plugin.tasks.action.newList', null, 'New list');
  searchEl = searchBar({
    placeholder: t('plugin.tasks.search.placeholder', null, 'Search tasks'),
    onInput: (v) => {
      query = v.trim();
      if (query) {
        current = { kind: 'search', id: 'search' };
        renderRail();
        renderStageChrome();
        void loadTasks();
      } else if (current.kind === 'search') {
        go('view', 'today', { open: false });
      }
    },
    onClear: () => { query = ''; if (current.kind === 'search') go('view', 'today', { open: false }); },
  });
  searchEl.classList.add('tasks-search');
  searchEl.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && query) nav?.show('stage'); });
  bar.append(
    searchEl,
    button({ icon: 'ui/plus', label: newTaskLabel, variant: 'primary', size: 'sm', onClick: focusQuickAdd }),
    toolButton('ui/folder-plus', newListLabel, () => openListDialog()),
  );
  tileEl.appendChild(bar);

  shellEl = el('div', 'tasks-shell');

  /* Rail */
  railEl = el('nav', 'tasks-rail');
  railEl.setAttribute('aria-label', t('plugin.tasks.rail.lists', null, 'Lists'));
  railListEl = el('div', 'tasks-rail-list');
  railEl.append(railListEl);

  /* Stage. Its head is the stacked pane's bar (Back, the view's name, the
     list's actions); side by side it is hidden and the list's actions sit
     at the end of the quick-add row. */
  stageEl = el('main', 'tasks-stage');
  const stageHead = el('div', 'tasks-stage-head');
  stageHead.dataset.paneBar = '';
  stageHeadTitleEl = el('span', 'tasks-stage-head-title');
  stageActionsEl = el('div', 'tasks-stage-actions');
  stageHead.append(stageHeadTitleEl);
  scrollEl = el('div', 'tasks-scroll');
  const quick = el('form', 'tasks-quick');
  quick.addEventListener('submit', (e) => { e.preventDefault(); void quickAdd(); });
  quickInput = input({
    placeholder: t('plugin.tasks.quick.placeholder', null, 'Add a task'),
    label: newTaskLabel,
    maxlength: 500,
    autocomplete: 'off',
    onInput: onQuickInput,
  });
  quickInput.classList.add('tasks-quick-input');
  const addBtn = toolButton('ui/plus', newTaskLabel, () => void quickAdd());
  addBtn.type = 'submit';
  quickPreviewEl = el('div', 'tasks-quick-preview');
  quickPreviewEl.hidden = true;
  quickRowEl = el('div', 'tasks-quick-row');
  quickRowEl.append(quickInput, addBtn, stageActionsEl);
  quick.append(quickRowEl, quickPreviewEl);
  listEl = el('div', 'tasks-list');
  scrollEl.append(quick, listEl);
  stageEl.append(stageHead, scrollEl);

  /* Detail */
  detailEl = el('aside', 'tasks-detail');
  detailBarEl = el('div', 'tasks-detail-bar');
  detailBarEl.dataset.paneBar = '';
  detailBodyEl = el('div', 'tasks-detail-body');
  detailEl.append(detailBarEl, detailBodyEl);

  shellEl.append(railEl, stageEl, detailEl);
  tileEl.appendChild(shellEl);

  undoEl = el('div', 'tasks-undo');
  undoEl.setAttribute('role', 'status');
  undoEl.hidden = true;
  tileEl.appendChild(undoEl);

  nav = paneStack(shellEl, {
    panes: [
      { id: 'rail', el: railEl },
      { id: 'stage', el: stageEl },
      { id: 'detail', el: detailEl },
    ],
    compactWhen: ({ width, phone }) => phone || (width > 0 && width <= 760),
    onChange: ({ id, stacked }) => {
      placeStageActions(stacked);
      // Back from the detail closes the task.
      if (stacked && id !== 'detail' && selectedId) {
        flushSave();
        selectedId = null;
        shellEl?.classList.remove('has-detail');
        listEl?.querySelectorAll('.tasks-row.is-selected').forEach((r) => r.classList.remove('is-selected'));
      }
    },
  });
  // Open on the tasks, not on the rail: Back shows the lists.
  nav.show('stage');

  renderRail();
  renderStageChrome();
  renderDetail(null);
  void reload().then(() => {
    const id = takePendingFocus();
    if (id) void focusTask(id);
  });
  refreshTimer = setInterval(() => {
    if (!document.hidden && !Object.keys(pendingPatch).length) void reload();
  }, 60000);
  return tileEl;
}

export function unmountTasksTile() {
  flushSave();
  clearInterval(refreshTimer);
  refreshTimer = null;
  clearTimeout(previewTimer);
  hideUndo();
  nav?.destroy();
  nav = null;
  tileEl?.remove();
  tileEl = null;
  shellEl = railEl = railListEl = stageEl = stageHeadTitleEl = stageActionsEl = quickRowEl = searchEl = null;
  scrollEl = listEl = quickInput = quickPreviewEl = detailEl = detailBodyEl = detailBarEl = undoEl = null;
  selectedId = null;
}

export function getTasksTileElement() {
  return tileEl;
}

/* ── AI and reminder wiring ─────────────────────────────────── */

function onAgentActions(e) {
  const acts = (e.detail || []).filter((a) => /^tasks_/.test(a?.action || ''));
  if (!acts.length || !tileEl) return;
  const touched = acts.map((a) => a.data?.task_id || a.data?.task?.task_id).find(Boolean);
  if (touched && acts.some((a) => a.action === 'tasks_add' || a.action === 'tasks_update')) {
    selectedId = touched;
  }
  void reload();
}

function onTasksChanged() {
  if (tileEl) void reload();
}

/* Another app asks to show one task: `plugin:focus` with
   `{ name: 'tasks', task_id }` (Calendar, a pushed reminder, the desktop
   search). A request that
   arrives before the window mounts waits for it. */
let pendingFocusId = null;

async function focusTask(id) {
  if (!id) return;
  if (!tileEl) {
    pendingFocusId = id;
    return;
  }
  pendingFocusId = null;
  if (tasks.some((x) => x.task_id === id)) {
    openTask(id);
    return;
  }
  try {
    const res = await apiFetch(`/api/tasks/items/${encodeURIComponent(id)}`);
    const task = res?.data;
    if (!task || !tileEl) return;
    selectedId = id;
    if (task.list_id) current = { kind: 'list', id: task.list_id };
    renderRail();
    renderStageChrome();
    await loadTasks();
    if (tileEl) openTask(id);
  } catch (_) { /* the task is gone */ }
}

function onFocus(e) {
  if (e.detail?.name !== 'tasks') return;
  const id = e.detail.task_id;
  if (typeof id !== 'string' || !id) return;
  // The same hand-off may also wait in `__pendingPluginFocus` (launcher,
  // desktop search): take it here so the next mount does not open it again.
  if (tileEl && window.__pendingPluginFocus?.name === 'tasks') window.__pendingPluginFocus = null;
  void focusTask(id);
}

/** A hand-off left for a window that was not mounted yet (core's pushed
 *  notifications set `window.__pendingPluginFocus`). */
function takePendingFocus() {
  const pending = window.__pendingPluginFocus;
  if (pending?.name === 'tasks' && typeof pending.task_id === 'string') {
    window.__pendingPluginFocus = null;
    if (Date.now() - (pending.ts || 0) < 60000) pendingFocusId = pending.task_id;
  }
  return pendingFocusId;
}

let wired = false;
export function wireTasksEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', onAgentActions);
  window.addEventListener('tasks:changed', onTasksChanged);
  window.addEventListener('plugin:focus', onFocus);
}

export function tasksContextMenu() {
  return [
    { type: 'item', label: t('plugin.tasks.action.newTask', null, 'New task'), icon: 'ui/plus', onClick: () => focusQuickAdd() },
    { type: 'item', label: t('plugin.tasks.action.newList', null, 'New list'), icon: 'ui/folder-plus', onClick: () => openListDialog() },
    { type: 'separator' },
    { type: 'item', label: t('plugin.tasks.action.refresh', null, 'Refresh'), icon: 'ui/refresh', onClick: () => void reload() },
  ];
}

export default {
  name: 'tasks',
  icon: 'ui/check',
  mount: mountTasksTile,
  unmount: unmountTasksTile,
  getElement: getTasksTileElement,
  wireEvents: wireTasksEvents,
  contextMenu: tasksContextMenu,
};
