/**
 * liveUpdate.js — the page follows the server through an update.
 *
 * Nothing restarts for an update to show: the server loads changed plugins
 * again on its own (`/api/plugins/rescan`, the plugin watcher) and can swap
 * itself for a new binary without closing the port (`/api/system/reexec`).
 * What the page has to do is notice, and this module is that:
 *
 * - every `POLL_MS` it reads `/api/system/version` — the build fingerprint,
 *   the core web tree's fingerprint and one per loaded plugin — and compares
 *   with what it saw last;
 * - a plugin whose fingerprint moved gets its catalog entry refreshed and a
 *   `plugins:changed` event, so `tiles.js` reloads that window's module (a
 *   window that can carry its state over is rebuilt in place);
 * - a changed core web tree means the modules this page runs are stale: the
 *   desktop is stashed and the page reloads itself once, restoring every
 *   window — also with "Remember my workspace" off, because this is the same
 *   session continuing, not a new sign-in;
 * - neither happens where it can be seen: an update (a package upgrade, a
 *   plugin from the catalogue) waits, silently, for the screen to be locked
 *   or the page to be out of sight, and for nothing to be playing. The lock
 *   is kept by the server, so the reloaded page comes back locked, looking
 *   the same. A plugin whose window is closed needs no wait: the refreshed
 *   catalog already serves its new code the next time it opens;
 * - when a request fails to reach the server (`server:unreachable`, raised by
 *   `api.js`) it says so once and polls fast until the server answers again,
 *   then dispatches `server:reconnected` for the streams that need to
 *   reconnect, and compares versions right away.
 */
import { apiFetch } from './api.js';
import { invalidatePluginCatalog } from './activePlugins.js';
import { t } from './i18n.js';
import { stashDesktopForReload } from './preferences.js';

const POLL_MS = 20000;
const RETRY_MS = 1000;
const WAIT_MS = 15000;
const STAGE_MS = 30000;

let known = null;        // the last version answer: { build, web, plugins }
let timer = null;
let outage = false;
let notice = null;       // the "reconnecting" toast, dismissed on return
let reloading = false;
let started = false;
let locked = false;
let pendingWeb = false;          // the core web tree changed, the reload waits
const pendingPlugins = new Set(); // plugins whose new code waits for a break
let waitTimer = null;
let staging = null;              // set while the shell stages the reload
let stageTries = 0;

const hooks = {
  // The kiosk shell can swap the new version in behind the lock screen
  // without the reload ever reaching the glass (`liteaura:stage`): it shows
  // a second view with the same lock, reloads this page under it, and takes
  // the stand-in away when this page is locked again.
  reload: () => {
    if (locked && window.__liteauraCaps?.stage && window.ipc?.postMessage) {
      window.ipc.postMessage('liteaura:stage');
      return true;
    }
    window.location.reload();
    return false;
  },
  // Can the update apply unseen? The screen locked or the page out of
  // sight, and nothing playing that a reload would cut. Tests pass their own.
  atRest: () => (lockResting() || !!document.hidden) && !mediaPlaying(),
  // The desktop arrangement to carry across the reload (fresh mode has no
  // persisted copy). Loaded late: desktop.js is heavy and not needed sooner.
  snapshot: async () => {
    const desktop = await import('./desktop.js');
    return { workspaces: desktop.getWorkspacesList(), active: desktop.activeWorkspaceIndex() };
  },
  // Toasts need the UI library and the DOM; tests pass their own.
  toast: async (message, options) => {
    const { toast } = await import('../ui/components/feedback.js');
    return toast(message, options);
  },
};

export function initLiveUpdate(options = {}) {
  Object.assign(hooks, options);
  if (started) return;
  started = true;
  window.addEventListener('server:unreachable', onUnreachable);
  document.addEventListener?.('visibilitychange', () => {
    if (document.hidden) applyPending();
    else schedule(0);
  });
  window.addEventListener('lock:change', (e) => {
    locked = !!e.detail?.locked;
    if (locked) applyPending();
    // Unlocked while the shell was staging: it gave up, the update waits again.
    else if (staging) retryLater();
  });
  schedule(0);
}

/** What the page currently believes is running (tests and diagnostics). */
export function knownVersion() {
  return known;
}

