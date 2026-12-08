/**
 * terminal.js — the Terminal plugin's window surface.
 *
 * A real login shell on the host, rendered with xterm.js. The server owns the
 * PTY (see plugins/terminal/src/pty.rs); this module is only the glass:
 *
 *   mount  → build the tile, load xterm from `vendor/`, restore the tab list
 *            (one PTY session per tab) from `sessionStorage`
 *   stream → one `/api/terminal/events` (SSE) response for the whole window,
 *            with every session's frames tagged by id — a browser allows only
 *            a handful of connections per origin (Chromium: six) and the app
 *            already holds long-lived streams of its own, so a stream per tab
 *            starved later tabs. Read with a streaming fetch so the Bearer
 *            token goes in the header — `EventSource` cannot send headers,
 *            and its cookie-only auth breaks wherever the session cookie is
 *            missing (e.g. a kiosk webview that restores localStorage but not
 *            its cookie jar)
 *   input  → keystrokes are POSTed to `/api/terminal/input`
 *   resize → the fit addon measures the window, `/api/terminal/resize` tells
 *            the PTY, so `top`, `vim` and friends get the right width
 *   tabs   → the strip is the window's top bar (`data-window-bar`, like the
 *            browser's): one tab per session, `+` opens another, a tab's X (or
 *            its shell exiting) closes it, and the last tab closing respawns.
 *            The label is the shell's OSC title, else `Terminal N`.
 *   render → WebGL where the platform allows it, else canvas, else the built-in
 *            DOM renderer (see `selectRenderer`) — an agent TUI redrawing in
 *            here is what makes the renderer choice matter
 *   links  → OSC 8 hyperlinks go to core's link router (the Browser plugin by
 *            default), not xterm's popup fallback the kiosk refuses
 *   look   → one of four styles (Settings → Appearance → Terminal): the
 *            cursor and its trail, command marks/blocks and the status line's
 *            shape. `fx.js` draws them on canvases around xterm; colours are
 *            always the theme's tokens
 *
 *   panes  → a tab can be split side by side or top and bottom, any number of
 *            times (a binary layout tree per tab); every pane is its own shell
 *            (its own PTY session) and the focused pane gets the keyboard,
 *            the status line and the search bar
 *   search → the xterm search addon (`vendor/addon-search.js`) finds in the
 *            focused pane's scrollback, with a match counter
 *   size   → Ctrl +/-/0 sets the font size, and the palette is either the
 *            desktop theme's tokens or a fixed one (`palettes.js`); both are
 *            stored per user (`/api/terminal/settings`)
 *
 * Closing the window does NOT kill the shells: the tab list lives in
 * `sessionStorage`, so reopening (or reloading the page) reattaches every tab
 * and replays recent output.
 *
 *   widget → the desktop Command widget (widget.js) opens the window with
 *            `{ run: command, enter }` (openPluginWith): a new tab types the
 *            command once its shell is ready (Enter too, only with the
 *            widget's one-time `token`, and unless `enter` is
 *            false), and what it prints until the shell goes quiet is kept
 *            as plain text for the widget (`terminal:run`, `RUN_KEY`)
 */

import {
  controlButton, iconButton, toolButton, searchBar, toast, decodeText, tabStrip, tab as tabItem,
} from '../../ui/index.js';
import { openContextMenu } from '../../js/contextMenu.js';
import * as coreApi from '../../js/api.js';
import { t, tp } from '../../js/i18n.js';
import { copyText, readClipboardText } from '../../js/clipboard.js';
import { isKiosk, openUrl } from '../../js/linkRouter.js';
// A namespace import: a hot-installed plugin may meet an older core that has
// no terminal-style preference yet (a missing named export would fail the
// whole module), and then simply uses the default style.
import * as corePrefs from '../../js/preferences.js';
import {
  createTerminalFx, normalizeTerminalStyle, transparentBackground, commandMeta,
} from './fx.js';
import {
  PALETTE_NAMES, DEFAULT_PALETTE, paletteVars, normalizePalette,
  DEFAULT_FONT_SIZE, clampFontSize, terminalShortcut, removeLeaf, splitLeaf, leaves, layoutToStored, storedToLayout,
  neighbourLeaf, runOutputText,
} from './panes.js';

const { apiFetch, getToken } = coreApi;

export const TERMINAL_PLUGIN = 'terminal';

const VENDOR = `/plugins/${TERMINAL_PLUGIN}/vendor`;
const STORAGE_KEY = 'terminal.tabs';
const LEGACY_STORAGE_KEY = 'terminal.sessionId';

/** Shells per window (tabs and panes together): the server caps live PTY
 *  sessions per user at the same number. */
const MAX_TABS = 8;

let tileEl = null;
let tabstripEl = null;
let statusEl = null;
let keysEl = null;            // phone: the key row (Esc, Tab, Ctrl, arrows) under the terminal
let ctrlArmed = false;        // phone: the next typed letter is sent as a control character

/** The active style (see fx.js) and the line spacing each one sets. */
let terminalStyle = readTerminalStyle();
const LINE_HEIGHT = { smear: 1.2, glass: 1.15, paper: 1.25, blocks: 1.2 };

function readTerminalStyle() {
  return normalizeTerminalStyle(corePrefs.getTerminalStyle?.());
}

/** Reduced motion or the power saver: the cursor snaps and leaves no trail. */
const reducedMotionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
function calmCursor() {
  return !!reducedMotionQuery?.matches || corePrefs.getEffectivePowerMode?.() === 'saver';
}

let assetsPromise = null;

/**
 * The window's shells. Each pane owns one xterm and one PTY session on the
 * server, and belongs to one tab (`pane.tabId`).
 */
let panes = [];
let paneSeq = 0;
/**
 * The window's tabs. Each has a layout tree of its panes (`panes.js`: a leaf
 * `{ pane }` or a split `{ dir, a, b }`) and the pane that has the focus;
 * only the active tab is visible. `activeTabId` always names one of them
 * while the window is mounted.
 */
let tabs = [];
let activeTabId = null;
let tabSeq = 0;

/** Font size (px) and palette, per user (`/api/terminal/settings`). */
let fontSize = DEFAULT_FONT_SIZE;
let paletteName = DEFAULT_PALETTE;
/** The search bar (`buildFindBar`). */
let findEl = null;
let findInput = null;
let findCountEl = null;
let findOptions = { regex: false, caseSensitive: false };

// One SSE response carries every tab's output (`/api/terminal/events`). A
// browser allows only a handful of connections per origin — Chromium: six —
// and this app already holds long-lived streams of its own (the top-bar
// chips), so a stream per tab ran the pool dry at the second tab: its frames
// never arrived and its input POSTs queued behind the limit. One tagged
// stream per window cannot.
let streamAbort = null;
/** `ready` frames that arrived before their tab knew its session id. */
const earlyReady = new Map();
let reconnectTimer = null;

// Output is coalesced before it reaches xterm. A TUI redraws continuously
// (the agent UI writes ~60 times a second), and xterm repaints the grid for
// every write it processes, so the repaint count — not the byte count — is
// what costs a core on a large terminal. Merging the frames that arrive
// inside one tick keeps the final state and roughly halves the repaints.
const OUT_FLUSH_MS = 33;

/** Reconnect delay after a dropped stream (matches EventSource's retry feel). */
const RECONNECT_DELAY = 1500;

/* ── assets ───────────────────────────────────────────────────── */

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.async = false;
    el.onload = () => resolve();
    el.onerror = () => reject(new Error(`failed to load ${src}`));
    document.head.appendChild(el);
  });
}

function ensureAssets() {
  if (!assetsPromise) {
    assetsPromise = (async () => {
      if (!document.querySelector(`link[data-terminal-xterm]`)) {
        const css = document.createElement('link');
        css.rel = 'stylesheet';
        css.href = `${VENDOR}/xterm.css`;
        css.dataset.terminalXterm = '1';
        document.head.appendChild(css);
      }
      if (!window.Terminal) await loadScript(`${VENDOR}/xterm.js`);
      if (!window.FitAddon) await loadScript(`${VENDOR}/addon-fit.js`);
      // Find in scrollback. Optional: without it the search bar stays hidden.
      if (!window.SearchAddon) {
        try {
          await loadScript(`${VENDOR}/addon-search.js`);
        } catch (_) {
          /* no search */
        }
      }
      // Renderers, best first, each optional. WebGL draws the whole grid from
      // a glyph atlas in a few draw calls; canvas repaints changed cells with
      // Canvas2D `fillText`; the built-in DOM renderer rebuilds text nodes for
      // every changed cell. It only matters under load: an agent TUI that
      // redraws continuously costs roughly a full core on the canvas/DOM paths
      // in this QtWebEngine kiosk, and a few percent on WebGL. A load failure
      // simply drops to the next renderer down.
      if (!window.WebglAddon) {
        try {
          await loadScript(`${VENDOR}/addon-webgl.js`);
        } catch (_) {
          /* canvas/DOM fallback */
        }
      }
      if (!window.CanvasAddon) {
        try {
          await loadScript(`${VENDOR}/addon-canvas.js`);
        } catch (_) {
          /* DOM renderer fallback */
        }
      }
    })().catch((err) => {
      assetsPromise = null;
      throw err;
    });
  }
  return assetsPromise;
}

