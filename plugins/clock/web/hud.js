/**
 * hud.js: the Clock's ringer. Core loads it for the plugin being installed,
 * with or without the window open (see web/js/pluginHud.js), so alarms and
 * timers ring wherever the desktop is showing.
 *
 * The plugin process fires alarms and timers on time (its scheduler writes a
 * "ring"); this module asks `/api/clock/next` what is ringing and when the
 * next thing is due, sleeps until then, and for each ring shows a sticky
 * notification with Stop and Snooze (alarms) or +1 min (timers) while the
 * tone plays. Stop on any screen ends the ring everywhere on the next check.
 *
 * On a server that pushes plugin notifications (`plugin-notify` in
 * `/api/system/version`), the process also pushes each ring the moment it
 * starts: this module takes that `plugin:notify` event, syncs at once and
 * rings, and stops polling for the next due time (it still checks every few
 * seconds while something rings, to hear Stop pressed elsewhere, and catches
 * up whenever the stream reconnects or the page becomes visible). On an older
 * server it polls as before.
 *
 * It adds no top-bar chip: the core clock chip already shows the time. The
 * same route's `next_alarm` is what that chip could show (see docs/routes.md).
 */
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';
import { pluginIconEl } from '../../js/pluginIcon.js';
import { notify } from '../../ui/index.js';
import { ring } from './sounds.js';

/** Poll at least this often when nothing is due sooner (another screen may
 *  have set an alarm). */
const IDLE_POLL_MS = 120000;
/** While something rings, check this often whether it was stopped elsewhere. */
const RINGING_POLL_MS = 10000;
const ALARM_RING_MS = 120000;
const TIMER_RING_MS = 45000;

const active = new Map(); // ring id -> { ring, banner, ringer, observer }
const handled = new Set(); // ring ids this page already answered
let pollTimer = null;
let inflight = false;
let again = false;
let installed = false;
let push = false; // the server pushes rings (see the header)

/** Does this server push plugin notifications? */
async function serverPushes() {
  try {
    const res = await apiFetch('/api/system/version', { authRedirect: false });
    return Array.isArray(res?.data?.capabilities) && res.data.capabilities.includes('plugin-notify');
  } catch (_) {
    return false;
  }
}

function schedule(delay) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => void sync(), Math.max(400, delay));
}

async function post(path, method, body) {
  try {
    await apiFetch(path, { method, body: JSON.stringify(body || {}) });
  } catch (err) {
    console.warn('clock: ring action failed', err);
  }
}

function titleFor(r) {
  if (r.label) return r.label;
  return r.kind === 'timer' ? t('plugin.clock.ring.timer', null, 'Timer') : t('plugin.clock.ring.alarm', null, 'Alarm');
}

function bodyFor(r) {
  if (r.kind === 'timer') return t('plugin.clock.ring.timerDone', null, 'Time is up');
  const d = new Date(r.fired_at);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return t('plugin.clock.ring.alarmAt', { time: `${hh}:${mm}` }, 'Alarm for {time}');
}

/** Stop ringing here; `removeBanner` also takes the notification down. */
function stopLocal(id, { removeBanner = false } = {}) {
  const entry = active.get(id);
  if (!entry) return;
  active.delete(id);
  entry.ringer.stop();
  entry.observer?.disconnect();
  if (removeBanner && entry.banner?.isConnected) {
    entry.banner.classList.add('is-leaving');
    setTimeout(() => entry.banner.remove(), 260);
  }
}

/** Answer a ring: `dismiss`, `snooze` or `extend` (a timer's +1 min). */
function answer(id, op) {
  const entry = active.get(id);
  handled.add(id);
  stopLocal(id, { removeBanner: true });
  const r = entry?.ring;
  let done;
  if (op === 'extend' && r?.kind === 'timer') {
    done = post(`/api/clock/timers/${encodeURIComponent(r.ref_id)}`, 'PUT', { op: 'extend', ms: 60000 });
  } else {
    done = post(`/api/clock/rings/${encodeURIComponent(id)}`, 'POST', { op });
  }
  void done.then(() => {
    window.dispatchEvent(new CustomEvent('clock:changed', { detail: { source: 'hud' } }));
    schedule(300);
  });
}

