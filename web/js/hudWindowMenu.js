/**
 * hudWindowMenu.js — the focused window's menu in a split top bar.
 *
 * With `bar_position: 'split'` the apps move to the bottom dock and the top
 * bar keeps the clock and the status chips, which leaves its start free. That
 * room shows the focused window: its icon and name, and on click a menu of
 * what the window can do, read from the window itself:
 *
 *   - its sections: the view switch (`.ui-segmented`) or the tabs of a
 *     tab strip in its window bar, the current one checked;
 *   - its search, when the bar has one (the row focuses it);
 *   - its actions: every labelled button of its window bar, including the
 *     ones a narrow window folded into the "More" menu (ui/compact.js);
 *   - the window itself: full screen and close.
 *
 * A layer that covers the window (Photos' viewer and editor) marks its bar
 * `data-window-menu-source`; while it is on screen, the menu reads that bar.
 *
 * Nothing is copied or declared twice: a row is a click on the window's own
 * control, so a plugin gets the menu by having a window bar, and the bar stays
 * the place where its tools live. The menu is read when it opens, so it is
 * always the window's current state. Phones (no split bar) and the capsule
 * style (a compact pill by design) leave it out (css/barStyles.css).
 */

import { createMenu } from './menuFactory.js';
import { el, menuLabel, menuPopup, menuRow } from './hudMenuShared.js';
import { closeWindow, getFocus, getFullscreen, toggleFullscreen } from './desktop.js';
import { coreWindowTitle, isCoreWindow } from './coreWindows.js';
import { pluginIconEl } from './pluginIcon.js';
import { controlButton, icon } from '../ui/index.js';
import { t } from './i18n.js';
import { pluginName } from './pluginName.js';

let group = null;
let trigger = null;
let iconSlot = null;
let labelEl = null;
let body = null;
/** The window the trigger shows, `null` when none is focused. */
let current = null;
let syncQueued = false;

const menu = createMenu({
  build: buildPopup,
  align: 'left',
  minHeight: 160,
  onOpen: () => render(),
});

function windowTitle(name) {
  if (isCoreWindow(name)) return coreWindowTitle(name);
  return pluginName(name);
}

function tileFor(name) {
  if (!name) return null;
  const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(name) : name;
  return document.querySelector(`#tile-grid .tile[data-plugin="${esc}"]`);
}

/** The window that has the focus and is on screen. */
function focusedWindow() {
  const marked = document.querySelector('#tile-grid .tile.tile--focused');
  const name = marked?.dataset.plugin || getFocus();
  const tile = tileFor(name);
  if (!tile || tile.hidden || tile.classList.contains('hidden') || !tile.getClientRects().length) return null;
  return name;
}

/* ── Reading the window bar ────────────────────────────────── */

/** Hidden inside `root`: the element or a box between it and the root. */
function hiddenWithin(node, root) {
  for (let n = node; n && n !== root; n = n.parentElement) {
    if (n.hidden || n.classList?.contains('hidden')) return true;
  }
  return false;
}

function labelOf(btn) {
  const own = btn.getAttribute('aria-label') || btn.title;
  if (own) return own.trim();
  return [...btn.childNodes]
    .filter((n) => !(n.classList?.contains('ui-icon') || n.classList?.contains('ui-spinner')))
    .map((n) => n.textContent.trim()).filter(Boolean).join(' ');
}

function isOn(node) {
  return ['aria-pressed', 'aria-checked', 'aria-selected'].some((a) => node.getAttribute(a) === 'true')
    || node.classList.contains('is-active') || node.classList.contains('is-selected');
}

/**
 * Sections, search and actions of a window bar, in bar order. Folded
 * actions sit in the bar's "More" list, after the ones still in the bar —
 * which is where they stood before folding.
 */
function readBar(bar) {
  const sections = [];
  const actions = [];
  let search = null;
  const roots = [bar];
  const folded = bar.__compact?.overflowList?.();
  if (folded) roots.push(folded);
  for (const root of roots) {
    for (const node of root.querySelectorAll('button, input')) {
      if (hiddenWithin(node, root)) continue;
      if (node.tagName === 'INPUT') {
        if (!search && (node.type === 'search' || node.closest('.ui-search'))) search = node;
        continue;
      }
      if (node.classList.contains('ui-overflow-btn') || node.closest('.ui-search, .ui-select-wrap')) continue;
      const tab = node.closest('.ui-tab');
      if (tab) {
        if (node.classList.contains('ui-tab-label')) {
          sections.push({ node, label: labelOf(node) || tab.textContent.trim(), on: isOn(tab) });
        }
        continue;
      }
      const label = labelOf(node);
      if (!label) continue;
      const entry = { node, label, on: isOn(node), disabled: node.disabled || node.getAttribute('aria-disabled') === 'true' };
      (node.closest('.ui-segmented') ? sections : actions).push(entry);
    }
  }
  return { sections, actions, search };
}

/**
 * The bar the window shows now: a layer that covers the window (a viewer, an
 * editor) marks its own bar `data-window-menu-source`, and while it is on
 * screen its tools are the window's; otherwise the window bar.
 */
function activeBar(tile) {
  if (!tile) return null;
  for (const bar of tile.querySelectorAll('[data-window-menu-source]')) {
    if (bar.getClientRects().length) return bar;
  }
  return tile.querySelector('[data-window-bar]');
}

