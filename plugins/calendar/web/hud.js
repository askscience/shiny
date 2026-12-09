/**
 * hud.js — Calendar reminders on the desktop.
 *
 * Loaded by core's `pluginHud.js` whenever the Calendar plugin is
 * installed, window open or not. It adds nothing to the top bar: the plugin
 * process decides which reminders are due and records them
 * (src/reminders.rs); this module collects the recorded ones from
 * GET /api/calendar/reminders/due (which marks them delivered) and shows
 * each as a notification with an Open action. A hidden page leaves them
 * waiting until it is visible.
 *
 * On a server that pushes plugin notifications (`plugin-notify` in
 * `/api/system/version`) the process pushes each reminder when it records
 * it: this module takes that `plugin:notify` event (core draws no banner of
 * its own), collects at once and does not poll; it also collects when the
 * page becomes visible and when the push stream reconnects. On an older
 * server it polls every 30 seconds.
 */
import { notify } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';

const POLL_MS = 30 * 1000;
const MAX_BACKOFF = 10;

let timer = null;
let busy = false;
let wired = false;
let skip = 0;
let failures = 0;
let again = false;

/** Does this server push plugin notifications? */
async function serverPushes() {
  try {
    const res = await apiFetch('/api/system/version', { authRedirect: false });
    return Array.isArray(res?.data?.capabilities) && res.data.capabilities.includes('plugin-notify');
  } catch (_) {
    return false;
  }
}

function startsIn(r) {
  if (r.all_day || !r.start_time) return null;
  const [h, m] = r.start_time.split(':').map(Number);
  const [y, mo, d] = r.date.split('-').map(Number);
  const start = new Date(y, mo - 1, d, h, m);
  return Math.round((start.getTime() - Date.now()) / 60000);
}

function titleFor(r) {
  const mins = startsIn(r);
  if (mins == null) {
    return r.minutes === 0
      ? t('plugin.calendar.notify.today', null, 'Today')
      : t('plugin.calendar.notify.upcoming', null, 'Coming up');
  }
  if (mins <= 0) return t('plugin.calendar.notify.now', null, 'Starting now');
  if (mins <= 60) return t('plugin.calendar.notify.soon', { minutes: mins }, 'In {minutes} min');
  return t('plugin.calendar.notify.upcoming', null, 'Coming up');
}

function bodyFor(r) {
  const parts = [r.title];
  if (r.all_day || !r.start_time) parts.push(`${r.date}`);
  else {
    const today = new Date();
    const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    parts.push(r.date === iso ? r.start_time : `${r.date} ${r.start_time}`);
  }
  if (r.location) parts.push(r.location);
  return parts.join(' · ');
}

async function poll({ now = false } = {}) {
  if (document.hidden) return;
  if (busy) {
    if (now) again = true; // a push landed mid-request: look once more after it
    return;
  }
  if (skip > 0 && !now) { skip -= 1; return; }
  busy = true;
  try {
    const res = await apiFetch('/api/calendar/reminders/due', { authRedirect: false });
    failures = 0;
    for (const r of res?.data?.reminders || []) {
      notify({
        app: t('plugin.calendar.app', null, 'Calendar'),
        title: titleFor(r),
        body: bodyFor(r),
        icon: 'ui/calendar',
        urgency: 'normal',
        timeout: 0,
        actions: [{ label: t('plugin.calendar.notify.open', null, 'Open'), action: 'calendar:open' }],
        // A click opens this event on its day (Calendar's `event_id` hand-off).
        plugin: 'calendar',
        open: { event_id: r.event_id, date: r.date },
      });
    }
  } catch (_) {
    // Signed out, or the plugin is restarting: back off a little each time.
    failures = Math.min(failures + 1, MAX_BACKOFF);
    skip = failures;
  } finally {
    busy = false;
    if (again) {
      again = false;
      void poll({ now: true });
    }
  }
}

async function onAction(e) {
  const { action, notification } = e.detail || {};
  if (action !== 'calendar:open') return;
  const open = notification?.open && typeof notification.open === 'object' ? notification.open : {};
  try {
    const { openPluginWith } = await import('../../js/pluginNotify.js');
    await openPluginWith('calendar', open);
  } catch (_) {
    window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { ...open, name: 'calendar' } }));
  }
}

function onVisible() {
  if (!document.hidden) void poll();
}

/** A reminder the process pushed: collect and show it now. */
function onPushed(e) {
  if (e.detail?.plugin !== 'calendar') return;
  e.preventDefault();
  void poll({ now: true });
}

function onStream(e) {
  if (e.detail?.connected) void poll({ now: true });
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