/* ── helpers ──────────────────────────────────────────────────── */

async function post(path, body) {
  return apiFetch(path, { method: 'POST', body: JSON.stringify(body || {}) });
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** Read a themed custom property off the tile (falling back to the root),
 *  so the xterm palette follows the theme's `--terminal-*` tokens. */
function tileVar(name, fallback) {
  const el = tileEl || document.documentElement;
  const value = getComputedStyle(el).getPropertyValue(name);
  return value.trim() || fallback;
}

/** The sixteen ANSI colours a theme may set as `--terminal-ansi-<name>`
 *  (Dusk does, so `ls --color` stays readable on its light paper). Missing
 *  ones keep xterm's defaults. */
const ANSI_KEYS = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
const cssName = (key) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** The xterm theme, built fresh from the tokens (a theme switch must drop a
 *  previous theme's ANSI overrides, so this never merges). */
function terminalTheme() {
  const bg = tileVar('--terminal-bg', '#0b0b0c');
  const theme = {
    // The host paints the surface (and fx.js the layer under the text), so
    // xterm's own background is the theme colour at zero alpha.
    background: transparentBackground(bg),
    foreground: tileVar('--terminal-fg', '#d8d8dc'),
    // fx.js draws the cursor; xterm's stays invisible.
    cursor: 'rgba(0, 0, 0, 0)',
    cursorAccent: bg,
    selectionBackground: tileVar('--terminal-selection', 'rgba(255,255,255,.18)'),
  };
  for (const key of ANSI_KEYS) {
    const value = tileVar(`--terminal-ansi-${cssName(key)}`, '');
    if (value) theme[key] = value;
  }
  return theme;
}

/** The terminal face: the theme's mono (`--font-mono`). */
function terminalFont() {
  return tileVar('--font-mono', 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace');
}

/** Re-apply palette and face to every open terminal (theme/appearance change). */
function applyTerminalTheme() {
  const theme = terminalTheme();
  const font = terminalFont();
  for (const tab of panes) {
    if (!tab.term) continue;
    tab.term.options.theme = theme;
    if (tab.term.options.fontFamily !== font) {
      tab.term.options.fontFamily = font;
      fit(tab);
    }
    tab.fx?.refreshColors();
  }
}

/** Switch every open terminal to `style` (Settings → Appearance → Terminal). */
function applyTerminalStyle(style) {
  terminalStyle = normalizeTerminalStyle(style);
  if (tileEl) tileEl.dataset.terminalStyle = terminalStyle;
  if (tabstripEl) tabstripEl.dataset.terminalStyle = terminalStyle;
  for (const tab of panes) {
    if (!tab.term) continue;
    tab.fx?.setStyle(terminalStyle);
    if (tab.term.options.lineHeight !== LINE_HEIGHT[terminalStyle]) {
      tab.term.options.lineHeight = LINE_HEIGHT[terminalStyle];
    }
    // The new line height re-measures the cell on xterm's next render; fit
    // again after it so the grid matches the host.
    if (paneVisible(tab)) {
      onHostResized(tab);
      window.requestAnimationFrame(() => onHostResized(tab));
    }
  }
  statusShown = '';
  renderStatus();
}

/** Shorten a path under a home directory to `~/…`. */
function tildePath(path) {
  return String(path || '').replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)|^\/root(?=\/|$)/, '~');
}

/** The status meta line: `ZSH · ~/SHINY · CONNECTED` (upper-cased by CSS). */
function statusText(tab) {
  if (!tab) return '';
  const shell = (tab.shell || '').split('/').pop();
  return [shell, tildePath(tab.cwd), tab.status].filter(Boolean).join(' · ');
}

let statusShown = '';
let statusMainEl = null;
let statusSideEl = null;

/** A plain message (before any tab exists, e.g. xterm failed to load). */
function setStatus(text) {
  if (!statusEl) return;
  ensureStatusParts();
  if (text === statusShown) return;
  statusShown = text;
  statusEl.title = text;
  decodeText(statusMainEl, text, { duration: 360 });
}

function ensureStatusParts() {
  if (statusMainEl?.parentNode === statusEl && statusSideEl?.parentNode === statusEl) return;
  statusMainEl = document.createElement('span');
  statusMainEl.className = 'terminal-status-main';
  statusSideEl = document.createElement('span');
  statusSideEl.className = 'terminal-status-side';
  statusEl.replaceChildren(statusMainEl, statusSideEl);
  statusShown = '';
}

function statusChip(text, cls = '') {
  const chip = document.createElement('span');
  chip.className = `terminal-chip${cls ? ` ${cls}` : ''}`;
  chip.textContent = text;
  return chip;
}

/**
 * The status line for the active tab, shaped by the style: chips for glass;
 * a meta line (`ZSH · ~/SHINY · CONNECTED` + the grid size or the last
 * command) for the others — smear shows it as a pill on hover only.
 */
function renderStatus() {
  if (!statusEl) return;
  const tab = activePane();
  if (!tab) return;
  const size = tab.term ? `${tab.term.cols}×${tab.term.rows}` : '';
  const last = tab.last ? commandMeta({ state: 'done', ...tab.last }) : '';
  if (terminalStyle === 'glass') {
    const shell = (tab.shell || '').split('/').pop();
    const connected = tab.status === t('plugin.terminal.status.connected', null, 'connected');
    const chips = [statusChip(tab.status, connected ? 'is-live' : '')];
    if (shell) chips.push(statusChip(shell));
    if (tab.cwd) chips.push(statusChip(tildePath(tab.cwd)));
    if (last) chips.push(statusChip(last, tab.last.code ? 'is-bad' : 'is-ok'));
    const spacer = document.createElement('span');
    spacer.className = 'terminal-status-grow';
    chips.push(spacer, statusChip(size));
    statusEl.replaceChildren(...chips);
    statusEl.title = statusText(tab);
    statusMainEl = null;
    statusSideEl = null;
    statusShown = '';
    return;
  }
  ensureStatusParts();
  const text = statusText(tab);
  if (text !== statusShown) {
    statusShown = text;
    statusEl.title = text;
    decodeText(statusMainEl, text, { duration: 360 });
  }
  statusSideEl.textContent = terminalStyle === 'blocks' && last ? last : size;
  statusSideEl.classList.toggle('is-bad', terminalStyle === 'blocks' && !!tab.last?.code);
}

/** Update a tab's status line; only the active tab's text is on screen. */
function updateTabStatus(tab, text) {
  tab.status = text;
  if (paneFocused(tab)) renderStatus();
}

/** Show the status pill (smear) for a moment while the grid size changes. */
let resizeFlashTimer = null;
function flashResizing() {
  if (!tileEl) return;
  tileEl.classList.add('is-resizing');
  window.clearTimeout(resizeFlashTimer);
  resizeFlashTimer = window.setTimeout(() => tileEl?.classList.remove('is-resizing'), 900);
}

/* ── tile DOM ─────────────────────────────────────────────────── */

/** The window's own layout sheet (split panes, search bar): see plugin.css. */
function ensureStylesheet() {
  const id = 'terminal-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = `/plugins/${TERMINAL_PLUGIN}/plugin.css`;
  document.head.appendChild(link);
}

function buildTile() {
  ensureStylesheet();
  tileEl = document.createElement('section');
  tileEl.className = 'tile terminal-tile';
  tileEl.dataset.plugin = TERMINAL_PLUGIN;
  tileEl.dataset.terminalStyle = terminalStyle;

  tabstripEl = buildTabStrip();

  statusEl = document.createElement('div');
  statusEl.className = 'terminal-status';
  ensureStatusParts();
  statusShown = t('plugin.terminal.status.starting', null, 'starting terminal…');
  statusMainEl.textContent = statusShown;

  keysEl = buildKeyRow();
  tileEl.append(tabstripEl, buildFindBar(), keysEl, statusEl);
  applyPalette(paletteName);
  return tileEl;
}

/* ── Phone key row ─────────────────────────────────────────────
 * A phone keyboard has no Esc, Tab, Ctrl or arrows, and a shell is unusable
 * without them. The row sits under the terminal (css/mobile.css shows it on
 * a phone only) and feeds the active tab the same bytes the keys would send.
 * Ctrl is sticky: it arms, and the next typed letter goes as its control
 * character (Ctrl+C → \x03). */
const PHONE_KEYS = [
  ['Esc', '\x1b'], ['Tab', '\t'], ['Ctrl', null],
  ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'],
  ['-', '-'], ['/', '/'], ['|', '|'], ['~', '~'],
];

function buildKeyRow() {
  const row = document.createElement('div');
  row.className = 'terminal-keys';
  row.setAttribute('role', 'toolbar');
  row.setAttribute('aria-label', t('plugin.terminal.keys.label', null, 'Terminal keys'));
  for (const [label, data] of PHONE_KEYS) {
    const btn = controlButton();
    btn.type = 'button';
    btn.className = 'terminal-key';
    btn.textContent = label;
    if (data === null) {
      btn.classList.add('terminal-key--ctrl');
      btn.setAttribute('aria-pressed', 'false');
    }
    // pointerdown, not click: the terminal keeps its focus (and the phone
    // keyboard stays up) because the button never takes it.
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      // Not the window's: a held arrow must not open the context menu.
      e.stopPropagation();
      const tab = activePane();
      if (data === null) {
        ctrlArmed = !ctrlArmed;
        btn.setAttribute('aria-pressed', ctrlArmed ? 'true' : 'false');
        btn.classList.toggle('is-armed', ctrlArmed);
      } else if (tab) {
        queueInput(tab, data);
      }
      tab?.term?.focus?.();
    });
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
    row.appendChild(btn);
  }
  return row;
}

