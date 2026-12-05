# Editor: window surface

[`web/plugin.js`](../web/plugin.js), styles in [`web/plugin.css`](../web/plugin.css)
(loaded with `ensureStylesheet()`), everything scoped under `.editor-tile`.
Controls come from `web/ui/index.js`, icons from the catalogue.

## Layout

- **Tab strip** as the window bar: one tab per file, a dot for unsaved changes,
  a close button, and `+` for a new buffer. At most 30 tabs.
- **Toolbar** (icon buttons, `compactToolbar`): open, save, save as, recent,
  find, go to line, word wrap, smaller text, larger text, Markdown preview.
  Wrap and preview show their pressed state.
- **Find bar** (Ctrl+F / Ctrl+H): search field, match case, whole word, regex
  chips, match count, previous, next, replace toggle; the replace row has the
  replacement field, replace this match and replace all.
- **Banner** when the file changed or was deleted on disk while the tab has
  unsaved changes: reload, keep my version.
- **Body**: the editing view, plus the Markdown preview beside it for `.md` files
  (`paneStack` with `edit` and `preview` panes, two columns on wide windows).
- **Status line**: line and column (and selection size), a language button that
  opens a menu to change the highlighting, line endings, encoding, font size.
- **Context menu**: undo, redo, cut, copy, paste, select all, toggle comment,
  indent, outdent, find, go to line, word wrap, preview, save, save as, close tab.

## Phone

There is no bottom action bar. The window toolbar stays at the top with
icon-only buttons for open, save, find, go to line, wrap, preview and a
phone-only "more" menu (new, save as, save all, recent, replace, font size,
show in Files); save as, recent and the zoom pair are hidden from the bar
itself (`.editor-desktop-only`), the More button only shows on a phone
(`.editor-phone-only`). The preview is a pane of the
`paneStack` that slides in. There is no page overflow.

## Editing surface (`web/view.js`)

`createEditorView()` builds `.editor-view > .editor-main` (the only scroller)
`> .editor-content > [.editor-gutter (sticky), .editor-area > [.editor-layer, textarea.editor-input]]`.
The textarea is transparent text over the highlighted layer, sized to its
content so it never scrolls on its own.

- Highlighting: `tokenizeLine()` in `web/core.js` carries state between lines
  (block comments, multi-line strings, embedded script and style in HTML,
  fenced code in Markdown). Lines longer than 4000 characters stay plain.
- Decorations: search matches, the current match, the current line and the
  matching (or unmatched) bracket.
- Keys: Tab / Shift+Tab indent and outdent, Enter auto-indents (and splits
  `{}` pairs), Ctrl+/ toggles comments, Ctrl+] and Ctrl+[ indent, Home is smart.

### Large files

In no-wrap mode only the visible rows (plus a margin) are in the DOM. Above
4000 lines or 250k characters the view enters big mode: the line array is the
source of truth and the textarea holds only 1200 lines around the caret, moved
as you scroll. Selections that reach outside that window are edited in the
model; copy, cut and select all use the full text; undo and redo use the view's
own history (300 steps). Word wrap is off in big mode.

## Shortcuts

Ctrl+S save, Ctrl+Shift+S save as, Ctrl+O open, Ctrl+F find, Ctrl+H replace,
Ctrl+G go to line, F3 / Shift+F3 next and previous match, Ctrl+= / Ctrl+- /
Ctrl+0 font size, Alt+Z word wrap, Ctrl+Shift+M Markdown preview, Esc closes
the find bar.

## State

- Preferences in `localStorage` key `editor.prefs`: wrap, font size, preview.
- Session (tabs, cursors, drafts of unsaved tabs) synced to
  `PUT /api/editor/session` 900 ms after changes; restored on mount.
- External changes: every 3 s the window calls `/api/editor/stat` for the open
  files. A clean tab reloads silently (with a toast); a dirty one shows the banner.
- Saving with a stale `base_mtime` asks before overwriting; `beforeunload` warns
  while drafts are not synced yet.
- Opens from Files arrive through `onOpenFromFiles('editor', ...)`; opens
  from the assistant through `agent:actions` and `/api/editor/pending`.
