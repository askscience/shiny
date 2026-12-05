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

async function poll() {
  if (busy || document.hidden) return;
  if (skip > 0) { skip -= 1; return; }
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
        calendarDate: r.date,
      });
    }
  } catch (_) {
    // Signed out, or the plugin is restarting: back off a little each time.
    failures = Math.min(failures + 1, MAX_BACKOFF);
    skip = failures;
  } finally {
    busy = false;
  }
}

async function onAction(e) {
  const { action } = e.detail || {};
  if (action !== 'calendar:open') return;
  try {
    const { openPlugin } = await import('../../js/hudPlugins.js');
    await openPlugin('calendar');
  } catch (_) {
    window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: 'calendar' } }));
  }
}

function onVisible() {
  if (!document.hidden) void poll();
}

export function install() {
  if (!wired) {
    wired = true;
    window.addEventListener('app:notification-action', onAction);
    document.addEventListener('visibilitychange', onVisible);
  }
  if (!timer) timer = setInterval(() => void poll(), POLL_MS);
  void poll();
}

export function uninstall() {
  if (timer) clearInterval(timer);
  timer = null;
  if (wired) {
    wired = false;
    window.removeEventListener('app:notification-action', onAction);
    document.removeEventListener('visibilitychange', onVisible);
  }
}

export default { install, uninstall };