/** Typed input, with a sticky Ctrl applied to the next letter. */
function withCtrl(data) {
  if (!ctrlArmed) return data;
  ctrlArmed = false;
  keysEl?.querySelector('.terminal-key--ctrl')?.classList.remove('is-armed');
  keysEl?.querySelector('.terminal-key--ctrl')?.setAttribute('aria-pressed', 'false');
  if (data.length !== 1) return data;
  const code = data.toUpperCase().charCodeAt(0) - 64;
  return code >= 1 && code <= 26 ? String.fromCharCode(code) : data;
}

function buildTabStrip() {
  // The window's top bar (the shared strip carries `data-window-bar`, so the
  // core chrome folds it into the header row next to the close/fullscreen
  // controls and drops the centered "Terminal" label — the browser's
  // arrangement).
  const strip = tabStrip({
    label: t('plugin.terminal.tabs.label', null, 'Terminal tabs'),
    className: 'terminal-tabstrip',
  });
  strip.dataset.terminalStyle = terminalStyle;
  return strip;
}

function activeTab() {
  return tabs.find((t) => t.id === activeTabId) || null;
}

/** The focused pane of a tab (default: the active tab). */
function focusedPane(tab = activeTab()) {
  if (!tab) return null;
  return panes.find((p) => p.id === tab.focusId && p.tabId === tab.id)
    || leaves(tab.root)[0]
    || null;
}

/** The pane that gets the keyboard, the status line and the search bar. */
function activePane() {
  return focusedPane(activeTab());
}

/** A pane is on screen when its tab is the active one. */
function paneVisible(pane) {
  return !!pane && pane.tabId === activeTabId;
}

function paneFocused(pane) {
  return !!pane && pane === activePane();
}

/** The tab's label: its focused shell's OSC title when it sets one, else its number. */
function tabLabel(tab) {
  const pane = focusedPane(tab);
  return pane?.title || t('plugin.terminal.tab.label', { n: tab.seq }, 'Terminal {n}');
}

/** The tab strip: one button per tab, plus a new-tab action. */
function renderTabs() {
  if (!tabstripEl) return;
  const nodes = [];
  for (const tab of tabs) {
    const pane = focusedPane(tab);
    nodes.push(tabItem({
      label: tabLabel(tab),
      title: pane?.shell ? `${pane.shell}: ${pane.cwd}` : tabLabel(tab),
      active: tab.id === activeTabId,
      onSelect: () => setActiveTab(tab.id),
      onClose: () => closeTab(tab.id),
      closeLabel: t('plugin.terminal.tab.close', { name: tabLabel(tab) }, 'Close {name}'),
      className: 'terminal-tab',
    }));
  }
  const add = iconButton({
    icon: 'ui/plus',
    size: 'sm',
    label: t('plugin.terminal.tab.new', null, 'New tab'),
    onClick: () => void createTab({}),
  });
  add.classList.add('terminal-newtab');
  nodes.push(add);
  // Splits, search, font size and palette: the same entries as the window's
  // right-click menu, opened from the bar.
  const more = iconButton({
    icon: 'ui/more',
    size: 'sm',
    label: t('plugin.terminal.menu.title', null, 'Terminal menu'),
    onClick: (event) => {
      const rect = more.getBoundingClientRect?.() || { left: 0, bottom: 0 };
      openContextMenu(terminalContextMenu(), rect.left, rect.bottom);
      event?.stopPropagation?.();
    },
  });
  more.classList.add('terminal-menu-btn');
  nodes.push(more);
  tabstripEl.replaceChildren(...nodes);
}

/* ── per-tab terminal ─────────────────────────────────────────── */

/**
 * An OSC 8 hyperlink was clicked (Claude Code prints its login URL as one,
 * `ls --hyperlink` and every modern CLI do the same). Hand it to the app's
 * link handler — the Browser plugin by default — instead of letting xterm
 * fall back to `confirm()` + `window.open()`, which the kiosk refuses.
 * Outside the kiosk a plain browser tab is still the right destination.
 */
function openTerminalLink(url) {
  if (!url) return;
  if (isKiosk()) {
    void openUrl(url);
    return;
  }
  window.open(url, '_blank', 'noopener');
}

function createTerminalFor(tab) {
  const term = new window.Terminal({
    // The cursor is fx.js's (see terminalTheme): xterm's is a transparent
    // 1px bar that never blinks, so it cannot show through or hide a glyph.
    cursorBlink: false,
    cursorStyle: 'bar',
    cursorWidth: 1,
    cursorInactiveStyle: 'none',
    allowTransparency: true,
    // The search addon's match highlights and count use decorations, which
    // xterm 5 still files under its proposed API.
    allowProposedApi: true,
    fontFamily: terminalFont(),
    fontSize,
    lineHeight: LINE_HEIGHT[terminalStyle],
    scrollback: 5000,
    theme: terminalTheme(),
    // xterm's OSC 8 links are clickable even without a handler, but its
    // fallback is a JS confirm followed by a popup the shell blocks. Route
    // them through the same link router as every other link in the app.
    linkHandler: {
      allowNonHttpProtocols: false,
      activate: (_event, text) => openTerminalLink(text),
    },
  });
  tab.term = term;
  tab.fitAddon = new window.FitAddon.FitAddon();
  term.loadAddon(tab.fitAddon);
  if (window.SearchAddon) {
    try {
      tab.searchAddon = new window.SearchAddon.SearchAddon();
      term.loadAddon(tab.searchAddon);
      tab.searchAddon.onDidChangeResults?.((r) => {
        if (paneFocused(tab)) showFindResult(r);
      });
    } catch (_) {
      tab.searchAddon = null;
    }
  }
  term.open(tab.hostEl);
  // A click (or tap) in a pane focuses it: the keyboard, status and search
  // follow. xterm's textarea takes the DOM focus either way.
  tab.hostEl.addEventListener('pointerdown', () => focusPane(tab.id, { focusTerm: false }));
  term.textarea?.addEventListener('focus', () => {
    if (!paneFocused(tab)) focusPane(tab.id, { focusTerm: false });
  });
  selectRenderer(tab);
  tab.fx = createTerminalFx({
    term,
    host: tab.hostEl,
    style: terminalStyle,
    calm: calmCursor,
    // OSC 7 from the shell integration: the status line follows `cd`.
    onCwd: (cwd) => {
      tab.cwd = cwd;
      if (paneFocused(tab)) renderStatus();
    },
    onCommand: ({ code, ms }) => {
      tab.last = { code, ms };
      if (paneFocused(tab)) renderStatus();
    },
  });
  term.onResize(() => {
    if (!paneFocused(tab)) return;
    renderStatus();
    flashResizing();
  });

  term.onData((data) => queueInput(tab, withCtrl(data)));
  // Ctrl/Cmd+C and Ctrl/Cmd+V have to be decided by the terminal, not the
  // browser: without this, Ctrl+C is always a SIGINT (xterm sends \x03) and a
  // selection cannot be copied — xterm's WebGL selection is not a DOM
  // selection, so the browser's own copy would find nothing.
  term.attachCustomKeyEventHandler((event) => onTerminalKey(tab, event));
  // The shell's own title escape (OSC 0/2) is the tab label.
  term.onTitleChange((title) => {
    tab.title = (title || '').trim();
    renderTabs();
  });

  tab.observer = new ResizeObserver(() => onHostResized(tab));
  tab.observer.observe(tab.hostEl);

  fit(tab);
}

