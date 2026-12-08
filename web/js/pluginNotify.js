/**
 * pluginNotify.js — notifications plugins push to this desktop.
 *
 * A plugin process (an alarm going off, a reminder coming due) posts to
 * `POST /api/notify`; the server relays the notice to the signed-in user's
 * desktops as a `notify` event on the combined `/api/events` stream
 * (`eventBus.js`). This module listens to that topic and, for each notice:
 *
 * 1. drops it when its `dedupe_key` was shown in the last ten minutes;
 * 2. offers it to the plugin's own top-bar module first, as a cancelable
 *    `plugin:notify` window event (detail = the notice). A module that draws
 *    it its own way (the Clock's ring with Stop and Snooze) calls
 *    `preventDefault()`;
 * 3. otherwise shows it as a desktop notification (`notify()` from web/ui):
 *    alarms and timers stay and ring (`notifySounds.js`) until closed,
 *    reminders chime once, info is silent. A click on it (or on its row in
 *    the notification center, notificationCenter.js) opens the plugin's
 *    window, handing it the `action`'s `args` on the `plugin:focus` event
 *    (`{ name, ...args }`; also left in `window.__pendingPluginFocus` for a
 *    window that mounts a moment later).
 *
 * `pushSupported()` tells a plugin module whether this server pushes (the
 * `plugin-notify` capability of `/api/system/version`). Each time the stream
 * (re)connects, `plugin:notify-state` (`{ connected: true }`) tells the
 * modules to catch up on anything pushed while it was down.
 */
import { subscribe } from './eventBus.js';
import { apiFetch } from './api.js';
import { t, tp } from './i18n.js';
import { notify } from '../ui/index.js';
import { pluginIconEl } from './pluginIcon.js';
import { ring } from './notifySounds.js';
import { createDeduper, noticeText, presentation } from './pluginNotifyModel.js';
import { pluginName } from './pluginName.js';

export const CAPABILITY = 'plugin-notify';
const ALARM_RING_MS = 120000;
const TIMER_RING_MS = 45000;
const CHIME_MS = 2500;

const deduper = createDeduper();
let unsubscribe = null;
let supported = null;

/** Does this server push plugin notifications? Asked once per page. */
export function pushSupported() {
  if (!supported) {
    supported = apiFetch('/api/system/version', { authRedirect: false })
      .then((res) => Array.isArray(res?.data?.capabilities) && res.data.capabilities.includes(CAPABILITY))
      .catch(() => {
        supported = null; // ask again next time
        return false;
      });
  }
  return supported;
}

function appLabel(name) {
  return pluginName(name);
}

/** Open `plugin`'s window and hand it `args` (see the header). */
export async function openPluginWith(plugin, args = {}) {
  const detail = { ...(args && typeof args === 'object' ? args : {}), name: plugin };
  window.__pendingPluginFocus = { ...detail, ts: Date.now() };
  try {
    await apiFetch('/api/plugins/activate', { method: 'POST', body: JSON.stringify({ name: plugin }) });
    window.dispatchEvent(new CustomEvent('plugins:changed', { detail: { opened: plugin } }));
  } catch (_) { /* not installed any more: the focus below is a no-op */ }
  window.dispatchEvent(new CustomEvent('plugin:focus', { detail }));
}

/**
 * A window's side of `openPluginWith`: take a pending hand-off meant for
 * `plugin` (once), or null. Call it when the window mounts.
 */
export function takePendingFocus(plugin) {
  const pending = window.__pendingPluginFocus;
  if (!pending || pending.name !== plugin) return null;
  window.__pendingPluginFocus = null;
  return Date.now() - (pending.ts || 0) < 60000 ? pending : null;
}

function show(notice) {
  const { title, body } = noticeText(notice, { t, tp });
  const how = presentation(notice.kind);
  const banner = notify({
    title,
    body,
    urgency: how.urgency,
    timeout: how.timeout,
    icon: pluginIconEl(notice.plugin, { size: 18 }),
    app: appLabel(notice.plugin),
    pluginNotice: notice.id,
    // A click (here or in the notification center) opens the plugin's
    // window, handing it the action's args when there are any.
    plugin: notice.plugin,
    open: notice.action?.args && typeof notice.action.args === 'object' ? notice.action.args : undefined,
  });
  if (!banner) return; // held (quiet mode)
  let ringer = null;
  if (how.ring) {
    ringer = ring(notice.sound, { maxMs: notice.kind === 'timer' ? TIMER_RING_MS : ALARM_RING_MS });
  } else if (how.chime) {
    ringer = ring(notice.sound || 'chime', { maxMs: CHIME_MS });
  }
  if (ringer && banner.parentElement && typeof MutationObserver === 'function') {
    // Closing the banner (its x, a click, its timeout) stops the sound.
    const observer = new MutationObserver(() => {
      if (banner.isConnected) return;
      ringer.stop();
      observer.disconnect();
    });
    observer.observe(banner.parentElement, { childList: true });
  }
}

/** Handle one `notify` event's data (exported for tests). */
export function handleNotice(data) {
  let notice;
  try {
    notice = typeof data === 'string' ? JSON.parse(data) : data;
  } catch (_) {
    return false;
  }
  if (!notice || typeof notice.plugin !== 'string') return false;
  if (deduper.seen(notice.dedupe_key ? `${notice.plugin}:${notice.dedupe_key}` : null)) return false;
  const offer = new CustomEvent('plugin:notify', { detail: notice, cancelable: true });
  window.dispatchEvent(offer);
  if (offer.defaultPrevented) return true;
  show(notice);
  return true;
}

export function initPluginNotify() {
  if (unsubscribe) return;
  unsubscribe = subscribe('notify', handleNotice, (connected) => {
    window.dispatchEvent(new CustomEvent('plugin:notify-state', { detail: { connected } }));
  });
}