/** The control's own icon, so the row looks like the button it presses. */
function leadFor(node) {
  const glyph = node.querySelector('.ui-icon');
  if (glyph) {
    const copy = glyph.cloneNode(true);
    copy.classList.add('hud-menu-icon');
    return copy;
  }
  return el('span', 'hud-menu-icon hud-window-menu-blank');
}

/** Close first, then press: a control that opens its own menu opens it on a
 *  clear screen, anchored to itself in the window. */
function press(run) {
  menu.close();
  requestAnimationFrame(run);
}

/* ── The popup ─────────────────────────────────────────────── */

function buildPopup() {
  const { popup, body: b } = menuPopup('window-menu', t('hud.windowMenu', null, 'Window menu'));
  popup.setAttribute('role', 'menu');
  body = b;
  popup.appendChild(body);
  return popup;
}

function section(title, rows) {
  const wrap = el('div', 'hud-menu-section');
  if (title) wrap.appendChild(menuLabel(title));
  const list = el('div', 'hud-menu-list');
  for (const row of rows) list.appendChild(row);
  wrap.appendChild(list);
  return wrap;
}

function render() {
  if (!body) return;
  body.replaceChildren();
  const name = focusedWindow();
  if (!name) { menu.close(); return; }
  const bar = activeBar(tileFor(name));
  const { sections, actions, search } = bar ? readBar(bar) : { sections: [], actions: [], search: null };

  if (sections.length) {
    body.appendChild(section(t('hud.windowSections', null, 'Sections'), sections.map((s) => menuRow({
      leading: leadFor(s.node),
      title: s.label,
      selected: s.on,
      role: 'menuitemradio',
      onClick: () => press(() => s.node.click()),
    }))));
  }

  const tools = [];
  if (search) {
    tools.push(menuRow({
      iconName: 'ui/search',
      title: t('common.search', null, 'Search…'),
      role: 'menuitem',
      onClick: () => press(() => { search.focus(); search.select?.(); }),
    }));
  }
  for (const a of actions) {
    tools.push(menuRow({
      leading: leadFor(a.node),
      title: a.label,
      selected: a.on,
      disabled: a.disabled,
      role: 'menuitem',
      onClick: () => press(() => a.node.click()),
    }));
  }
  if (tools.length) body.appendChild(section(null, tools));

  const full = getFullscreen() === name;
  body.appendChild(section(t('hud.windowGroup', null, 'Window'), [
    menuRow({
      iconName: 'ui/expand',
      title: full
        ? t('touchbar.exitFullscreen', null, 'Exit full screen')
        : t('touchbar.fullscreen', null, 'Full screen'),
      selected: full,
      role: 'menuitem',
      onClick: () => press(() => toggleFullscreen(name)),
    }),
    menuRow({
      iconName: 'ui/close',
      title: t('touchbar.closeWindow', null, 'Close window'),
      role: 'menuitem',
      onClick: () => press(() => closeWindow(name)),
    }),
  ]));
  requestAnimationFrame(() => menu.reposition());
}

/* ── The trigger ───────────────────────────────────────────── */

function sync() {
  syncQueued = false;
  if (!trigger) return;
  const split = document.documentElement.dataset.barPos === 'split';
  const name = split ? focusedWindow() : null;
  group.hidden = !name;
  if (!name) {
    current = null;
    menu.close();
    return;
  }
  const title = windowTitle(name);
  if (name !== current) {
    current = name;
    iconSlot.replaceChildren(pluginIconEl(name, { size: 16, fallback: 'ui/puzzle' }));
    menu.close();
  }
  labelEl.textContent = title;
  trigger.setAttribute('aria-label', `${title}: ${t('hud.windowMenu', null, 'Window menu')}`);
}

function schedule() {
  if (syncQueued) return;
  syncQueued = true;
  requestAnimationFrame(sync);
}

export function initHudWindowMenu() {
  if (group) return;
  const time = document.querySelector('#hud-header .hud-group--time');
  if (!time) return;
  group = el('div', 'hud-group hud-group--window');
  group.hidden = true;
  trigger = controlButton();
  trigger.type = 'button';
  trigger.id = 'hud-window-menu';
  trigger.className = 'ui-hud-menu-trigger hud-window-menu-trigger';
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  iconSlot = el('span', 'hud-window-menu-icon');
  iconSlot.setAttribute('aria-hidden', 'true');
  labelEl = el('span', 'ui-hud-menu-label');
  const chevron = el('span', 'ui-hud-menu-chevron');
  chevron.appendChild(icon('ui/chevron-down', { size: 13 }));
  trigger.append(iconSlot, labelEl, chevron);
  trigger.addEventListener('click', () => menu.toggle(trigger));
  group.appendChild(trigger);
  time.after(group);

  for (const name of ['desktop:changed', 'windows:changed', 'plugins:changed', 'desktop:immersive', 'locale:change']) {
    window.addEventListener(name, schedule);
  }
  // Raising a floating window by clicking it moves the focus without a
  // desktop event (desktop/layout.js raiseWindow).
  document.getElementById('tile-grid')?.addEventListener('pointerdown', schedule, true);
  schedule();
}
