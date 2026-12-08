/**
 * panes.js — the Terminal window's pure helpers: the split layout tree, the
 * window shortcuts, font sizes and the colour palettes.
 *
 * A tab's layout is a binary tree. A leaf is `{ pane }` (one shell); a split
 * is `{ dir, a, b }` where `dir` is `'row'` (side by side, "split right") or
 * `'col'` (top and bottom, "split down"). Closing a pane replaces its split
 * with the sibling, so the tree never holds an empty branch.
 *
 * Nothing here touches the DOM or the network; plugin.js owns both.
 */

/* ── Layout tree ──────────────────────────────────────────────── */

/** Every pane in the tree, in reading order (left to right, top to bottom). */
export function leaves(node, out = []) {
  if (!node) return out;
  if (node.pane) out.push(node.pane);
  else {
    leaves(node.a, out);
    leaves(node.b, out);
  }
  return out;
}

/** Replace the leaf holding `target` with a split of it and `added`. */
export function splitLeaf(node, target, added, dir) {
  if (!node) return node;
  if (node.pane) {
    return node.pane === target ? { dir, a: { pane: target }, b: { pane: added } } : node;
  }
  return { dir: node.dir, a: splitLeaf(node.a, target, added, dir), b: splitLeaf(node.b, target, added, dir) };
}

/** The tree without the leaf holding `target` (null when it was the last one). */
export function removeLeaf(node, target) {
  if (!node) return null;
  if (node.pane) return node.pane === target ? null : node;
  const a = removeLeaf(node.a, target);
  const b = removeLeaf(node.b, target);
  if (!a) return b;
  if (!b) return a;
  return { dir: node.dir, a, b };
}

/** The pane after (`step > 0`) or before (`step < 0`) `current`, wrapping. */
export function neighbourLeaf(node, current, step) {
  const list = leaves(node);
  if (!list.length) return null;
  const at = list.indexOf(current);
  if (at < 0) return list[0];
  return list[(at + (step < 0 ? -1 : 1) + list.length) % list.length];
}

/** A layout for `sessionStorage`: panes become their session ids. */
export function layoutToStored(node) {
  if (!node) return null;
  if (node.pane) return node.pane.sessionId || null;
  const a = layoutToStored(node.a);
  const b = layoutToStored(node.b);
  if (!a) return b;
  if (!b) return a;
  return { dir: node.dir === 'col' ? 'col' : 'row', a, b };
}

/**
 * A stored layout back to a tree, with `makePane(sessionId)` building each
 * leaf's pane. Malformed parts are dropped; the result may be null.
 */
export function storedToLayout(stored, makePane, depth = 0) {
  if (depth > 16 || stored == null) return null;
  if (typeof stored === 'string') {
    if (!stored) return null;
    const pane = makePane(stored);
    return pane ? { pane } : null;
  }
  if (typeof stored !== 'object') return null;
  const a = storedToLayout(stored.a, makePane, depth + 1);
  const b = storedToLayout(stored.b, makePane, depth + 1);
  if (!a) return b;
  if (!b) return a;
  return { dir: stored.dir === 'col' ? 'col' : 'row', a, b };
}

/** Every session id a stored layout names. */
export function storedSessions(stored, out = [], depth = 0) {
  if (depth > 16 || stored == null) return out;
  if (typeof stored === 'string') {
    if (stored) out.push(stored);
  } else if (typeof stored === 'object') {
    storedSessions(stored.a, out, depth + 1);
    storedSessions(stored.b, out, depth + 1);
  }
  return out;
}

/* ── Shortcuts ────────────────────────────────────────────────── */

/**
 * The window's shortcut for a key event, or ''. These never reach the shell:
 *
 * - Ctrl + `=`/`+` / `-` / `0`: font size bigger, smaller, default
 * - Ctrl+Shift+F: search the scrollback
 * - Ctrl+Shift+E: split right; Ctrl+Shift+O: split down (Terminator's keys)
 * - Ctrl+Shift+W: close the pane
 * - Ctrl+Shift+Arrow: focus the next / previous pane
 *
 * Plain Ctrl+letter stays the shell's (Ctrl+F is readline's forward-char).
 */
export function terminalShortcut(event) {
  if (!event || !(event.ctrlKey || event.metaKey) || event.altKey) return '';
  const key = String(event.key || '').toLowerCase();
  const code = String(event.code || '');
  if (key === '=' || key === '+' || code === 'Equal' || code === 'NumpadAdd') return 'font-bigger';
  if (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract') return 'font-smaller';
  if (!event.shiftKey && (key === '0' || code === 'Digit0' || code === 'Numpad0')) return 'font-reset';
  if (!event.shiftKey) return '';
  if (key === 'f' || code === 'KeyF') return 'find';
  if (key === 'e' || code === 'KeyE') return 'split-right';
  if (key === 'o' || code === 'KeyO') return 'split-down';
  if (key === 'w' || code === 'KeyW') return 'close-pane';
  if (key === 'arrowright' || key === 'arrowdown') return 'focus-next';
  if (key === 'arrowleft' || key === 'arrowup') return 'focus-previous';
  return '';
}

/* ── Font size ────────────────────────────────────────────────── */

export const DEFAULT_FONT_SIZE = 13;
export const MIN_FONT_SIZE = 8;
export const MAX_FONT_SIZE = 32;

export function clampFontSize(size) {
  const n = Math.round(Number(size));
  if (!Number.isFinite(n)) return DEFAULT_FONT_SIZE;
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, n));
}

