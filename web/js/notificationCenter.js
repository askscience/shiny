/**
 * notificationCenter.js — the history of notifications and what opens them.
 *
 * Every `notify()` call (web/ui/components/notifications.js) is announced as
 * `app:notification-posted`; this module records it (newest first, the last
 * MAX_ENTRIES, in localStorage so a reload keeps them) and shows the list in
 * a top-bar popover behind the bell (`#hud-notifications`). The bell carries
 * an unread count; opening the panel marks everything read. On a phone the
 * bell moves into the control centre with the rest of `#hud-top`, and the
 * control button shows a dot while something is unread.
 *
 * Opening a notification — a click on its banner (`app:notification-open`)
 * or on its row here — follows its target (see notifications.js):
 * `onOpen` (only while the page that posted it lives), then `action`
 * (re-dispatched as `app:notification-action`, with the caller's own fields
 * restored from the history), then `plugin` (+ `open` hand-off args, through
 * `openPluginWith`), then `core` (+ `section`).
 *
 * The bell-off button in the panel is Do not disturb: banners stop showing
 * (critical ones such as a ringing alarm still do) but keep landing here.
 */

import { emptyState, icon, iconButton, setIcon, setDoNotDisturb, editedLabel } from '../ui/index.js';
import { createMenu } from './menuFactory.js';
import { openPluginWith } from './pluginNotify.js';
import { pluginIconEl } from './pluginIcon.js';
import { t, tp } from './i18n.js';
import {
  addEntry, canOpen, groupByDay, makeEntry, notificationFor, parseHistory, unreadCount,
} from './notificationCenterModel.js';

const STORE_KEY = 'shiny.notifications.v1';
const DND_KEY = 'shiny.notifications.dnd';

let entries = [];
/** id → the live options object (functions and elements survive here only). */
const live = new Map();
let chip = null;
let badgeEl = null;
let bodyEl = null;
let hintEl = null;
let clearBtn = null;
let dndBtn = null;
let dnd = false;

/* ── Storage ───────────────────────────────────────────────── */

function load() {
  try { entries = parseHistory(localStorage.getItem(STORE_KEY)); } catch (_) { entries = []; }
  try { dnd = localStorage.getItem(DND_KEY) === '1'; } catch (_) { dnd = false; }
}

function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(entries)); } catch (_) { /* full or private mode */ }
}

function changed() {
  save();
  syncBadge();
  if (menu.isOpen()) render();
  window.dispatchEvent(new CustomEvent('notifications:changed', { detail: { unread: unreadCount(entries) } }));
}

/* ── Public API ────────────────────────────────────────────── */

/** The history, newest first (copies). */
export function notificationHistory() {
  return entries.map((e) => ({ ...e }));
}

export function removeNotification(id) {
  entries = entries.filter((e) => e.id !== id);
  live.delete(id);
  changed();
}

export function clearNotifications() {
  entries = [];
  live.clear();
  changed();
}

export function markAllRead() {
  if (!entries.some((e) => !e.read)) return;
  entries = entries.map((e) => (e.read ? e : { ...e, read: true }));
  changed();
}

export function setNotificationsDnd(on) {
  dnd = !!on;
  try { localStorage.setItem(DND_KEY, dnd ? '1' : '0'); } catch (_) { /* ignore */ }
  setDoNotDisturb(dnd);
  syncDnd();
}

/** Open what a notification is about (see the header for the order). */
export function openNotification(entry, opts = live.get(entry?.id)) {
  if (!entry && !opts) return false;
  const e = entry || makeEntry(opts) || {};
  if (typeof opts?.onOpen === 'function') {
    try { opts.onOpen(opts); } catch (err) { console.warn('notification onOpen failed', err); }
  } else if (e.action) {
    window.dispatchEvent(new CustomEvent('app:notification-action', {
      detail: { id: e.id, action: e.action, notification: opts || notificationFor(e), source: 'open' },
    }));
  } else if (e.plugin) {
    void openPluginWith(e.plugin, e.open || {});
  } else if (e.core) {
    void import('./tiles.js').then((tiles) => (e.section
      ? tiles.openCoreWindowSection(e.core, e.section)
      : tiles.openCoreWindow(e.core)));
  } else {
    return false;
  }
  if (entry && !entry.read) {
    entries = entries.map((x) => (x.id === entry.id ? { ...x, read: true } : x));
    changed();
  }
  return true;
}