function start(r) {
  const ringer = ring(r.sound, { maxMs: r.kind === 'timer' ? TIMER_RING_MS : ALARM_RING_MS });
  const actions = [];
  if (r.kind === 'alarm' && r.snooze_minutes > 0) {
    actions.push({ label: t('plugin.clock.ring.snooze', { n: r.snooze_minutes }, 'Snooze {n} min'), action: 'clock:snooze' });
  }
  if (r.kind === 'timer') {
    actions.push({ label: t('plugin.clock.ring.plusMinute', null, '+1 min'), action: 'clock:extend' });
  }
  actions.push({ label: t('plugin.clock.ring.stop', null, 'Stop'), action: 'clock:stop' });
  const banner = notify({
    title: titleFor(r),
    body: bodyFor(r),
    urgency: 'critical',
    timeout: 0,
    icon: pluginIconEl('clock', { size: 18 }),
    app: t('plugin.clock.app', null, 'Clock'),
    actions,
    clockRing: r.id,
    plugin: 'clock',
    open: { view: r.kind === 'timer' ? 'timers' : 'alarms' },
  });
  const entry = { ring: r, banner, ringer, observer: null };
  // Closing the banner (its x, or a click on it) is Stop.
  if (banner?.parentElement && typeof MutationObserver === 'function') {
    entry.observer = new MutationObserver(() => {
      if (!banner.isConnected && active.get(r.id) === entry) answer(r.id, 'dismiss');
    });
    entry.observer.observe(banner.parentElement, { childList: true });
  }
  active.set(r.id, entry);
}

async function sync() {
  if (!installed) return;
  if (inflight) {
    again = true;
    return;
  }
  inflight = true;
  let delay = push ? Infinity : IDLE_POLL_MS;
  try {
    const res = await apiFetch('/api/clock/next');
    const data = res?.data;
    if (data) {
      const ringing = Array.isArray(data.ringing) ? data.ringing : [];
      const ids = new Set(ringing.map((r) => r.id));
      for (const id of [...active.keys()]) if (!ids.has(id)) stopLocal(id, { removeBanner: true });
      for (const id of [...handled]) if (!ids.has(id)) handled.delete(id);
      for (const r of ringing) if (!active.has(r.id) && !handled.has(r.id)) start(r);
      if (!push && Number.isFinite(data.next?.at)) delay = Math.min(delay, data.next.at - data.now + 250);
      if (ringing.length) delay = Math.min(delay, RINGING_POLL_MS);
      window.dispatchEvent(new CustomEvent('clock:next', { detail: data }));
    }
  } catch (err) {
    // The plugin may be restarting: try again shortly.
    delay = 15000;
  } finally {
    inflight = false;
  }
  if (again) {
    again = false;
    delay = 0;
  }
  if (Number.isFinite(delay)) schedule(delay);
}

/** A ring the process pushed: ring now, with Stop and Snooze. */
function onPushed(e) {
  if (e.detail?.plugin !== 'clock') return;
  e.preventDefault();
  schedule(0);
}

function onStream(e) {
  if (e.detail?.connected) schedule(200);
}

function onAction(e) {
  const id = e.detail?.notification?.clockRing;
  if (!id || !active.has(id)) return;
  const op = { 'clock:snooze': 'snooze', 'clock:extend': 'extend', 'clock:stop': 'dismiss' }[e.detail.action];
  if (op) answer(id, op);
}

function onAgentActions(e) {
  const actions = e.detail || [];
  if (actions.some((a) => /^clock_/.test(a?.action || ''))) schedule(200);
}

function onChanged(e) {
  if (e.detail?.source === 'hud') return;
  // The window answered a ring itself: silence it here at once.
  const ended = e.detail?.endedRing;
  if (ended) {
    handled.add(ended);
    stopLocal(ended, { removeBanner: true });
  }
  schedule(200);
}

function onVisible() {
  if (document.visibilityState === 'visible') schedule(200);
}

export function install() {
  if (installed) return;
  installed = true;
  window.addEventListener('app:notification-action', onAction);
  window.addEventListener('agent:actions', onAgentActions);
  window.addEventListener('clock:changed', onChanged);
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', onVisible);
  window.addEventListener('plugin:notify', onPushed);
  window.addEventListener('plugin:notify-state', onStream);
  void serverPushes().then((yes) => { push = yes; });
  schedule(1500);
}

export function uninstall() {
  installed = false;
  clearTimeout(pollTimer);
  for (const id of [...active.keys()]) stopLocal(id, { removeBanner: true });
  window.removeEventListener('app:notification-action', onAction);
  window.removeEventListener('agent:actions', onAgentActions);
  window.removeEventListener('clock:changed', onChanged);
  document.removeEventListener('visibilitychange', onVisible);
  window.removeEventListener('online', onVisible);
  window.removeEventListener('plugin:notify', onPushed);
  window.removeEventListener('plugin:notify-state', onStream);
}

export default { install, uninstall };
