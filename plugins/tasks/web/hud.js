/**
 * hud.js — Tasks reminders on the desktop.
 *
 * Loaded by core's `pluginHud.js` whenever the Tasks plugin is installed,
 * window open or not. It adds nothing to the top bar: the plugin process
 * fires reminders when their moment comes (src/reminders.rs) and this
 * module collects the fired ones, shows each as a desktop notification
 * with Done and Snooze actions, and acknowledges it so no other desktop
 * shows it again. A hidden page leaves them waiting until it is visible.
 *
 * On a server that pushes plugin notifications (`plugin-notify` in
 * `/api/system/version`) the process pushes each reminder when it fires:
 * this module takes that `plugin:notify` event and collects at once, and
 * does not poll (it also collects when the page becomes visible and when the
 * push stream reconnects). On an older server it polls every 15 seconds.
 *
 * A notification's action completes or snoozes the task through the
 * plugin's routes, then sends `tasks:changed` so an open Tasks window
 * reloads.
 */
import { notify } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';

const POLL_MS = 15 * 1000;
const SNOOZE_MINUTES = 10;

let timer = null;
let busy = false;
let wired = false;

/** Does this server push plugin notifications? */
async function serverPushes() {
  try {
    const res = await apiFetch('/api/system/version', { authRedirect: false });
    return Array.isArray(res?.data?.capabilities) && res.data.capabilities.includes('plugin-notify');
  } catch (_) {
    return false;
  }
}

function body(task) {
  const parts = [task.title];
  if (task.due_time) parts.push(t('plugin.tasks.notify.due', { time: task.due_time }, 'Due {time}'));
  if (task.list_id !== 'inbox' && task.list_name) parts.push(task.list_name);
  return parts.join(' · ');
}

let again = false;

async function poll() {
  if (document.hidden) return;
  if (busy) {
    again = true; // a push landed mid-request: look once more after it
    return;
  }
  busy = true;
  try {
    const res = await apiFetch('/api/tasks/reminders/pending', { authRedirect: false });
    const reminders = res?.data?.reminders || [];
    if (!reminders.length) return;
    for (const task of reminders) {
      notify({
        app: t('plugin.tasks.app', null, 'Tasks'),
        title: t('plugin.tasks.notify.reminder', null, 'Reminder'),
        body: body(task),
        icon: 'ui/check',
        urgency: 'normal',
        timeout: 0,
        actions: [
          { label: t('plugin.tasks.notify.done', null, 'Done'), action: 'tasks:complete' },
          { label: t('plugin.tasks.notify.snooze', null, 'In 10 minutes'), action: 'tasks:snooze' },
        ],
        tasksTaskId: task.task_id,
        plugin: 'tasks',
        open: { task_id: task.task_id },
      });
    }
    await apiFetch('/api/tasks/reminders/ack', {
      method: 'POST',
      authRedirect: false,
      body: JSON.stringify({ ids: reminders.map((r) => r.task_id) }),
    });
  } catch (_) {
    /* signed out or the plugin is restarting: the next poll retries */
  } finally {
    busy = false;
    if (again) {
      again = false;
      void poll();
    }
  }
}

async function onAction(e) {
  const { action, notification } = e.detail || {};
  const id = notification?.tasksTaskId;
  if (!id || !/^tasks:/.test(action || '')) return;
  try {
    if (action === 'tasks:complete') {
      await apiFetch(`/api/tasks/items/${encodeURIComponent(id)}/complete`, { method: 'POST', body: JSON.stringify({ done: true }) });
    } else if (action === 'tasks:snooze') {
      await apiFetch(`/api/tasks/items/${encodeURIComponent(id)}/snooze`, { method: 'POST', body: JSON.stringify({ minutes: SNOOZE_MINUTES }) });
    }
    window.dispatchEvent(new CustomEvent('tasks:changed', { detail: { task_id: id } }));
  } catch (_) {
    /* the task may be gone; nothing to undo */
  }
}

function onVisible() {
  if (!document.hidden) void poll();
}

/** A reminder the process pushed: show it with Done and Snooze now. */
function onPushed(e) {
  if (e.detail?.plugin !== 'tasks') return;
  e.preventDefault();
  void poll();
}

function onStream(e) {
  if (e.detail?.connected) void poll();
}

export function install() {
  if (!wired) {
    wired = true;
    window.addEventListener('app:notification-action', onAction);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('plugin:notify', onPushed);
    window.addEventListener('plugin:notify-state', onStream);
  }
  void poll();
  void serverPushes().then((push) => {
    if (!push && wired && !timer) timer = setInterval(() => void poll(), POLL_MS);
  });
}

export function uninstall() {
  if (timer) clearInterval(timer);
  timer = null;
  if (wired) {
    wired = false;
    window.removeEventListener('app:notification-action', onAction);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('plugin:notify', onPushed);
    window.removeEventListener('plugin:notify-state', onStream);
  }
}

export default { install, uninstall };
