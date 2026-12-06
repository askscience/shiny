# Notes: window

[`web/plugin.js`](../web/plugin.js) (window), [`web/markdown.js`](../web/markdown.js)
(renderer and editing helpers, no DOM), [`web/plugin.css`](../web/plugin.css)
(layout, loaded by the window; scoped under `.notes-tile`, restyles no `.ui-*`
class).

```js
export default { name: 'notes', mount, unmount, getElement, wireEvents, contextMenu };
```

## Layout

- **Window bar** (`.notes-bar[data-window-bar]`), in the shared order: the
  sections, the Notes | Archive | Trash `segmented` (icons alone in a window
  520 px wide or less, or on a phone); the `searchBar` (debounced, server
  FTS); then New note (ink pill, the one labelled action, kept when the bar
  folds), Import (icon) and, in the trash, Empty the trash (icon). In a
  window 520 px wide or less the search takes a line of its own. Labels
  become tooltips in a compact bar or on a phone.
- **Body** (`.notes-body`): a `paneStack` with the list as the floor and the
  open note as the second pane. Wide: two columns. Narrow (700 px or less) or
  on a phone: the note slides in over the list with the shared Back (Escape,
  Android Back, edge swipe); picking a section or searching slides it back
  out to the list. A phone has no bottom action bar: New note and Import
  stay in the window bar.
- **List pane**: no title or count; a strip of `chip`s, one per tag, that
  filters (the active one pressed); then the rows: colour dot, title, pin
  mark, excerpt (or the search passage with `<mark>` hits), mono date,
  checklist progress, tags, a picture mark. Pull to refresh on touch. A row's
  right-click menu: pin, archive, export entries, delete (restore and delete
  for good in the trash).
- **Note pane**: its bar (`toolbar` with `compact: true`, `[data-pane-bar]`):
  Write | Read, the save status, Pin, Colour (a `swatches` popover), Archive,
  Export (menu: Save as Markdown to Documents, Open in Word, Copy as
  Markdown), Delete; for a trashed note Restore and Delete for good. While
  writing, a formatting row (heading, bold, italic, strikethrough, checklist,
  bullets, numbers, quote, code, link, picture). Then the page: the title
  field (placeholder: the derived title), a mono meta line (edited date,
  tags), and the markdown source. Writing in a pane at least 860 px wide puts
  the rendered note beside the source (live preview); Read shows the rendered
  note alone (double-click it to write). A coloured note has a stripe on the
  page's edge.

## Editing

- Autosave 700 ms after the last change, and on switching note, view,
  hiding the page or closing the window; one save at a time. A new note
  is created on the server only once it has content; a note left with no
  title and no text is deleted when you leave it.
- Enter continues a list (next number, a fresh `- [ ]`), Enter on an empty
  item ends it; Tab / Shift+Tab indent list lines; Ctrl+B / I / K bold,
  italic, link; Ctrl+Shift+X strikethrough; Ctrl+Enter checklist item;
  Ctrl+S saves now; Ctrl+N new note and Ctrl+F search while the window has
  focus. Formatting goes through `execCommand('insertText')` so the
  textarea's undo history keeps working.
- Pasting or dropping pictures stores them with the note and inserts
  `![name](/api/notes/files/<id>)` at the caret.
- Checkboxes in the rendered note tick the source line they came from
  (`data-line`); `#tag` pills filter the list; links open through the link
  router.

## Renderer

`renderMarkdown()` escapes the whole source, then emits only headings,
paragraphs (line breaks kept), nested bullet/numbered/task lists, quotes,
fenced code, rules, GFM tables, bold, italic, strikethrough, `==mark==`,
inline code, links (http, https, mailto, tel), autolinks, pictures (own
files, `data:image/*`, http(s)) and hashtag pills.

## Verification

`node plugins/notes/web/markdown.test.mjs`. The window was also driven in
Playwright against an in-memory API at desktop, a 420 px window, phone
portrait and landscape (rows, opening, Read mode and ticking a box, list
continuation while creating a note, search highlight, the trash), with no
page errors, no overflow and no text buttons on the phone.
