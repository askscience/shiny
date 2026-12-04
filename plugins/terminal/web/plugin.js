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
 * Closing the window does NOT kill the shells: the tab list lives in
 * `sessionStorage`, so reopening (or reloading the page) reattaches every tab
 * and replays recent output.
 */

import { controlButton, iconButton, toast, decodeText, tabStrip, tab as tabItem } from '../../ui/index.js';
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

const { apiFetch, getToken } = coreApi;

export const TERMINAL_PLUGIN = 'terminal';

const VENDOR = `/plugins/${TERMINAL_PLUGIN}/vendor`;
const STORAGE_KEY = 'terminal.tabs';
const LEGACY_STORAGE_KEY = 'terminal.sessionId';

/** The strip's cap — the server also caps live PTY sessions per user. */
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
 * The window's tabs. Each owns one xterm and one PTY session on the server;
 * only the active one's host is visible. `activeTabId` always names one of
 * them while the window is mounted.
 */
let tabs = [];
let activeTabId = null;
let tabSeq = 0;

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
  for (const tab of tabs) {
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
  for (const tab of tabs) {
    if (!tab.term) continue;
    tab.fx?.setStyle(terminalStyle);
    if (tab.term.options.lineHeight !== LINE_HEIGHT[terminalStyle]) {
      tab.term.options.lineHeight = LINE_HEIGHT[terminalStyle];
    }
    // The new line height re-measures the cell on xterm's next render; fit
    // again after it so the grid matches the host.
    if (tab.id === activeTabId) {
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
  const tab = activeTab();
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
  if (tab.id === activeTabId) renderStatus();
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

function buildTile() {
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
  tileEl.append(tabstripEl, keysEl, statusEl);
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
      const tab = activeTab();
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

/** The tab's label: the shell's OSC title when it sets one, else its number. */
function tabLabel(tab) {
  return tab.title || t('plugin.terminal.tab.label', { n: tab.seq }, 'Terminal {n}');
}

/** The tab strip: one button per tab, plus a new-tab action. */
function renderTabs() {
  if (!tabstripEl) return;
  const nodes = [];
  for (const tab of tabs) {
    nodes.push(tabItem({
      label: tabLabel(tab),
      title: tab.shell ? `${tab.shell} — ${tab.cwd}` : tabLabel(tab),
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
    fontFamily: terminalFont(),
    fontSize: 13,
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
  term.open(tab.hostEl);
  selectRenderer(tab);
  tab.fx = createTerminalFx({
    term,
    host: tab.hostEl,
    style: terminalStyle,
    calm: calmCursor,
    // OSC 7 from the shell integration: the status line follows `cd`.
    onCwd: (cwd) => {
      tab.cwd = cwd;
      if (tab.id === activeTabId) renderStatus();
    },
    onCommand: ({ code, ms }) => {
      tab.last = { code, ms };
      if (tab.id === activeTabId) renderStatus();
    },
  });
  term.onResize(() => {
    if (tab.id !== activeTabId) return;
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
  if (tab.id !== activeTabId) return; // hidden hosts measure 0×0
  fit(tab);
  if (!tab.term || !tab.sessionId) return;
  window.clearTimeout(tab.resizeTimer);
  tab.resizeTimer = window.setTimeout(() => {
    if (!tab.sessionId || tab.id !== activeTabId) return;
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

/* ── tabs ─────────────────────────────────────────────────────── */

function createTab({ sessionId = null, activate = true } = {}) {
  if (tabs.length >= MAX_TABS) {
    toast(tp('plugin.terminal.toast.tabLimit', MAX_TABS), { type: 'error' });
    return null;
  }
  const seq = ++tabSeq;
  const tab = {
    id: `t${seq}`,
    seq,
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
    hostEl: null,
    observer: null,
    resizeTimer: null,
    resyncing: false,
    inputQueue: [],
    flushTimer: null,
    outQueue: [],
    outBytes: 0,
    outTimer: null,
  };
  tab.hostEl = document.createElement('div');
  tab.hostEl.className = 'terminal-host';
  tileEl.insertBefore(tab.hostEl, keysEl || statusEl);
  tabs.push(tab);
  // Activate before opening the terminal: xterm measures its font from the
  // live DOM, and a terminal opened inside a `display: none` host would
  // measure 0×0 and then refuse to fit (see setActiveTab). With the tab
  // activated first, the host is visible by the time xterm opens.
  if (activate) setActiveTab(tab.id);
  createTerminalFor(tab);
  if (activate) {
    onHostResized(tab);
    tab.term?.focus?.();
  } else {
    renderTabs();
  }
  void attachSession(tab, sessionId);
  return tab;
}

/** Tear a tab down: timers, observer, xterm, host. */
function destroyTab(tab) {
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
  tab.hostEl?.remove();
  tab.hostEl = null;
}

function closeTab(id) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const [tab] = tabs.splice(idx, 1);
  const wasActive = activeTabId === id;
  const session = tab.sessionId;
  destroyTab(tab);
  // Best-effort: end the shell server-side. A failure here cannot stop the tab
  // from closing.
  if (session) {
    void post('/api/terminal/close', { session }).catch(() => {});
  }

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
  for (const t of tabs) t.hostEl?.classList.toggle('is-active', t.id === id);
  const term = tab.term;
  if (term) {
    // A terminal opened while its host was hidden never measured its font
    // (xterm reads 0×0 from the unlaid-out DOM) and `FitAddon` then refuses to
    // fit it — `proposeDimensions()` bails while `cell.width` is 0. `resize`
    // with the current size makes xterm take the measurement when its size is
    // invalid, and only then can fit() size it to the host.
    try {
      term.resize(term.cols, term.rows);
    } catch (_) {
      /* not opened yet */
    }
    fit(tab);
    try {
      term.refresh(0, (term.rows || 1) - 1);
    } catch (_) {
      /* refresh is best-effort */
    }
  }
  onHostResized(tab);
  tab.fx?.relayout();
  renderStatus();
  persist();
  renderTabs();
  // Clicking a tab (or the `+`) must leave the keyboard in the shell, like
  // every terminal app — and renderTabs() just replaced the button that held
  // focus. Focus after the rebuild so nothing steals it back.
  term?.focus?.();
}

/* ── persistence ──────────────────────────────────────────────── */

/** Remember which sessions the tabs hold, so a remount reattaches them. */
function persist() {
  const current = activeTab();
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
      ids: tabs.map((t) => t.sessionId).filter(Boolean),
      active: current?.sessionId || null,
    }));
  } catch (_) {
    /* storage full or blocked — the tabs just won't restore */
  }
}

/** The stored tab list, migrating the pre-tabs single-session key. */
function readStoredTabs() {
  let stored = null;
  try {
    stored = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
  } catch (_) {
    stored = null;
  }
  const ids = Array.isArray(stored?.ids)
    ? stored.ids.filter((id) => typeof id === 'string' && id)
    : [];
  const active = typeof stored?.active === 'string' ? stored.active : null;
  const legacy = sessionStorage.getItem(LEGACY_STORAGE_KEY);
  if (legacy) {
    sessionStorage.removeItem(LEGACY_STORAGE_KEY);
    if (!ids.length) return { ids: [legacy], active: legacy };
  }
  return { ids, active };
}

async function restoreTabs() {
  const { ids, active } = readStoredTabs();
  for (const id of ids) {
    if (!tileEl) return; // unmounted while restoring
    createTab({ sessionId: id, activate: false });
  }
  if (!tabs.length) {
    createTab({});
    return;
  }
  const target = tabs.find((t) => t.sessionId === active) || tabs[0];
  setActiveTab(target.id);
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
    if (!tabs.includes(tab)) return; // closed while starting
    toast(err?.message || t('plugin.terminal.toast.startFailed', null, 'Terminal: could not start a shell'), { type: 'error' });
    if (tabs.length > 1) {
      closeTab(tab.id);
      return;
    }
    updateTabStatus(tab, t('plugin.terminal.status.startFailed', null, 'could not start a shell'));
    return;
  }
  if (!tabs.includes(tab)) return;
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
  const expect = tabs.map((t) => t.sessionId).filter(Boolean).join(',');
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
      const tab = activeTab();
      if (tab) updateTabStatus(tab, t('plugin.terminal.status.expired', null, 'session expired — sign in again'));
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
  const tab = activeTab();
  if (tab) updateTabStatus(tab, t('plugin.terminal.status.reconnecting', null, 'reconnecting…'));
  window.clearTimeout(reconnectTimer);
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    // The reconnected stream replays every session from the start; each tab
    // resets itself in its `ready` handler, before the replay lands.
    for (const t of tabs) t.resyncing = true;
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
    const tab = tabs.find((t) => t.sessionId === session);
    if (tab) closeTab(tab.id);
    return;
  }
  const tab = tabs.find((t) => t.sessionId === session);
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
    // The shell is gone: a tab lives only as long as its shell. Closing the
    // last tab opens a fresh one (see `closeTab`).
    closeTab(tab.id);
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
}

/** Buffer a chunk of a tab's output and schedule the coalesced write. */
function queueOutput(tab, bytes) {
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
  await restoreTabs();
  if (tileEl) connect();
}

export function unmountTerminalTile() {
  stopStream();
  for (const tab of tabs) destroyTab(tab);
  tabs = [];
  activeTabId = null;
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
    activeTab()?.term?.paste(text);
  });
}

export function terminalContextMenu() {
  const tab = activeTab();
  return [
    {
      type: 'item',
      label: t('plugin.terminal.ctx.copy', null, 'Copy'),
      icon: 'ui/copy',
      disabled: !tab?.term?.getSelection?.(),
      onClick: () => copySelection(tab),
    },
    { type: 'item', label: t('plugin.terminal.ctx.paste', null, 'Paste'), icon: 'ui/clipboard', disabled: !tab, onClick: () => void pasteFromClipboard(tab) },
    { type: 'separator' },
    { type: 'item', label: t('plugin.terminal.tab.new', null, 'New tab'), icon: 'ui/plus', onClick: () => void createTab({}) },
    { type: 'item', label: t('plugin.terminal.ctx.clearScrollback', null, 'Clear scrollback'), icon: 'ui/trash', disabled: !tab, onClick: () => tab?.term?.clear() },
    { type: 'separator' },
    { type: 'item', label: t('plugin.terminal.ctx.closeTab', null, 'Close tab'), icon: 'ui/close', danger: true, disabled: !tab, onClick: () => { if (tab) closeTab(tab.id); } },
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
