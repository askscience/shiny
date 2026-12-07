import { controlButton } from '../ui/components/button.js';
/**
 * hudPlugins.js — the plugin icon tray in the top HUD bar.
 *
 * The tray works like a dock. It shows the plugins the user keeps in the bar
 * (preferences.js `hud.pinned`: the launcher's and the tray's right-click
 * menus and the Plugins window set it), in the order they were added, and
 * after a separator any other plugin whose window is open, which leaves the
 * tray again when its window closes (a plugin without a window shows only
 * when kept). Clicking an inactive icon activates the
 * plugin; clicking an active one brings its window forward (opening it if it
 * was closed). Neither touches focus mode — that is the eye button, the
 * icon's right-click menu, or the AI.
 *
 * Two states ride on an icon: `is-active` (running: its window is open, or a
 * plugin without a window is on — the accent plus the underline) and
 * `is-focused` (focus mode, an explicit choice the user or the AI makes,
 * possibly for several plugins — the accent plus a plate).
 */
import { apiFetch } from './api.js';
import { refreshActivePlugins, refreshPluginCatalog } from './activePlugins.js';
import { hudDivider } from './hudDivider.js';
import { pluginIconEl } from './pluginIcon.js';
import { isPluginFocused } from './desktop.js';
import { getPinnedPlugins } from './preferences.js';
import { t } from './i18n.js';
import { pluginName } from './pluginName.js';

const trayEl = document.getElementById('hud-plugins');

let plugins = [];       // full /api/plugins list
let activeSet = new Set(); // session-active names
let openSet = new Set();   // plugins with a window on the desktop

function label(name) {
  return pluginName(name);
}

/** Accessible name for a tray icon — "active" (running) and "focused" (in focus
 *  mode) are different states and both belong in it. */
function trayLabel(name) {
  const state = activeSet.has(name) ? 'active' : 'inactive';
  return `${label(name)} (${state}${isPluginFocused(name) ? ', focused' : ''})`;
}

async function refresh(force = false) {
  try {
    const [list, active] = await Promise.all([
      refreshPluginCatalog({ force }),
      refreshActivePlugins({ force }),
    ]);
    plugins = list || [];
    activeSet = new Set(active || []);
  } catch (_) {
    // Keep the last known list on transient errors.
  }
  render();
}

/** Running, as a dock means it: the window is open, or a plugin that has no
 *  window is on. */
function isRunning(p) {
  if (openSet.has(p.name)) return true;
  return activeSet.has(p.name) && !p.surface && !p.web_app;
}

function buildButton(p) {
  const active = activeSet.has(p.name);
  const running = isRunning(p);

  const btn = controlButton();
  btn.type = 'button';
  btn.className = 'hud-plugin-btn';
  btn.dataset.plugin = p.name;
  // The "strip" bar style sets the tray in type: the name, not the glyph.
  btn.dataset.label = label(p.name);
  btn.classList.toggle('is-active', running);
  btn.classList.toggle('is-focused', isPluginFocused(p.name));
  btn.title = active
    ? t('hud.pluginActive', { name: label(p.name) }, `${label(p.name)}: active`)
    : t('hud.pluginInactive', { name: label(p.name) }, `${label(p.name)}: tap to activate`);
  btn.setAttribute('aria-label', trayLabel(p.name));
  btn.setAttribute('aria-pressed', String(running));

  btn.appendChild(pluginIconEl(p.name, { size: 24, fallback: 'ui/puzzle' }));

  // A running-app indicator, like an underline tab: present only when active,
  // so an inactive plugin is just a dimmed glyph with no plate or ring.
  const line = document.createElement('span');
  line.className = 'hud-plugin-line';
  line.setAttribute('aria-hidden', 'true');
  btn.appendChild(line);

  btn.addEventListener('click', () => void onClick(p, active));
  return btn;
}

function render() {
  if (!trayEl) return;
  trayEl.textContent = '';

  // The kept plugins in the user's order, then the open ones that are not
  // kept, after a separator, in install order.
  const byName = new Map(plugins.map((p) => [p.name, p]));
  const pinned = getPinnedPlugins().map((name) => byName.get(name)).filter(Boolean);
  const kept = new Set(pinned.map((p) => p.name));
  // Only a window brings an unkept plugin in: one without a window that is
  // merely on (Updates, the keyboard) shows only when kept.
  const open = plugins.filter((p) => !kept.has(p.name) && openSet.has(p.name));

  for (const p of pinned) trayEl.appendChild(buildButton(p));
  if (pinned.length && open.length) trayEl.appendChild(hudDivider());
  for (const p of open) trayEl.appendChild(buildButton(p));

  trayEl.classList.toggle('hidden', pinned.length + open.length === 0);
}

/** Focus mode is applied to the tray without a rebuild: the focused plugins'
 *  glyphs wear the accent, like the window ring and the workspace dot. */
function syncFocusFlags() {
  if (!trayEl) return;
  trayEl.querySelectorAll('button[data-plugin]').forEach((btn) => {
    const name = btn.dataset.plugin;
    btn.classList.toggle('is-focused', isPluginFocused(name));
    btn.setAttribute('aria-label', trayLabel(name));
  });
}

async function onClick(p, active) {
  if (active) {
    // Bring the plugin's window forward (no-op for tool-only plugins).
    window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: p.name } }));
    return;
  }
  try {
    await apiFetch('/api/plugins/activate', {
      method: 'POST',
      body: JSON.stringify({ name: p.name }),
    });
  } catch (err) {
    window.dispatchEvent(new CustomEvent('app:toast', {
      detail: { message: err.message || t('plugins.activateFailed', { name: label(p.name) }), type: 'error' },
    }));
    return;
  }
  // Mirror the Plugins page signal so every consumer refreshes. The opened
  // name rides along so the desktop can focus (raise) the new window.
  localStorage.setItem('plugins.changed', String(Date.now()));
  window.dispatchEvent(new CustomEvent('plugins:changed', { detail: { opened: p.name } }));
}

/**
 * Activate a plugin if it is not active yet and bring its window forward —
 * the tray's click behaviour, for other menus (the clock's calendar shortcut).
 */
export async function openPlugin(name) {
  const plugin = plugins.find((item) => item.name === name) || { name };
  await onClick(plugin, activeSet.has(name));
}

export function initHudPlugins() {
  if (!trayEl) return;
  window.addEventListener('plugins:changed', () => void refresh(true));
  // A window opening or closing adds or removes an unkept plugin; the list of
  // kept ones changes from the menus or arrives with the user's preferences.
  window.addEventListener('windows:changed', (e) => {
    const names = e.detail?.names;
    if (!Array.isArray(names)) return;
    const next = new Set(names);
    if (next.size === openSet.size && [...next].every((n) => openSet.has(n))) return;
    openSet = next;
    render();
  });
  window.addEventListener('hud:pinned', render);
  window.addEventListener('preferences:loaded', render);
  // Focus mode is a desktop state change — repaint the glyphs, don't refetch.
  window.addEventListener('desktop:changed', syncFocusFlags);
  window.addEventListener('storage', (e) => {
    if (e.key === 'plugins.changed') void refresh(true);
  });
  void refresh();
}