function schedule(ms) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void check(), ms);
}

function onUnreachable() {
  if (outage || reloading) return;
  outage = true;
  void Promise.resolve(hooks.toast(
    t('system.update.reconnecting', null, 'Reconnecting to the server…'),
    { type: 'info', duration: 10 * 60 * 1000 },
  )).then((el) => { notice = el; }).catch(() => {});
  schedule(RETRY_MS);
}

function dismissNotice() {
  notice?.remove?.();
  notice = null;
}

/** One comparison. Exposed for tests; the schedule calls it on its own. */
export async function check() {
  if (reloading) return null;
  let data;
  try {
    data = (await apiFetch('/api/system/version', { authRedirect: false }))?.data;
  } catch (err) {
    // Not signed in yet, or the server is away: try again at the right pace.
    const away = !err?.status || err.status >= 502;
    if (away && !outage) onUnreachable();
    schedule(away ? RETRY_MS : POLL_MS);
    return null;
  }
  if (!data) {
    schedule(POLL_MS);
    return null;
  }
  if (outage) {
    outage = false;
    dismissNotice();
    window.dispatchEvent(new CustomEvent('server:reconnected'));
  }
  const result = await apply(data);
  if (!reloading) schedule(POLL_MS);
  return result;
}

async function apply(data) {
  const plugins = data.plugins && typeof data.plugins === 'object' ? data.plugins : {};
  if (!known) {
    known = { build: data.build, web: data.web, plugins: { ...plugins } };
    return { first: true };
  }
  const updated = Object.keys(plugins).filter((name) => plugins[name] !== known.plugins[name]);
  const webChanged = !!data.web && data.web !== known.web;
  known = { build: data.build, web: data.web, plugins: { ...plugins } };
  if (updated.length) invalidatePluginCatalog();
  if (!webChanged && !updated.length) return { updated };
  if (webChanged) pendingWeb = true;
  for (const name of updated) pendingPlugins.add(name);
  return applyPending();
}

/** Apply what waits if this is a good moment, or wait for one. */
async function applyPending() {
  if (reloading || (!pendingWeb && !pendingPlugins.size)) return { updated: [] };
  if (!hooks.atRest()) {
    if (waitTimer) clearTimeout(waitTimer);
    waitTimer = setTimeout(() => { waitTimer = null; void applyPending(); }, WAIT_MS);
    return { waiting: true };
  }
  if (pendingWeb) {
    // The reload brings every plugin's new code along.
    pendingWeb = false;
    pendingPlugins.clear();
    await reload();
    return { reload: true };
  }
  const names = [...pendingPlugins];
  pendingPlugins.clear();
  window.dispatchEvent(new CustomEvent('plugins:changed', { detail: { updated: names } }));
  return { updated: names };
}

/** Locked and showing the clock: nobody is typing the password right now. */
function lockResting() {
  if (!locked) return false;
  const lock = document.getElementById?.('lock-screen');
  return !lock || lock.dataset?.state !== 'auth';
}

/** The shell did not go through with a staged reload: wait for the next lock. */
function retryLater() {
  clearTimeout(staging);
  staging = null;
  reloading = false;
  pendingWeb = true;
  void applyPending();
}

/** Something is playing: a song, a video, a book read aloud. */
function mediaPlaying() {
  if (globalThis.navigator?.mediaSession?.playbackState === 'playing') return true;
  const media = document.querySelectorAll?.('audio, video') || [];
  return [...media].some((m) => !m.paused && !m.ended);
}

async function reload() {
  reloading = true;
  if (waitTimer) clearTimeout(waitTimer);
  dismissNotice();
  try {
    stashDesktopForReload(await hooks.snapshot());
  } catch (err) {
    console.warn('live update: the desktop could not be stashed before the reload', err);
  }
  if (hooks.reload() === true) {
    // Staged: the shell reloads this page within seconds. If it never does
    // (the stand-in failed to load), try again, then reload in plain sight
    // of the lock screen rather than never update.
    stageTries += 1;
    staging = setTimeout(() => {
      staging = null;
      if (stageTries >= 2) window.location.reload();
      else retryLater();
    }, STAGE_MS);
  }
}
