/**
 * coreWindows.js — the built-in windows that live on the desktop next to
 * plugin windows.
 *
 * They behave like plugin surfaces once opened (tile, focus, fullscreen,
 * workspaces, context menu), but they are shipped with the app and are
 * opened/closed instead of activated/deactivated. `load` is lazy so the
 * initial paint never pays for them.
 */

import { t } from './i18n.js';

export const CORE_WINDOWS = {
  settings: {
    title: 'Settings', titleKey: 'hud.settings', icon: 'ui/settings',
    load: () => import('./settingsWindow.js'),
  },
  plugins: {
    title: 'Plugins', titleKey: 'hud.plugins', icon: 'apps/plugins',
    load: () => import('./pluginsWindow.js'),
  },
};

export function isCoreWindow(name) {
  return Object.prototype.hasOwnProperty.call(CORE_WINDOWS, name);
}

export function coreWindowTitle(name) {
  const win = CORE_WINDOWS[name];
  return win ? t(win.titleKey, null, win.title) : name;
}

/** A theme icon path for a built-in window (plugins ship their own SVG). */
export function coreWindowIcon(name) {
  return CORE_WINDOWS[name]?.icon || 'ui/puzzle';
}