/* ── Events ────────────────────────────────────────────────── */

function onPosted(event) {
  const opts = event.detail?.notification;
  const entry = makeEntry(opts);
  if (!entry) return;
  live.set(entry.id, opts);
  // Seen right away when the panel is already up.
  if (menu.isOpen()) entry.read = true;
  entries = addEntry(entries, entry);
  for (const id of live.keys()) if (!entries.some((e) => e.id === id)) live.delete(id);
  changed();
}

function onOpenEvent(event) {
  const { id, notification } = event.detail || {};
  const entry = entries.find((e) => e.id === id) || null;
  openNotification(entry, notification);
}

/* ── Panel ─────────────────────────────────────────────────── */

const menu = createMenu({
  build: buildPopup,
  align: 'right',
  onOpen: () => {
    render();
    markAllRead();
  },
});

export function toggleNotificationCenter() {
  if (chip) menu.toggle(chip);
}

export function closeNotificationCenter() {
  menu.close();
}

function buildPopup() {
  const popup = document.createElement('div');
  popup.className = 'ui-hud-menu-popup notif-center hidden';
  popup.setAttribute('role', 'dialog');
  popup.setAttribute('aria-label', t('notif.title'));

  const head = document.createElement('div');
  head.className = 'notif-head';
  const meta = document.createElement('div');
  meta.className = 'notif-head-main';
  const title = document.createElement('div');
  title.className = 'notif-head-title';
  title.appendChild(icon('ui/bell', { size: 15 }));
  const label = document.createElement('span');
  label.textContent = t('notif.title');
  title.appendChild(label);
  hintEl = document.createElement('div');
  hintEl.className = 'notif-head-hint';
  meta.append(title, hintEl);

  dndBtn = iconButton({
    icon: 'ui/bell-off',
    label: t('notif.dnd'),
    variant: 'quiet',
    size: 'sm',
    onClick: () => setNotificationsDnd(!dnd),
  });
  dndBtn.classList.add('notif-dnd');
  clearBtn = iconButton({
    icon: 'ui/trash',
    label: t('notif.clear'),
    variant: 'quiet',
    size: 'sm',
    onClick: () => clearNotifications(),
  });
  head.append(meta, dndBtn, clearBtn);

  bodyEl = document.createElement('div');
  bodyEl.className = 'notif-body';
  popup.append(head, bodyEl);
  syncDnd();
  return popup;
}

function syncDnd() {
  if (dndBtn) {
    dndBtn.classList.toggle('is-active', dnd);
    dndBtn.setAttribute('aria-pressed', dnd ? 'true' : 'false');
  }
  if (hintEl) renderHint();
  if (chip) {
    const ic = chip.querySelector('.hud-notif-icon');
    if (ic) setIcon(ic, dnd ? 'ui/bell-off' : 'ui/bell', { size: 20 });
  }
}

function renderHint() {
  hintEl.textContent = dnd
    ? t('notif.dndOn')
    : (entries.length ? tp('notif.count', entries.length) : '');
  hintEl.hidden = !hintEl.textContent;
}

function render() {
  if (!bodyEl) return;
  renderHint();
  clearBtn.disabled = !entries.length;
  bodyEl.textContent = '';
  if (!entries.length) {
    bodyEl.appendChild(emptyState({
      icon: 'ui/bell',
      title: t('notif.empty'),
      body: t('notif.emptyBody'),
    }));
    return;
  }
  const now = Date.now();
  const { today, earlier } = groupByDay(entries, now);
  for (const [key, list] of [['notif.today', today], ['notif.earlier', earlier]]) {
    if (!list.length) continue;
    const h = document.createElement('div');
    h.className = 'notif-group';
    h.textContent = t(key);
    bodyEl.appendChild(h);
    for (const entry of list) bodyEl.appendChild(buildRow(entry, now));
  }
}