/* ── Palettes ─────────────────────────────────────────────────── */

/**
 * `theme` follows the desktop theme's `--terminal-*` tokens. The others set
 * those same tokens on the window, so xterm, fx.js and the host's paper all
 * read one source. Keep the names in step with `src/settings.rs`.
 */
export const DEFAULT_PALETTE = 'theme';

const ANSI = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'bright-black', 'bright-red', 'bright-green', 'bright-yellow', 'bright-blue', 'bright-magenta', 'bright-cyan', 'bright-white'];

function palette(bg, fg, cursor, selection, ansi) {
  return { bg, fg, cursor, selection, ansi };
}

export const PALETTES = {
  'classic-dark': palette('#0c0c0c', '#d0d0d0', '#d0d0d0', 'rgba(255,255,255,.22)', [
    '#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
    '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#ffffff']),
  'classic-light': palette('#ffffff', '#1f1f1f', '#1f1f1f', 'rgba(0,0,0,.16)', [
    '#000000', '#cd3131', '#00a36b', '#949800', '#0451a5', '#bc05bc', '#0598bc', '#555555',
    '#666666', '#cd3131', '#14ce14', '#b5ba00', '#0451a5', '#bc05bc', '#0598bc', '#a5a5a5']),
  'solarized-dark': palette('#002b36', '#839496', '#93a1a1', 'rgba(147,161,161,.25)', [
    '#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5',
    '#586e75', '#cb4b16', '#93a1a1', '#839496', '#657b83', '#6c71c4', '#93a1a1', '#fdf6e3']),
  'solarized-light': palette('#fdf6e3', '#657b83', '#586e75', 'rgba(88,110,117,.18)', [
    '#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5',
    '#586e75', '#cb4b16', '#586e75', '#657b83', '#839496', '#6c71c4', '#93a1a1', '#fdf6e3']),
  dracula: palette('#282a36', '#f8f8f2', '#f8f8f2', 'rgba(68,71,90,.85)', [
    '#21222c', '#ff5555', '#50fa7b', '#f1fa8c', '#bd93f9', '#ff79c6', '#8be9fd', '#f8f8f2',
    '#6272a4', '#ff6e6e', '#69ff94', '#ffffa5', '#d6acff', '#ff92df', '#a4ffff', '#ffffff']),
  gruvbox: palette('#282828', '#ebdbb2', '#ebdbb2', 'rgba(235,219,178,.2)', [
    '#282828', '#cc241d', '#98971a', '#d79921', '#458588', '#b16286', '#689d6a', '#a89984',
    '#928374', '#fb4934', '#b8bb26', '#fabd2f', '#83a598', '#d3869b', '#8ec07c', '#ebdbb2']),
  nord: palette('#2e3440', '#d8dee9', '#d8dee9', 'rgba(136,192,208,.25)', [
    '#3b4252', '#bf616a', '#a3be8c', '#ebcb8b', '#81a1c1', '#b48ead', '#88c0d0', '#e5e9f0',
    '#4c566a', '#bf616a', '#a3be8c', '#ebcb8b', '#81a1c1', '#b48ead', '#8fbcbb', '#eceff4']),
};

export const PALETTE_NAMES = [DEFAULT_PALETTE, ...Object.keys(PALETTES)];

export function normalizePalette(name) {
  return PALETTE_NAMES.includes(name) ? name : DEFAULT_PALETTE;
}

/**
 * The CSS custom properties a palette sets on the window, as
 * `[name, value]` pairs; `theme` sets none (the tokens show through). Every
 * name any palette sets is listed with `''` for the others, so switching
 * palettes clears the previous one's values.
 */
export function paletteVars(name) {
  const p = PALETTES[normalizePalette(name)];
  const names = ['--terminal-bg', '--terminal-fg', '--terminal-cursor', '--terminal-selection',
    ...ANSI.map((a) => `--terminal-ansi-${a}`)];
  if (!p) return names.map((n) => [n, '']);
  const values = [p.bg, p.fg, p.cursor, p.selection, ...p.ansi];
  return names.map((n, i) => [n, values[i] || '']);
}

/* ── The Command widget: what a run printed ───────────────────── */

// CSI sequences, OSC (BEL or ST ended), DCS/PM/APC strings, then any other
// two-byte escape.
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b[@-Z\\-_]|\x1b./g;

/**
 * Plain text of what a shell printed after the Command widget typed
 * `command` (plugin.js captures it, widget.js shows it): escape sequences
 * and control characters removed, a carriage return keeps what was written
 * last on its line, the echoed command line (prompt and command) and the
 * prompt that came back at the end are dropped, and only the last
 * `maxLines` lines (at most `maxChars` characters) are kept.
 */
export function runOutputText(raw, command = '', { maxLines = 40, maxChars = 4000 } = {}) {
  const clean = String(raw || '')
    .replace(ESCAPES, '')
    .replace(/\r+\n/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  let lines = clean.split('\n').map((line) => line.split('\r').filter(Boolean).pop() || '');
  const cmd = String(command || '').trim();
  if (cmd) {
    const at = lines.findIndex((line) => line.includes(cmd));
    if (at >= 0) lines = lines.slice(at + 1);
  }
  // Output that does not end with a newline ends with the next prompt.
  if (!/\n\s*$/.test(clean) && lines.length) lines.pop();
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let text = lines.slice(-Math.max(1, maxLines)).map((line) => line.replace(/\s+$/, '')).join('\n');
  if (text.length > maxChars) text = text.slice(text.length - maxChars);
  return text;
}