/**
 * Load the canvas renderer as the fallback below WebGL. Idempotent, and a
 * no-op when the addon is missing or refuses to load — whatever renderer is
 * already active (the DOM one) stays in place.
 */
function useCanvasRenderer(tab) {
  if (tab.canvasAddon || !tab.term || !window.CanvasAddon) return;
  try {
    tab.canvasAddon = new window.CanvasAddon.CanvasAddon();
    tab.term.loadAddon(tab.canvasAddon);
  } catch (_) {
    tab.canvasAddon = null; // keep the DOM renderer
  }
}

/**
 * Pick the fastest renderer the platform can give us: WebGL, then canvas,
 * then the built-in DOM renderer (see `ensureAssets`). A lost WebGL context
 * demotes to canvas rather than leaving a blank terminal.
 */
function selectRenderer(tab) {
  if (!tab.term) return;
  if (window.WebglAddon) {
    try {
      const webgl = new window.WebglAddon.WebglAddon();
      webgl.onContextLoss(() => {
        try {
          webgl.dispose();
        } catch (_) {
          /* already disposed */
        }
        useCanvasRenderer(tab);
        console.info('terminal: WebGL context lost — renderer =',
          tab.canvasAddon ? 'canvas' : 'dom');
      });
      tab.term.loadAddon(webgl);
      console.info('terminal: renderer = webgl');
      return;
    } catch (err) {
      console.info('terminal: WebGL unavailable, trying canvas:', err?.message ?? err);
    }
  }
  useCanvasRenderer(tab);
  console.info('terminal: renderer =', tab.canvasAddon ? 'canvas' : 'dom');
}

function fit(tab) {
  try {
    tab.fitAddon?.fit();
  } catch (_) {
    /* hidden or zero-sized window — harmless */
  }
}

function onHostResized(tab) {
  if (!paneVisible(tab)) return; // hidden hosts measure 0×0
  fit(tab);
  if (!tab.term || !tab.sessionId) return;
  window.clearTimeout(tab.resizeTimer);
  tab.resizeTimer = window.setTimeout(() => {
    if (!tab.sessionId || !paneVisible(tab)) return;
    void post('/api/terminal/resize', { session: tab.sessionId, cols: tab.term.cols, rows: tab.term.rows }).catch(() => {});
  }, 150);
}

function queueInput(tab, data) {
  tab.inputQueue.push(data);
  if (tab.flushTimer) return;
  tab.flushTimer = setTimeout(() => void flushInput(tab), 8);
}

async function flushInput(tab) {
  tab.flushTimer = null;
  const data = tab.inputQueue.join('');
  tab.inputQueue = [];
  if (!data || !tab.sessionId) return;
  try {
    await post('/api/terminal/input', { session: tab.sessionId, data });
  } catch (_) {
    /* the stream will report the session state */
  }
}

/* ── clipboard ────────────────────────────────────────────────── */

/**
 * Ctrl/Cmd+C copies the selection when there is one and stays a SIGINT
 * otherwise — the standard terminal trade-off. Ctrl/Cmd+V pastes. Shift is
 * not excluded, so the classic Ctrl+Shift+C / Ctrl+Shift+V pair works too.
 *
 * Returning false tells xterm the key was handled: it must not reach the PTY,
 * which is what keeps a copy from interrupting the foreground process.
 */
function onTerminalKey(tab, event) {
  if (event.type !== 'keydown') return true; // keypress repeats pass through
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return true;
  // The window's own shortcuts (panes.js `terminalShortcut`): font size,
  // search, splits and pane focus. Never sent to the shell.
  const shortcut = terminalShortcut(event);
  if (shortcut) {
    event.preventDefault();
    runShortcut(shortcut);
    return false;
  }
  const key = (event.key || '').toLowerCase();
  if (key === 'c') return copySelection(tab) ? false : true;
  if (key === 'v') {
    // Cancel the browser default: returning false only stops xterm's own key
    // handling, the native `paste` event would still fire on xterm's textarea
    // and paste the clipboard a second time.
    event.preventDefault();
    void pasteFromClipboard(tab);
    return false;
  }
  return true;
}

/** Copy the tab's current xterm selection through the central clipboard service. */
function copySelection(tab) {
  const selection = tab?.term?.getSelection?.() || '';
  if (!selection) return false;
  void copyText(selection, { source: TERMINAL_PLUGIN });
  return true;
}

/**
 * Paste clipboard text into the tab's shell. `term.paste` honours bracketed-paste
 * mode (vim/tmux see a paste instead of a burst of typed keys) and flows
 * through `onData` like any other input.
 */
async function pasteFromClipboard(tab) {
  const text = await readClipboardText();
  if (!text) {
    toast(t('plugin.terminal.toast.clipboardUnavailable', null, 'Clipboard unavailable'), { type: 'error' });
    return;
  }
  tab?.term?.paste(text);
}

/* ── panes ────────────────────────────────────────────────────── */

/** Shells open in the window, across every tab. */
function canAddShell() {
  if (panes.length < MAX_TABS) return true;
  toast(tp('plugin.terminal.toast.tabLimit', MAX_TABS), { type: 'error' });
  return false;
}

/**
 * A new pane (one xterm + one PTY session) for `tab`. Its host is not placed
 * yet: `layoutTab` puts it where the tree says.
 */
function createPane(tab, sessionId = null) {
  const seq = ++paneSeq;
  const pane = {
    id: `p${seq}`,
    seq,
    tabId: tab.id,
    sessionId: null,
    title: '',
    shell: '',
    cwd: '',
    status: t('plugin.terminal.status.connecting', null, 'connecting…'),
    last: null,
    term: null,
    fx: null,
    fitAddon: null,
    canvasAddon: null,
    searchAddon: null,
    hostEl: null,
    observer: null,
    resizeTimer: null,
    resyncing: false,
    inputQueue: [],
    flushTimer: null,
    outQueue: [],
    outBytes: 0,
    outTimer: null,
    pendingSession: sessionId,
  };
  pane.hostEl = document.createElement('div');
  // `is-active` keeps core's `.terminal-host` rule showing it: visibility is
  // the tab group's job now (`.terminal-group.is-active`).
  pane.hostEl.className = 'terminal-host is-active';
  pane.hostEl.dataset.pane = pane.id;
  panes.push(pane);
  return pane;
}

/** Open a placed pane's terminal and give it a shell. */
function startPane(pane) {
  if (pane.term) return;
  createTerminalFor(pane);
  void attachSession(pane, pane.pendingSession);
  pane.pendingSession = null;
}

/** Build the DOM for a layout node (hosts are moved, never re-created). */
function layoutNode(node) {
  if (node.pane) return node.pane.hostEl;
  const el = document.createElement('div');
  el.className = 'terminal-split';
  el.dataset.dir = node.dir;
  el.append(layoutNode(node.a), layoutNode(node.b));
  return el;
}

/** Re-place a tab's panes after its tree changed, then refit them. */
function layoutTab(tab) {
  if (!tab?.el) return;
  const list = leaves(tab.root);
  tab.el.classList.toggle('is-split', list.length > 1);
  if (tab.root) tab.el.replaceChildren(layoutNode(tab.root));
  else tab.el.replaceChildren();
  const focused = focusedPane(tab);
  for (const pane of list) pane.hostEl?.classList.toggle('is-focused', pane === focused);
  if (tab.id === activeTabId) {
    for (const pane of list) {
      fit(pane);
      onHostResized(pane);
      pane.fx?.relayout();
    }
  }
}

/** Give a pane the keyboard (and the status line, the search bar). */
function focusPane(id, { focusTerm = true } = {}) {
  const pane = panes.find((p) => p.id === id);
  const tab = pane && tabs.find((t) => t.id === pane.tabId);
  if (!pane || !tab) return;
  const changed = tab.focusId !== pane.id;
  tab.focusId = pane.id;
  for (const p of leaves(tab.root)) p.hostEl?.classList.toggle('is-focused', p === pane);
  if (tab.id !== activeTabId) {
    setActiveTab(tab.id);
    return;
  }
  if (changed) {
    renderStatus();
    renderTabs();
    persist();
    if (findEl && !findEl.classList.contains('hidden')) clearFindDecorations();
  }
  if (focusTerm) pane.term?.focus?.();
}

/**
 * Split the active tab's focused pane: `row` puts the new shell on the right,
 * `col` below.
 */
function splitPane(dir) {
  const tab = activeTab();
  const target = focusedPane(tab);
  if (!tab || !target || !canAddShell()) return null;
  const pane = createPane(tab);
  tab.root = splitLeaf(tab.root, target, pane, dir === 'col' ? 'col' : 'row');
  tab.focusId = pane.id;
  layoutTab(tab);
  startPane(pane);
  layoutTab(tab);
  renderStatus();
  renderTabs();
  pane.term?.focus?.();
  persist();
  return pane;
}

