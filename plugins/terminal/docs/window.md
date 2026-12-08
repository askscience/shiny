# Terminal — window surface

[`web/plugin.js`](../web/plugin.js), class prefix `terminal-*`.

```js
export default {
  name: 'terminal',
  mount: mountTerminalTile,
  unmount: unmountTerminalTile,
  getElement: getTerminalTileElement,
  wireEvents: wireTerminalEvents,
  contextMenu: terminalContextMenu,
};
```

## Behaviour

- Creates one xterm.js terminal per tab (with the fit/webgl/canvas addons), each
  bound to its own PTY session from `POST /api/terminal/sessions`.
- The window holds a single `GET /api/terminal/events` (SSE) connection for
  every tab; frames carry their session id. Input and resize are POSTs; only
  the active tab's host is visible.
- The tabs live in the window's top bar: the strip itself is the merged window
  bar (`data-window-bar`, the browser's arrangement), so the tabs and the
  new-tab `+` sit next to the window controls. A tab is labelled with the
  shell's OSC title, falling back to `Terminal 1`, `Terminal 2`…; its tooltip
  names the shell and start directory.
- Look: the strip and tabs are the shared `tabStrip` / `tab` from `web/ui`
  (the Browser's too): flat mono uppercase labels, the active one a grey
  pill, its close the catalog `ui/close` icon (shown on hover / for the active
  tab / always on touch). The terminal styles only reshape the active tab
  (`.terminal-tabstrip[data-terminal-style] .ui-tab.is-active`). The status line under the terminal is a mono uppercase
  meta line — `SHELL · ~/CWD · STATE` (e.g. `ZSH · ~/SHINY · CONNECTED`),
  built from the session's `ready` frame and decoded (`decodeText`) when it
  changes.
- Theme: xterm reads its face from `--font-mono` and its colours from the
  theme tokens `--terminal-bg`, `--terminal-fg`, `--terminal-cursor`,
  `--terminal-selection` and the optional `--terminal-ansi-<name>` (e.g.
  `--terminal-ansi-bright-blue`). xterm draws on a transparent background
  (the theme colour at alpha 0, so inverse video keeps its colour) over the
  host, which paints `--terminal-bg`. Dusk defines a light paper palette with an
  ANSI set tuned for it (every colour ≥ 4.5:1 on the paper); Ink keeps the
  near-black sheet with xterm's ANSI defaults; other themes fall back to a dark
  surface. The palette is rebuilt (not merged) on `theme:change` — after the
  token stylesheet has loaded — and on `appearance:change`.
- Closing a tab (its X) terminates its shells; a shell that exits closes its
  pane (and its tab with its last pane); closing the last tab opens a fresh
  shell.

## Panes, search, font size and palette

- **Panes.** A tab's layout is a binary tree (`web/panes.js`): a leaf is one
  pane, a split is `{ dir: 'row' | 'col', a, b }`. *Split right* (Ctrl+Shift+E)
  puts a new shell beside the focused pane, *Split down* (Ctrl+Shift+O) under
  it; Ctrl+Shift+W closes the focused pane (its sibling takes the room) and
  Ctrl+Shift+Arrow moves the focus. A click focuses a pane; the focused one
  gets the keyboard, the status line, the search bar and an accent rule, the
  others dim slightly. Each tab is a `.terminal-group`; panes keep core's
  `.terminal-host` (always `is-active`) inside `.terminal-split` boxes, laid
  out by the plugin's own `web/plugin.css`. All shells of the window count
  against the 8 sessions per user.
- **Search** (Ctrl+Shift+F, the menu): a bar over the status line with the
  shared search field, the match counter (`2 of 5`), previous/next
  (Shift+Enter / Enter) and close (Escape). It uses the vendored search addon
  with decorations (the terminals run with `allowProposedApi`), so every match
  is highlighted and the active one takes the accent.
- **Font size**: Ctrl + `=` / `-` / `0` (bigger, smaller, 13 px), or the menu.
- **Palette**: *Desktop theme* (the `--terminal-*` tokens, as before) or a
  fixed one (Classic dark/light, Solarized dark/light, Dracula, Gruvbox, Nord).
  A fixed palette sets the same tokens on the tile, so xterm, fx.js and the
  host's paper all read one source.
- Font size and palette load from `GET /api/terminal/settings` at boot and are
  saved with `POST /api/terminal/settings`.
- The `⋯` button at the end of the tab strip opens the same menu as a
  right-click in the window: Copy, Paste, Search, New tab, Split right, Split
  down, Next pane, Font size, Colours, Clear scrollback, Close pane, Close tab.
- Plain Ctrl+letters stay the shell's (Ctrl+F is readline's forward-char,
  Ctrl+C is copy or SIGINT as before).
- The assistant's `terminal_find`, `terminal_pane` and `terminal_appearance`
  arrive through `agent:actions` (`onAgentActions`).
- The shells persist across closing/reopening the window and across page
  reloads: the tabs, their split layouts (session ids) and the focused shell
  live in `sessionStorage` (`terminal.tabs`, `version: 2`; the older
  `{ ids, active }` shape is still read), and on remount every session is
  reattached and its recent output replayed. A session the server no longer
  has closes its pane.
- `terminalContextMenu()` contributes **Copy** / **Paste**, **New tab** /
  **Clear scrollback** / **Close tab**.

## Styles

*Settings → Appearance → Terminal* picks one of four styles (preference
`terminal.style`, `getTerminalStyle`/`setTerminalStyle` in
`web/js/preferences.js`, announced as `terminal:style`). A style is shape and
motion only — every colour is a theme token or the accent, so each style
follows Dusk, Ink or any other theme. The Terminal plugin must be installed
for the setting to show.

| id | Settings label | Cursor | Surface |
|---|---|---|---|
| `smear` (default) | Minimal | block whose corners chase the target at different speeds (the Ghostty/Neovide smear); the glyph under it is redrawn in `--terminal-bg` | generous margins, tabs underlined, no status bar — a pill shows on hover and while resizing |
| `glass` | Glass | accent beam with a glow that sheds sparks and drags a tail | surface at 58% so the window's glass shows; status chips (state, shell, cwd, last command, size) |
| `paper` | Paper | ink beam that leaves a fading accent highlighter stroke | a left gutter with a mark per command (hollow = prompt, accent = running, green/red = exit), duration on the right, a band behind the running command; the meta status line |
| `blocks` | Blocks | accent block on an underdamped spring that squashes/stretches with speed, ribbon tail | every command a card (red-tinted on failure, accent rule while running, accent ring on the live prompt), duration and exit on the card |

How it is drawn (`web/fx.js`, one controller per tab):

- xterm's own cursor is a transparent, non-blinking 1px bar; fx.js reads the
  position from the buffer and draws on a canvas **over** the xterm element.
  It follows `?25l/h` (hidden cursor) and an app asking for a bar (DECSCUSR
  5/6). The loop runs only while something moves; at rest the canvas blinks in
  CSS. Reduced motion or the power saver: the cursor snaps, no trail.
- Command marks and cards are drawn on a canvas **under** the xterm element,
  from the shell integration's OSC 133 marks (see
  [architecture § Shell integration](architecture.md#shell-integration)).
  Nothing is drawn in the alternate screen (vim, htop). A prompt that ran
  nothing (empty Enter, Ctrl+C) leaves no mark. Without the integration (a
  shell other than bash/zsh) the styles still work, just without marks.
- The text inset is padding on `.xterm` (the fit addon subtracts it), set per
  style in `web/css/tiles.css` under `[data-terminal-style]`; the line height
  is per style too (`LINE_HEIGHT` in `plugin.js`).

## Clipboard

The terminal is one of the surfaces the central clipboard service
(`web/js/clipboard.js`, see `docs/core/clipboard.md`) integrates. Through
xterm's `attachCustomKeyEventHandler`:

- **Ctrl/Cmd+C** copies the selection when one exists and stays a SIGINT when
  none does (the standard terminal trade-off). **Ctrl/Cmd+V** pastes;
  Ctrl+Shift+C / Ctrl+Shift+V work too.
- Copying records the text in the top-bar Clipboard history (`copyText`);
  pasting reads through `readClipboardText()` and goes into the PTY via
  `term.paste()`, so bracketed-paste mode is respected.
- A pick in the Clipboard menu pastes directly when this window is focused
  (core dispatches `clipboard:paste` with the focused window's name).

## Links

OSC 8 hyperlinks in the shell's output (Claude Code's login URL, `ls
--hyperlink`, `grep --hyperlink`) are clickable. The terminal installs an
xterm `linkHandler` that hands the URL to core's link router
(`web/js/linkRouter.js`), so it opens in the user's link-handler plugin — the
Browser by default — exactly like a link clicked in any other window. Outside
the kiosk it opens in a new browser tab. Non-`http(s)` targets are ignored.

Without the handler xterm's own fallback runs `confirm()` and then
`window.open()`; the kiosk refuses popups, so the link never reached the
Browser.

## Widget

`web/widgets.json` offers one desktop widget, `command` ("Command"), drawn
by `web/widget.js` with `web/widget.css` (prefix `terminal-w-`). Sizes:

| Size | Shows |
|---|---|
| 2x2 | The commands, one row each: the name and, under it, the command. |
| 4x2 (default) | Two columns of command buttons; under them `$ command` and the last line the last run printed. |
| 4x4 | The buttons on top, the last run's output below (its command, time and up to 40 lines, the newest at the bottom). |

The commands are the widget's own, saved in its `config.commands`
(`[{ label, command, enter }]`, at most 12). The widget's settings (edit
mode's cog or its context menu) add one (the command, then the name on the
button), and per command rename, edit the command, *Run it (press Enter)*,
move up and remove. Empty: "No commands yet" with *Add command*.

A tap opens the window with `{ run: command, enter }` (`openPluginWith`).
The window (`plugin.js`, "the Command widget's runs") takes the hand-off at
boot or from `plugin:focus`, opens a new tab and, once its shell is ready,
types the command and Enter (only the command when `enter` is false: the
user reviews it and presses Enter). With eight shells open already it types
into the focused one. Enter is pressed only for a hand-off that carries a
one-time `token` the widget minted in this page
(`Symbol.for('shiny.terminal.runTokens')`): a `{ run }` from anywhere else,
such as the assistant or a link, only types the command for the user to
review.

While a run's shell prints, the window keeps the bytes until it is quiet
for 1.2 s (at most 15 s or 256 KB, then the run is shown as still running),
turns them into plain text (`panes.js` `runOutputText`: escapes and control
characters removed, the echoed prompt and command and the returning prompt
dropped, the last 40 lines) and publishes `{ command, output, running, at }`
as `terminal:run` and in localStorage (`terminal.widget.lastRun`, this
browser). The widget redraws on that event and reads the stored run when it
mounts; it never polls.

## Development

Vendored xterm lives in `web/vendor/`. The app serves the installed copy at
`data/plugins/terminal/web/`; copy or reinstall after editing.

Tests: `node plugins/terminal/web/panes.test.mjs` (layout tree, shortcuts,
palettes, the widget runs' plain-text output) and
`node plugins/terminal/web/widget.test.mjs` (the Command widget).
