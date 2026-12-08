/**
 * notifications — GNOME-style desktop notifications.
 *
 * A single unified banner renderer used by the core and every plugin. Banners
 * stack top-center just below the HUD, show an app/plugin icon, a title
 * (summary), a body, optional action buttons, and dismiss on click or after
 * their urgency-based timeout. Critical notifications stay until dismissed.
 *
 * Two entry points:
 *   - `notify({ title, body, urgency, icon, app, actions, timeout })`
 *   - the global `app:notify` CustomEvent (detail = the same options object)
 *
 * `icon` may be a theme icon path (e.g. `"ui/mail"`) or an already-built
 * element (the app layer passes a plugin icon element in).
 *
 * Opening what a notification is about: a notification with a target is
 * clickable. Its body click dispatches `app:notification-open`
 * (`{ id, notification }`) and the app layer's notification center
 * (web/js/notificationCenter.js) opens it. Targets, first match wins:
 *   - `onOpen`  a function (this page only, not kept in the history)
 *   - `action`  an action string, re-dispatched as `app:notification-action`
 *               exactly like an action button
 *   - `plugin`  (+ `open`) open that plugin's window, handing it `open`
 *               on `plugin:focus`
 *   - `core`    (+ `section`) open a core window (e.g. `'plugins'`)
 *
 * Every notification is also announced once as `app:notification-posted`
 * (`{ id, notification }`), shown or not, so the center can keep a history.
 * `history: false` keeps one out of it (an approval prompt, a progress
 * banner that means nothing later).
 */

import { icon } from '../icon.js';
import { t } from '../../js/i18n.js';

const URGENCY_TIMEOUT = { low: 4000, normal: 7000, critical: 0 };

let container = null;
let seq = 0;

/* Quiet mode (Do not disturb): while something records the screen, banners
   are held instead of shown, so they never end up in the video, and come
   back when it stops. Owners are counted, so two recorders can overlap. */
const quietOwners = new Set();
let held = [];

/** Hold banners while `on` for `owner`; releasing the last owner shows them. */
export function setQuiet(on, owner = 'default') {
  if (on) quietOwners.add(owner);
  else quietOwners.delete(owner);
  document.documentElement.toggleAttribute('data-quiet', quietOwners.size > 0);
  if (!quietOwners.size && held.length) {
    const flush = held.slice(-5);
    held = [];
    for (const o of flush) notify(o);
  }
}

export function isQuiet() {
  return quietOwners.size > 0;
}

/* Do not disturb (the user's switch in the notification center): banners
   are not shown, only recorded, and are not replayed later. Critical ones
   (an alarm ringing) still show. */
let dnd = false;

export function setDoNotDisturb(on) {
  dnd = !!on;
  document.documentElement.toggleAttribute('data-dnd', dnd);
}

export function isDoNotDisturb() {
  return dnd;
}

/** Does this notification point at something to open? */
export function isOpenable(opts) {
  return !!(opts && (typeof opts.onOpen === 'function' || opts.action || opts.plugin || opts.core));
}

const posted = new WeakSet();

function ensureContainer() {
  if (container?.parentElement) return container;
  container = document.createElement('div');
  container.className = 'ui-notification-container';
  container.setAttribute('aria-live', 'assertive');
  container.setAttribute('aria-label', t('ui.notifications'));
  document.body.appendChild(container);
  return container;
}

function dismiss(el) {
  if (!el || el.classList.contains('is-leaving')) return;
  el.classList.add('is-leaving');
  setTimeout(() => el.remove(), 260);
}

function buildIcon(iconArg) {
  const wrap = document.createElement('span');
  wrap.className = 'ui-notification-icon';
  if (iconArg instanceof Node) {
    wrap.appendChild(iconArg);
  } else if (typeof iconArg === 'string' && iconArg) {
    wrap.appendChild(icon(iconArg, { size: 18 }));
  } else {
    wrap.classList.add('is-empty');
  }
  return wrap;
}