/** Move the focus to the next / previous pane of the active tab. */
function cyclePane(step) {
  const tab = activeTab();
  const next = tab && neighbourLeaf(tab.root, focusedPane(tab), step);
  if (next) focusPane(next.id);
}

/**
 * Close one pane (its X in the menu, Ctrl+Shift+W, or its shell exiting).
 * The last pane of a tab closes the tab.
 */
function closePane(id, { endSession = true } = {}) {
  const pane = panes.find((p) => p.id === id);
  if (!pane) return;
  const tab = tabs.find((t) => t.id === pane.tabId);
  if (tab && leaves(tab.root).length <= 1) {
    closeTab(tab.id);
    return;
  }
  const session = pane.sessionId;
  panes = panes.filter((p) => p !== pane);
  if (tab) {
    const next = neighbourLeaf(tab.root, pane, -1);
    tab.root = removeLeaf(tab.root, pane);
    if (tab.focusId === pane.id) tab.focusId = next?.id || leaves(tab.root)[0]?.id || null;
  }
  destroyPane(pane);
  if (endSession && session) void post('/api/terminal/close', { session }).catch(() => {});
  if (tab) {
    layoutTab(tab);
    if (tab.id === activeTabId) {
      renderStatus();
      focusedPane(tab)?.term?.focus?.();
    }
  }
  renderTabs();
  persist();
}

/* ── tabs ─────────────────────────────────────────────────────── */

/**
 * A new tab: one pane with a fresh shell (or `sessionId`), or the panes of a
 * stored `layout` (a tree of session ids, see panes.js).
 */
function createTab({ sessionId = null, layout = null, focus = null, activate = true } = {}) {
  if (!canAddShell()) return null;
  const seq = ++tabSeq;
  const tab = { id: `t${seq}`, seq, root: null, focusId: null, el: null };
  tab.el = document.createElement('div');
  tab.el.className = 'terminal-group';
  tileEl.insertBefore(tab.el, findEl || keysEl || statusEl);
  if (layout) {
    tab.root = storedToLayout(layout, (id) => (panes.length < MAX_TABS ? createPane(tab, id) : null));
  }
  if (!tab.root) tab.root = { pane: createPane(tab, sessionId) };
  const list = leaves(tab.root);
  tab.focusId = (list.find((p) => p.pendingSession && p.pendingSession === focus) || list[0]).id;
  tabs.push(tab);
  layoutTab(tab);
  // Activate before opening the terminals: xterm measures its font from the
  // live DOM, and a terminal opened inside a `display: none` host would
  // measure 0×0 and then refuse to fit (see setActiveTab). With the tab
  // activated first, the hosts are visible by the time xterm opens.
  if (activate) setActiveTab(tab.id);
  for (const pane of list) startPane(pane);
  if (activate) {
    layoutTab(tab);
    focusedPane(tab)?.term?.focus?.();
  } else {
    renderTabs();
  }
  return tab;
}

/** Tear a pane down: timers, observer, xterm, host. */
function destroyPane(tab) {
  if (tab.capture) finishCapture(tab);
  tab.runOnReady = null;
  if (tab.observer) {
    tab.observer.disconnect();
    tab.observer = null;
  }
  window.clearTimeout(tab.flushTimer);
  window.clearTimeout(tab.resizeTimer);
  if (tab.outTimer !== null) window.clearTimeout(tab.outTimer);
  tab.flushTimer = null;
  tab.resizeTimer = null;
  tab.outTimer = null;
  tab.inputQueue = [];
  tab.outQueue = [];
  tab.outBytes = 0;
  try {
    tab.fx?.dispose();
  } catch (_) {
    /* already gone */
  }
  tab.fx = null;
  try {
    tab.term?.dispose();
  } catch (_) {
    /* already gone */
  }
  tab.term = null;
  tab.fitAddon = null;
  tab.canvasAddon = null;
  tab.searchAddon = null;
  tab.hostEl?.remove();
  tab.hostEl = null;
}

function closeTab(id) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const [tab] = tabs.splice(idx, 1);
  const wasActive = activeTabId === id;
  for (const pane of leaves(tab.root)) {
    const session = pane.sessionId;
    panes = panes.filter((p) => p !== pane);
    destroyPane(pane);
    // Best-effort: end the shell server-side. A failure here cannot stop the
    // tab from closing.
    if (session) void post('/api/terminal/close', { session }).catch(() => {});
  }
  tab.el?.remove();

  if (wasActive) {
    activeTabId = null;
    const next = tabs[idx] || tabs[idx - 1] || null;
    if (next) {
      setActiveTab(next.id);
    } else {
      // The window always keeps one shell: the last tab closing (its X, or a
      // shell exiting) opens a fresh one.
      renderTabs();
      createTab({});
      persist();
      return;
    }
  } else {
    renderTabs();
  }
  persist();
}

function setActiveTab(id) {
  const tab = tabs.find((t) => t.id === id) || null;
  if (!tab) return;
  activeTabId = id;
  for (const t of tabs) t.el?.classList.toggle('is-active', t.id === id);
  for (const pane of leaves(tab.root)) {
    const term = pane.term;
    if (term) {
      // A terminal opened while its host was hidden never measured its font
      // (xterm reads 0×0 from the unlaid-out DOM) and `FitAddon` then refuses
      // to fit it — `proposeDimensions()` bails while `cell.width` is 0.
      // `resize` with the current size makes xterm take the measurement when
      // its size is invalid, and only then can fit() size it to the host.
      try {
        term.resize(term.cols, term.rows);
      } catch (_) {
        /* not opened yet */
      }
      fit(pane);
      try {
        term.refresh(0, (term.rows || 1) - 1);
      } catch (_) {
        /* refresh is best-effort */
      }
    }
    onHostResized(pane);
    pane.fx?.relayout();
  }
  renderStatus();
  persist();
  renderTabs();
  if (findEl && !findEl.classList.contains('hidden')) clearFindDecorations();
  // Clicking a tab (or the `+`) must leave the keyboard in the shell, like
  // every terminal app — and renderTabs() just replaced the button that held
  // focus. Focus after the rebuild so nothing steals it back.
  focusedPane(tab)?.term?.focus?.();
}

/* ── search in scrollback ─────────────────────────────────────── */

/** The search decorations (the addon needs them for its match count). */
function findDecorations() {
  const accent = tileVar('--accent', '#8ab4ff');
  return {
    matchBackground: tileVar('--terminal-selection', 'rgba(255,255,255,.18)'),
    matchBorder: 'transparent',
    matchOverviewRuler: accent,
    activeMatchBackground: accent,
    activeMatchBorder: accent,
    activeMatchColorOverviewRuler: accent,
  };
}

function buildFindBar() {
  findEl = document.createElement('div');
  findEl.className = 'terminal-findbar hidden';
  findEl.setAttribute('role', 'search');
  findEl.setAttribute('aria-label', t('plugin.terminal.find.title', null, 'Search the scrollback'));
  const search = searchBar({ placeholder: t('plugin.terminal.find.placeholder', null, 'Search the scrollback') });
  search.classList?.add?.('terminal-find-field');
  findInput = search.input;
  findInput.setAttribute('aria-label', t('plugin.terminal.find.title', null, 'Search the scrollback'));
  findInput.setAttribute('autocomplete', 'off');
  findInput.setAttribute('spellcheck', 'false');
  findCountEl = document.createElement('span');
  findCountEl.className = 'terminal-find-count';
  findCountEl.setAttribute('aria-live', 'polite');
  const prev = toolButton('ui/chevron-up', t('plugin.terminal.find.previous', null, 'Previous match'), () => findStep(true));
  const next = toolButton('ui/chevron-down', t('plugin.terminal.find.next', null, 'Next match'), () => findStep(false));
  const close = toolButton('ui/close', t('plugin.terminal.find.close', null, 'Close search'), () => closeFind());
  let debounce = null;
  findInput.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => findStep(false, true), 120);
  });
  findInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(debounce);
      findStep(!!event.shiftKey);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation?.();
      closeFind();
    }
  });
  findEl.append(search, findCountEl, prev, next, close);
  return findEl;
}

/** Open the search bar for the focused pane (optionally with a query). */
function openFind(query, options = {}) {
  if (!findEl || !activePane()?.searchAddon) return;
  findOptions = { regex: !!options.regex, caseSensitive: !!options.caseSensitive };
  findEl.classList.remove('hidden');
  if (typeof query === 'string' && query) findInput.value = query;
  findInput.focus?.();
  findInput.select?.();
  if (findInput.value) findStep(!!options.backwards, true);
  // The bar takes a row from the terminal: refit the visible panes.
  for (const pane of leaves(activeTab()?.root)) onHostResized(pane);
}

