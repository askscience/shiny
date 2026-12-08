/**
 * hud.js — notifications for new articles, window open or not.
 *
 * Loaded by core's `pluginHud.js` whenever the Feeds plugin is installed.
 * The plugin process fetches the feeds and flags new items of the feeds
 * that have notifications on (off by default, per feed). This module
 * collects them from GET /api/feeds/notifications (which marks them
 * delivered) every few minutes and shows one notification per feed with a
 * Read action that opens the Feeds window on the newest article.
 *
 * On a server that pushes plugin notifications (`plugin-notify` in
 * `/api/system/version`) the process pings after a refresh that brought
 * such items: this module takes that `plugin:notify` event (core draws
 * nothing itself), collects at once and does not poll; it also collects
 * when the page becomes visible and when the push stream reconnects. On an
 * older server it polls every three minutes.
 */
import { notify } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t, tp } from '../../js/i18n.js';
import { pluginIconEl } from '../../js/pluginIcon.js';
import { groupByFeed } from './model.js';

const FIRST_MS = 30 * 1000;
const POLL_MS = 3 * 60 * 1000;
const MAX_BACKOFF = 10;

let timer = null;
let first = null;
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

async function poll({ now = false } = {}) {
  if (document.hidden) return;
  if (busy) {
    if (now) again = true; // a push landed mid-request: look once more after it
    return;
  }
  if (skip > 0 && !now) { skip -= 1; return; }
  busy = true;
  try {
    const res = await apiFetch('/api/feeds/notifications', { authRedirect: false });
    failures = 0;
    for (const g of groupByFeed(res?.data?.items || [])) {
      const top = g.items[0];
      const more = g.items.length - 1;
      notify({
        app: t('plugin.feeds.app', null, 'Feeds'),
        title: g.feed_title,
        body: more > 0
          ? `${top.title} ${tp('plugin.feeds.notify.more', more, null, `+${more} more`)}`
          : top.title,
        icon: pluginIconEl('feeds', { size: 18 }),
        urgency: 'low',
        actions: [{ label: t('plugin.feeds.notify.read', null, 'Read'), action: 'feeds:open' }],
        feedsItem: top.item_id,
        plugin: 'feeds',
        action: 'feeds:open',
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
  if (action !== 'feeds:open') return;
  const id = notification?.feedsItem;
  if (id) window.__feedsPendingOpen = id;
  try {
    const { openPlugin } = await import('../../js/hudPlugins.js');
    await openPlugin('feeds');
  } catch (_) {
    window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: 'feeds' } }));
  }
  // Already open: the window takes it from the event.
  if (id) window.dispatchEvent(new CustomEvent('feeds:open-item', { detail: { item_id: id } }));
}

function onVisible() {
  if (!document.hidden) void poll();
}

/** New items the process announced: collect and show them now. */
function onPushed(e) {
  if (e.detail?.plugin !== 'feeds') return;
  e.preventDefault();
  void poll({ now: true });
}

function onStream(e) {
  if (e.detail?.connected && !first) void poll({ now: true });
}

export function install() {
  if (!wired) {
    wired = true;
    window.addEventListener('app:notification-action', onAction);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('plugin:notify', onPushed);
    window.addEventListener('plugin:notify-state', onStream);
  }
  void serverPushes().then((push) => {
    if (!push && wired && !timer) timer = setInterval(() => void poll(), POLL_MS);
  });
  if (!first) first = setTimeout(() => { first = null; void poll(); }, FIRST_MS);
}

export function uninstall() {
  if (timer) clearInterval(timer);
  if (first) clearTimeout(first);
  timer = null;
  first = null;
  if (wired) {
    wired = false;
    window.removeEventListener('app:notification-action', onAction);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('plugin:notify', onPushed);
    window.removeEventListener('plugin:notify-state', onStream);
  }
}

export default { install, uninstall };