/**
 * Show a notification banner.
 * @param {object} opts
 * @param {string|null} opts.title     summary headline
 * @param {string}      opts.body      main text
 * @param {string}      opts.urgency   'low' | 'normal' | 'critical'
 * @param {string|Node} opts.icon      theme icon path or an icon element
 * @param {string|null} opts.app       app label shown above the title
 * @param {Array}       opts.actions   [{ label, action }]
 * @param {number|null} opts.timeout   ms before auto-dismiss (0 = sticky)
 * @param {string}      opts.plugin    plugin the notice is about (opens it)
 * @param {object}      opts.open      hand-off args for that plugin's window
 * @param {string}      opts.action    action dispatched when the body is clicked
 * @param {Function}    opts.onOpen    called when the body is clicked
 * @param {string}      opts.core      core window to open (`section` optional)
 * @param {boolean}     opts.history   false = not kept in the history
 */
export function notify(opts = {}) {
  if (!opts || typeof opts !== 'object') opts = {};
  if (!opts.id) opts.id = `notif-${Date.now()}-${++seq}`;
  if (!posted.has(opts)) {
    posted.add(opts);
    window.dispatchEvent(new CustomEvent('app:notification-posted', {
      detail: { id: opts.id, notification: opts },
    }));
  }
  if (dnd && opts.urgency !== 'critical' && !quietOwners.size) return null;
  if (quietOwners.size) {
    held.push(opts);
    if (held.length > 20) held.shift();
    return null;
  }
  const {
    title = null,
    body = '',
    urgency = 'normal',
    icon: iconArg = null,
    app = null,
    actions = [],
    timeout = null,
  } = opts;

  const level = ['low', 'normal', 'critical'].includes(urgency) ? urgency : 'normal';
  const el = document.createElement('article');
  el.className = `ui-notification ui-notification--${level}`;
  el.dataset.id = opts.id;
  const openable = isOpenable(opts);
  if (openable) el.classList.add('is-openable');

  if (iconArg) el.appendChild(buildIcon(iconArg));

  const text = document.createElement('div');
  text.className = 'ui-notification-text';
  if (app) {
    const appEl = document.createElement('span');
    appEl.className = 'ui-notification-app';
    appEl.textContent = app;
    text.appendChild(appEl);
  }
  if (title) {
    const t = document.createElement('p');
    t.className = 'ui-notification-title';
    t.textContent = title;
    text.appendChild(t);
  }
  if (body) {
    const b = document.createElement('p');
    b.className = 'ui-notification-body';
    b.textContent = body;
    text.appendChild(b);
  }
  el.appendChild(text);

  if (actions?.length) {
    const row = document.createElement('div');
    row.className = 'ui-notification-actions';
    for (const a of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ui-notification-action';
      btn.textContent = a.label || a.action;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        dismiss(el);
        window.dispatchEvent(new CustomEvent('app:notification-action', {
          detail: { id: el.dataset.id, action: a.action, notification: opts },
        }));
      });
      row.appendChild(btn);
    }
    el.appendChild(row);
  }

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'ui-notification-close';
  close.setAttribute('aria-label', t('ui.dismissNotification'));
  close.textContent = '\u00d7';
  close.addEventListener('click', (e) => {
    e.stopPropagation();
    dismiss(el);
  });
  el.appendChild(close);

  el.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    dismiss(el);
    if (openable) {
      window.dispatchEvent(new CustomEvent('app:notification-open', {
        detail: { id: opts.id, notification: opts },
      }));
    }
  });

  ensureContainer().appendChild(el);
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('is-in')));

  const ttl = timeout != null ? Number(timeout) : URGENCY_TIMEOUT[level];
  if (ttl > 0) setTimeout(() => dismiss(el), ttl);

  return el;
}

let wired = false;
/** Route the `app:notify` / `app:notification` events into `notify()`. */
export function wireNotificationEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('app:notify', (e) => notify(e.detail || {}));
  window.addEventListener('app:notification', (e) => notify(e.detail || {}));
}