/** One search step in the focused pane; `fresh` restarts at the top match. */
function findStep(backwards, fresh = false) {
  const pane = activePane();
  const addon = pane?.searchAddon;
  if (!addon) return;
  const query = findInput?.value || '';
  if (!query) {
    clearFindDecorations();
    showFindResult({ resultIndex: -1, resultCount: 0 });
    return;
  }
  const opts = {
    regex: findOptions.regex,
    caseSensitive: findOptions.caseSensitive,
    incremental: fresh && !backwards,
    decorations: findDecorations(),
  };
  let found = false;
  try {
    found = backwards ? addon.findPrevious(query, opts) : addon.findNext(query, opts);
  } catch (_) {
    found = false; // an invalid regex
  }
  if (!found) showFindResult({ resultIndex: -1, resultCount: 0 });
}

function showFindResult({ resultIndex = -1, resultCount = 0 } = {}) {
  if (!findCountEl) return;
  const query = findInput?.value || '';
  let text = '';
  if (query) {
    if (!resultCount) text = t('plugin.terminal.find.none', null, 'No matches');
    else if (resultIndex >= 0) {
      text = t('plugin.terminal.find.count', { index: resultIndex + 1, count: resultCount }, `${resultIndex + 1} of ${resultCount}`);
    } else {
      text = t('plugin.terminal.find.total', { count: resultCount }, `${resultCount} matches`);
    }
  }
  findCountEl.textContent = text;
  findEl?.classList.toggle('is-empty', !!query && !resultCount);
}

function clearFindDecorations() {
  for (const pane of panes) {
    try {
      pane.searchAddon?.clearDecorations();
    } catch (_) {
      /* best-effort */
    }
  }
}

function closeFind() {
  if (!findEl || findEl.classList.contains('hidden')) return;
  findEl.classList.add('hidden');
  clearFindDecorations();
  showFindResult({});
  for (const pane of leaves(activeTab()?.root)) onHostResized(pane);
  activePane()?.term?.focus?.();
}

/* ── font size and palette ────────────────────────────────────── */

/** Apply a font size to every pane, and remember it unless `save` is false. */
function setFontSize(size, { save = true } = {}) {
  const next = clampFontSize(size);
  const changed = next !== fontSize;
  fontSize = next;
  for (const pane of panes) {
    if (!pane.term || pane.term.options.fontSize === next) continue;
    pane.term.options.fontSize = next;
    fit(pane);
    onHostResized(pane);
    pane.fx?.relayout();
  }
  if (changed && save) void saveSettings({ font_size: next });
  if (changed) flashResizing();
}

/** Switch the palette (the tokens on the window), remember it unless told not to. */
function setPalette(name, { save = true } = {}) {
  const next = normalizePalette(name);
  const changed = next !== paletteName;
  paletteName = next;
  applyPalette(next);
  if (changed && save) void saveSettings({ palette: next });
}

function applyPalette(name) {
  if (!tileEl) return;
  for (const [prop, value] of paletteVars(name)) {
    if (value) tileEl.style.setProperty(prop, value);
    else tileEl.style.removeProperty(prop);
  }
  tileEl.dataset.palette = normalizePalette(name);
  applyTerminalTheme();
}

async function loadSettings() {
  try {
    const res = await apiFetch('/api/terminal/settings');
    const settings = res?.data?.settings;
    if (settings) {
      setFontSize(settings.font_size ?? DEFAULT_FONT_SIZE, { save: false });
      setPalette(settings.palette ?? DEFAULT_PALETTE, { save: false });
    }
  } catch (_) {
    /* defaults */
  }
}

async function saveSettings(patch) {
  try {
    await post('/api/terminal/settings', patch);
  } catch (_) {
    /* kept for this session; the server copy catches up next time */
  }
}

/** Run one window shortcut (keys, the menu, or the assistant). */
function runShortcut(action) {
  if (action === 'font-bigger') setFontSize(fontSize + 1);
  else if (action === 'font-smaller') setFontSize(fontSize - 1);
  else if (action === 'font-reset') setFontSize(DEFAULT_FONT_SIZE);
  else if (action === 'find') openFind();
  else if (action === 'split-right') splitPane('row');
  else if (action === 'split-down') splitPane('col');
  else if (action === 'close-pane') {
    const pane = activePane();
    if (pane) closePane(pane.id);
  } else if (action === 'focus-next') cyclePane(1);
  else if (action === 'focus-previous') cyclePane(-1);
}

/* ── persistence ──────────────────────────────────────────────── */

/** Remember which sessions the tabs hold (and how they are split), so a
 *  remount reattaches them. */
function persist() {
  const current = activePane();
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 2,
      tabs: tabs
        .map((tab) => ({ layout: layoutToStored(tab.root), focus: focusedPane(tab)?.sessionId || null }))
        .filter((tab) => tab.layout),
      active: current?.sessionId || null,
    }));
  } catch (_) {
    /* storage full or blocked — the tabs just won't restore */
  }
}

/**
 * The stored tab list: `{ tabs: [{ layout, focus }], active }`. The pre-split
 * shape (`{ ids, active }`, one shell per tab) and the pre-tabs single-session
 * key are read too.
 */
function readStoredTabs() {
  let stored = null;
  try {
    stored = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
  } catch (_) {
    stored = null;
  }
  let list = [];
  if (Array.isArray(stored?.tabs)) {
    list = stored.tabs
      .filter((tab) => tab && tab.layout)
      .map((tab) => ({ layout: tab.layout, focus: typeof tab.focus === 'string' ? tab.focus : null }));
  } else if (Array.isArray(stored?.ids)) {
    list = stored.ids.filter((id) => typeof id === 'string' && id).map((id) => ({ layout: id, focus: id }));
  }
  const active = typeof stored?.active === 'string' ? stored.active : null;
  const legacy = sessionStorage.getItem(LEGACY_STORAGE_KEY);
  if (legacy) {
    sessionStorage.removeItem(LEGACY_STORAGE_KEY);
    if (!list.length) return { tabs: [{ layout: legacy, focus: legacy }], active: legacy };
  }
  return { tabs: list, active };
}

async function restoreTabs() {
  const { tabs: stored, active } = readStoredTabs();
  for (const entry of stored) {
    if (!tileEl) return; // unmounted while restoring
    createTab({ layout: entry.layout, focus: entry.focus, activate: false });
  }
  if (!tabs.length) {
    createTab({});
    return;
  }
  const owner = panes.find((p) => p.sessionId === active);
  const target = (owner && tabs.find((t) => t.id === owner.tabId)) || tabs[0];
  if (owner) target.focusId = owner.id;
  setActiveTab(target.id);
  layoutTab(target);
}

/* ── session lifecycle ────────────────────────────────────────── */

/** Give a tab a PTY: reattach to `stored`, or start a fresh shell. */
async function attachSession(tab, stored = null) {
  if (stored) {
    tab.sessionId = stored;
    updateTabStatus(tab, t('plugin.terminal.status.connecting', null, 'connecting…'));
    return; // the window stream replays it — or answers `gone`
  }
  const dims = tab.fitAddon?.proposeDimensions?.() || null;
  let res;
  try {
    res = await post('/api/terminal/sessions', {
      cols: dims?.cols || tab.term?.cols || 80,
      rows: dims?.rows || tab.term?.rows || 24,
    });
  } catch (err) {
    if (!panes.includes(tab)) return; // closed while starting
    toast(err?.message || t('plugin.terminal.toast.startFailed', null, 'Terminal: could not start a shell'), { type: 'error' });
    if (panes.length > 1) {
      closePane(tab.id, { endSession: false });
      return;
    }
    updateTabStatus(tab, t('plugin.terminal.status.startFailed', null, 'could not start a shell'));
    return;
  }
  if (!panes.includes(tab)) return;
  tab.sessionId = res?.data?.id || null;
  if (!tab.sessionId) {
    updateTabStatus(tab, t('plugin.terminal.status.startFailed', null, 'could not start a shell'));
    return;
  }
  updateTabStatus(tab, t('plugin.terminal.status.connecting', null, 'connecting…'));
  const early = earlyReady.get(tab.sessionId);
  if (early) {
    earlyReady.delete(tab.sessionId);
    applyReady(tab, early);
  }
  persist();
}

function connect() {
  stopStream();
  const ctrl = new AbortController();
  streamAbort = ctrl;
  void runStream(ctrl);
}

/** Close the window stream and cancel a pending reconnect. */
function stopStream() {
  window.clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const ctrl = streamAbort;
  streamAbort = null;
  if (ctrl) {
    try {
      ctrl.abort();
    } catch (_) {
      /* already aborted */
    }
  }
}

function requestStream(path, options) {
  if (typeof coreApi.apiRequest === 'function') return coreApi.apiRequest(path, options);
  // Preserve hot-install compatibility with an already-open older core page.
  const token = getToken();
  return fetch(path, { ...options, headers: token ? { Authorization: `Bearer ${token}` } : {} });
}