function leadingFor(entry) {
  const wrap = document.createElement('span');
  wrap.className = 'notif-row-icon';
  if (entry.plugin) wrap.appendChild(pluginIconEl(entry.plugin, { size: 18 }));
  else wrap.appendChild(icon(entry.icon || 'ui/bell', { size: 16 }));
  return wrap;
}

function buildRow(entry, now) {
  const row = document.createElement('div');
  row.className = 'notif-row';
  row.dataset.id = entry.id;
  if (!entry.read) row.classList.add('is-unread');
  if (entry.urgency === 'critical') row.classList.add('is-critical');
  const openable = canOpen(entry, live.get(entry.id));
  if (openable) {
    row.classList.add('is-openable');
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
  }

  const text = document.createElement('div');
  text.className = 'notif-row-text';
  const top = document.createElement('div');
  top.className = 'notif-row-top';
  const app = document.createElement('span');
  app.className = 'notif-row-app';
  app.textContent = entry.app || '';
  const when = document.createElement('time');
  when.className = 'notif-row-when';
  when.dateTime = new Date(entry.at).toISOString();
  when.textContent = editedLabel(new Date(entry.at), new Date(now));
  top.append(app, when);
  text.appendChild(top);
  if (entry.title) {
    const title = document.createElement('div');
    title.className = 'notif-row-title';
    title.textContent = entry.title;
    text.appendChild(title);
  }
  if (entry.body) {
    const body = document.createElement('div');
    body.className = 'notif-row-body';
    body.textContent = entry.body;
    text.appendChild(body);
  }

  const remove = iconButton({
    icon: 'ui/close',
    label: t('notif.remove'),
    variant: 'quiet',
    size: 'sm',
    onClick: (event) => {
      event?.stopPropagation();
      removeNotification(entry.id);
    },
  });
  remove.classList.add('notif-row-remove');

  row.append(leadingFor(entry), text, remove);
  if (openable) {
    const go = () => {
      closeNotificationCenter();
      openNotification(entry);
    };
    row.addEventListener('click', (event) => {
      if (event.target.closest('button')) return;
      go();
    });
    row.addEventListener('keydown', (event) => {
      if (event.target !== row) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        go();
      }
    });
  }
  return row;
}

/* ── Bell ──────────────────────────────────────────────────── */

function syncBadge() {
  const n = unreadCount(entries);
  if (badgeEl) {
    badgeEl.textContent = n > 99 ? '99+' : String(n);
    badgeEl.hidden = n === 0;
  }
  if (chip) {
    const label = n ? tp('notif.unread', n) : t('notif.title');
    chip.title = label;
    chip.setAttribute('aria-label', label);
  }
  document.documentElement.toggleAttribute('data-notif-unread', n > 0);
}

/**
 * Wire the history and the bell. Called once from app.js before anything
 * can post (so the first notifications of the session are kept too).
 */
export function initNotificationCenter() {
  if (chip) return;
  load();
  setDoNotDisturb(dnd);
  window.addEventListener('app:notification-posted', onPosted);
  window.addEventListener('app:notification-open', onOpenEvent);

  chip = document.getElementById('hud-notifications');
  if (!chip) return;
  badgeEl = document.createElement('span');
  badgeEl.className = 'hud-notif-badge';
  badgeEl.setAttribute('aria-hidden', 'true');
  chip.appendChild(badgeEl);
  chip.setAttribute('aria-haspopup', 'dialog');
  chip.setAttribute('aria-expanded', 'false');
  chip.addEventListener('click', () => toggleNotificationCenter());
  window.addEventListener('locale:change', () => {
    syncBadge();
    if (menu.isOpen()) render();
  });
  syncDnd();
  syncBadge();
}