/**
 * Read the window's SSE frames off `/api/terminal/events` with a streaming
 * fetch — one connection for every tab (see `streamAbort`).
 * `EventSource` would be the obvious tool, but it cannot set an
 * `Authorization` header — and the session cookie it falls back on is not
 * always there (the kiosk webview keeps localStorage but not its cookies, so
 * the app is signed in while `EventSource` gets a 401 and dies with
 * `readyState === CLOSED`). A fetch body reader authenticates exactly like
 * every other call and reports real HTTP statuses.
 */
async function runStream(ctrl) {
  const expect = panes.map((t) => t.sessionId).filter(Boolean).join(',');
  let res;
  try {
    const query = expect ? `?expect=${encodeURIComponent(expect)}` : '';
    res = await requestStream(`/api/terminal/events${query}`, {
      cache: 'no-store',
      signal: ctrl.signal,
    });
  } catch (_) {
    if (ctrl.signal.aborted || streamAbort !== ctrl) return;
    scheduleReconnect();
    return;
  }
  if (ctrl.signal.aborted || streamAbort !== ctrl) return;

  if (!res.ok || !res.body) {
    if (ctrl.signal.aborted || streamAbort !== ctrl) return;
    if (res.status === 401) {
      const tab = activePane();
      if (tab) updateTabStatus(tab, t('plugin.terminal.status.expired', null, 'session expired. Sign in again'));
      scheduleReconnect(5000);
      return;
    }
    scheduleReconnect();
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // Consume frames by index and slice the remainder once: reslicing the
      // whole buffer per frame is quadratic, and a busy TUI can pack many
      // frames into one read.
      let start = 0;
      let end;
      while ((end = buffer.indexOf('\n\n', start)) !== -1) {
        const frame = buffer.slice(start, end);
        start = end + 2;
        const line = frame.split('\n').find((l) => l.startsWith('data:'));
        if (line) handleFrame(line.slice(5).trim());
        if (!tileEl) {
          stopStream();
          return;
        }
      }
      if (start > 0) buffer = buffer.slice(start);
    }
  } catch (_) {
    if (ctrl.signal.aborted) return;
  }
  if (ctrl.signal.aborted || streamAbort !== ctrl || !tileEl) return;
  // The server closed the stream without an exit for every tab: network drop
  // or a core restart. Reattach; each session's replay refills its terminal.
  scheduleReconnect();
}

function scheduleReconnect(delay = RECONNECT_DELAY) {
  if (!tileEl) return;
  const tab = activePane();
  if (tab) updateTabStatus(tab, t('plugin.terminal.status.reconnecting', null, 'reconnecting…'));
  window.clearTimeout(reconnectTimer);
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    // The reconnected stream replays every session from the start; each tab
    // resets itself in its `ready` handler, before the replay lands.
    for (const t of panes) t.resyncing = true;
    connect();
  }, delay);
}

/** Dispatch one multiplexed frame to the tab that owns its session. */
function handleFrame(data) {
  let msg;
  try {
    msg = JSON.parse(data);
  } catch (_) {
    return;
  }
  const session = msg.session;
  if (!session) return;
  if (msg.type === 'gone') {
    // A session the window restored is gone server-side (server restart, the
    // shell was killed): a tab lives only as long as its shell, so close it.
    const tab = panes.find((t) => t.sessionId === session);
    if (tab) closePane(tab.id, { endSession: false });
    return;
  }
  const tab = panes.find((t) => t.sessionId === session);
  if (!tab) {
    // A new shell's `ready` can beat the POST that names its session to the
    // tab: keep it so `attachSession` can apply it (shell/cwd for the status).
    if (msg.type === 'ready') {
      earlyReady.set(session, msg);
      if (earlyReady.size > MAX_TABS * 2) earlyReady.delete(earlyReady.keys().next().value);
    }
    return; // otherwise a session this window no longer shows
  }
  if (msg.type === 'ready') {
    applyReady(tab, msg);
  } else if (msg.type === 'out') {
    queueOutput(tab, b64ToBytes(msg.data));
  } else if (msg.type === 'exit') {
    // The shell is gone: a pane lives only as long as its shell. Its tab
    // closes with its last pane, and the last tab opens a fresh one.
    closePane(tab.id, { endSession: false });
  }
}

/** A session announced itself: name its shell and cwd, resync a reconnect. */
function applyReady(tab, msg) {
  tab.shell = msg.shell || '';
  tab.cwd = msg.cwd || '';
  if (tab.resyncing) {
    // Reconnect: the server is about to replay this session's scrollback
    // from the start, so drop what the terminal already shows first.
    tab.resyncing = false;
    try {
      tab.term?.reset();
    } catch (_) {
      /* reset is best-effort */
    }
  }
  updateTabStatus(tab, t('plugin.terminal.status.connected', null, 'connected'));
  renderTabs(); // the tooltip can name the shell now
  onHostResized(tab);
  if (tab.runOnReady) {
    const job = tab.runOnReady;
    tab.runOnReady = null;
    sendRun(tab, job);
  }
}

/** Buffer a chunk of a tab's output and schedule the coalesced write. */
function queueOutput(tab, bytes) {
  if (tab.capture) captureOutput(tab, bytes);
  tab.outQueue.push(bytes);
  tab.outBytes += bytes.length;
  if (tab.outTimer === null) tab.outTimer = window.setTimeout(() => flushOutput(tab), OUT_FLUSH_MS);
}

/** Write everything buffered so far to the tab's terminal as a single chunk. */
function flushOutput(tab) {
  if (tab.outTimer !== null) {
    window.clearTimeout(tab.outTimer);
    tab.outTimer = null;
  }
  if (!tab.outQueue.length) return;
  let merged;
  if (tab.outQueue.length === 1) {
    merged = tab.outQueue[0];
  } else {
    merged = new Uint8Array(tab.outBytes);
    let at = 0;
    for (const chunk of tab.outQueue) {
      merged.set(chunk, at);
      at += chunk.length;
    }
  }
  tab.outQueue = [];
  tab.outBytes = 0;
  tab.term?.write(merged);
}

/* ── window surface contract ──────────────────────────────────── */

export function mountTerminalTile() {
  if (tileEl) return tileEl;
  buildTile();
  void boot();
  return tileEl;
}

/** Load xterm (once) and restore the tab list. */
async function boot() {
  try {
    await ensureAssets();
  } catch (err) {
    setStatus(t('plugin.terminal.status.xtermFailed', null, 'could not load the terminal display'));
    toast(t('plugin.terminal.toast.xtermFailed', null, 'Terminal: the terminal display failed to load'), { type: 'error' });
    return;
  }
  if (!tileEl) return; // unmounted while loading
  await loadSettings();
  if (!tileEl) return;
  await restoreTabs();
  if (!tileEl) return;
  connect();
  booted = true;
  takeRunHandOff();
  runPending();
}

export function unmountTerminalTile() {
  booted = false;
  stopStream();
  for (const pane of panes) destroyPane(pane);
  panes = [];
  tabs = [];
  activeTabId = null;
  findEl = null;
  findInput = null;
  findCountEl = null;
  window.clearTimeout(resizeFlashTimer);
  tileEl = null;
  tabstripEl = null;
  statusEl = null;
  keysEl = null;
  ctrlArmed = false;
  statusMainEl = null;
  statusSideEl = null;
  statusShown = '';
}

export function getTerminalTileElement() {
  return tileEl;
}

export function wireTerminalEvents() {
  /* Re-read the themed palette when the user changes appearance/theme. */
  window.addEventListener('appearance:change', applyTerminalTheme);
  /* A theme switch swaps the token stylesheet: re-read once it has loaded. */
  window.addEventListener('theme:change', () => {
    applyTerminalTheme();
    document.getElementById('theme-tokens')?.addEventListener('load', applyTerminalTheme, { once: true });
    window.setTimeout(applyTerminalTheme, 400);
  });
  /* Settings → Appearance → Terminal, or the stored value arriving after sign-in. */
  window.addEventListener('terminal:style', (event) => {
    const next = normalizeTerminalStyle(event.detail?.style ?? readTerminalStyle());
    if (next !== terminalStyle || tileEl?.dataset.terminalStyle !== next) applyTerminalStyle(next);
  });
  /* A pick in the top-bar Clipboard menu with this window focused: paste it
   * straight into the active shell (the menu already put it on the OS clipboard). */
  window.addEventListener('clipboard:paste', (event) => {
    const { text, focused } = event.detail || {};
    if (focused !== TERMINAL_PLUGIN || !text) return;
    activePane()?.term?.paste(text);
  });
  /* The assistant's terminal_find / terminal_pane / terminal_appearance. */
  window.addEventListener('agent:actions', onAgentActions);
  /* The Command widget: `{ run, enter }` through openPluginWith. */
  window.addEventListener('plugin:focus', (event) => {
    const d = event.detail;
    if (d?.name !== TERMINAL_PLUGIN || typeof d.run !== 'string') return;
    if (window.__pendingPluginFocus?.name === TERMINAL_PLUGIN) window.__pendingPluginFocus = null;
    pendingRun = { command: d.run, enter: d.enter !== false && takeRunToken(d.token), ts: Date.now() };
    runPending();
  });
}

/* ── the Command widget's runs (widget.js) ────────────────────── */

/** Where the last run's output is kept for the widget (this browser). */
const RUN_KEY = 'terminal.widget.lastRun';
/** A run's output is complete once the shell is quiet this long… */
const RUN_QUIET_MS = 1200;
/** …or after this long (a command that keeps printing), or this much. */
const RUN_MAX_MS = 15000;
const RUN_MAX_BYTES = 256 * 1024;

/** A run asked for before the window had booted (`{ command, enter, ts }`). */
let pendingRun = null;
let booted = false;

/** A hand-off left before the window mounted (`openPluginWith`). */
function takeRunHandOff() {
  const p = window.__pendingPluginFocus;
  if (p?.name !== TERMINAL_PLUGIN || typeof p.run !== 'string') return;
  window.__pendingPluginFocus = null;
  pendingRun = { command: p.run, enter: p.enter !== false && takeRunToken(p.token), ts: p.ts || Date.now() };
}

/** Only the Command widget may press Enter: it mints a one-time token in
 *  this page (widget.js run()); a hand-off without one only types. */
function takeRunToken(token) {
  const tokens = window[Symbol.for('shiny.terminal.runTokens')];
  return typeof token === 'string' && !!tokens?.delete(token);
}

/** Run the pending command in a new tab (or the focused shell when the
 *  window already has its eight shells). */
function runPending() {
  const job = pendingRun;
  if (!job || !tileEl || !booted) return;
  pendingRun = null;
  if (Date.now() - (job.ts || 0) > 60000) return;
  const command = job.command.replace(/[\r\n]+$/, '');
  if (!command.trim()) return;
  const run = { command, enter: job.enter };
  if (panes.length < MAX_TABS) {
    const tab = createTab({});
    const pane = tab ? focusedPane(tab) : null;
    if (pane) {
      pane.runOnReady = run;
      return;
    }
  }
  const pane = activePane();
  if (pane?.sessionId) sendRun(pane, run);
}

/** Type the command; with Enter, keep what it prints for the widget. */
function sendRun(pane, { command, enter }) {
  queueInput(pane, enter ? `${command}\r` : command);
  if (!enter) return;
  if (pane.capture) finishCapture(pane);
  pane.capture = { command, chunks: [], bytes: 0, quiet: 0, cut: false };
  pane.capture.max = window.setTimeout(() => {
    if (pane.capture) pane.capture.cut = true;
    finishCapture(pane);
  }, RUN_MAX_MS);
  publishRun({ command, output: '', running: true, at: Date.now() });
}

function captureOutput(pane, bytes) {
  const cap = pane.capture;
  cap.chunks.push(bytes);
  cap.bytes += bytes.length;
  window.clearTimeout(cap.quiet);
  if (cap.bytes >= RUN_MAX_BYTES) {
    cap.cut = true;
    finishCapture(pane);
    return;
  }
  cap.quiet = window.setTimeout(() => finishCapture(pane), RUN_QUIET_MS);
}

function finishCapture(pane) {
  const cap = pane.capture;
  if (!cap) return;
  pane.capture = null;
  window.clearTimeout(cap.quiet);
  window.clearTimeout(cap.max);
  const all = new Uint8Array(cap.bytes);
  let at = 0;
  for (const chunk of cap.chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  const output = runOutputText(new TextDecoder().decode(all), cap.command);
  publishRun({ command: cap.command, output, running: cap.cut, at: Date.now() });
}

/** Keep the last run for the widget and tell it (`terminal:run`). */
function publishRun(run) {
  try { localStorage.setItem(RUN_KEY, JSON.stringify(run)); } catch (_) { /* private mode */ }
  window.dispatchEvent(new CustomEvent('terminal:run', { detail: run }));
}

/** Apply the assistant's window tools (`src/view_tools.rs`). */
function onAgentActions(event) {
  if (!tileEl) {
    // Closed window: only the stored look matters, and the server has it.
    return;
  }
  for (const action of event?.detail || []) {
    if (!action || action.result !== 'ok') continue;
    const data = action.data || {};
    if (action.action === 'terminal_find') {
      if (data.query) {
        openFind(String(data.query), { backwards: !!data.backwards, regex: !!data.regex, caseSensitive: !!data.case_sensitive });
      } else {
        closeFind();
      }
    } else if (action.action === 'terminal_pane') {
      const map = {
        split_right: 'split-right', split_down: 'split-down', close: 'close-pane',
        focus_next: 'focus-next', focus_previous: 'focus-previous',
      };
      if (map[data.action]) runShortcut(map[data.action]);
    } else if (action.action === 'terminal_appearance') {
      if (data.font_size != null) setFontSize(data.font_size, { save: false });
      if (data.palette) setPalette(data.palette, { save: false });
    }
  }
}

export function terminalContextMenu() {
  const tab = activePane();
  const split = (activeTab() && leaves(activeTab().root).length > 1);
  return [
    {
      type: 'item',
      label: t('plugin.terminal.ctx.copy', null, 'Copy'),
      icon: 'ui/copy',
      disabled: !tab?.term?.getSelection?.(),
      onClick: () => copySelection(tab),
    },
    { type: 'item', label: t('plugin.terminal.ctx.paste', null, 'Paste'), icon: 'ui/clipboard', disabled: !tab, onClick: () => void pasteFromClipboard(tab) },
    {
      type: 'item',
      label: t('plugin.terminal.find.title', null, 'Search the scrollback'),
      icon: 'ui/search',
      disabled: !tab?.searchAddon,
      onClick: () => openFind(),
    },
    { type: 'separator' },
    { type: 'item', label: t('plugin.terminal.tab.new', null, 'New tab'), icon: 'ui/plus', onClick: () => void createTab({}) },
    { type: 'item', label: t('plugin.terminal.pane.splitRight', null, 'Split right'), icon: 'ui/grid', disabled: !tab, onClick: () => splitPane('row') },
    { type: 'item', label: t('plugin.terminal.pane.splitDown', null, 'Split down'), icon: 'ui/layers', disabled: !tab, onClick: () => splitPane('col') },
    { type: 'item', label: t('plugin.terminal.pane.next', null, 'Next pane'), icon: 'ui/chevron-right', disabled: !split, onClick: () => cyclePane(1) },
    { type: 'separator' },
    {
      type: 'submenu',
      label: t('plugin.terminal.font.title', { size: fontSize }, `Font size: ${fontSize}`),
      icon: 'ui/type',
      items: [
        { type: 'item', label: t('plugin.terminal.font.bigger', null, 'Bigger'), icon: 'ui/zoom-in', onClick: () => setFontSize(fontSize + 1) },
        { type: 'item', label: t('plugin.terminal.font.smaller', null, 'Smaller'), icon: 'ui/zoom-out', onClick: () => setFontSize(fontSize - 1) },
        { type: 'item', label: t('plugin.terminal.font.reset', null, 'Default size'), checked: fontSize === DEFAULT_FONT_SIZE, onClick: () => setFontSize(DEFAULT_FONT_SIZE) },
      ],
    },
    {
      type: 'submenu',
      label: t('plugin.terminal.palette.title', null, 'Colours'),
      icon: 'ui/palette',
      items: PALETTE_NAMES.map((name) => ({
        type: 'item',
        label: t(`plugin.terminal.palette.${name}`, null, name),
        checked: paletteName === name,
        onClick: () => setPalette(name),
      })),
    },
    { type: 'item', label: t('plugin.terminal.ctx.clearScrollback', null, 'Clear scrollback'), icon: 'ui/trash', disabled: !tab, onClick: () => tab?.term?.clear() },
    { type: 'separator' },
    ...(split ? [{ type: 'item', label: t('plugin.terminal.pane.close', null, 'Close pane'), icon: 'ui/close', danger: true, onClick: () => closePane(tab.id) }] : []),
    { type: 'item', label: t('plugin.terminal.ctx.closeTab', null, 'Close tab'), icon: 'ui/close', danger: true, disabled: !activeTab(), onClick: () => { const cur = activeTab(); if (cur) closeTab(cur.id); } },
  ];
}

export default {
  name: TERMINAL_PLUGIN,
  icon: 'ui/monitor',
  mount: mountTerminalTile,
  unmount: unmountTerminalTile,
  getElement: getTerminalTileElement,
  wireEvents: wireTerminalEvents,
  contextMenu: terminalContextMenu,
};
