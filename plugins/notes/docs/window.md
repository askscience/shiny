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

## Widget

`web/widgets.json` offers two desktop widgets, drawn by `web/widget.js`
with `web/widget.css` (prefix `notes-w-`; the window's `plugin.css` is not
loaded on the desktop, so the widget styles the rendered markdown itself).

**`note` ("Note")**, sizes 2x2 (default), 4x2, 4x4:

| Size | Shows |
|---|---|
| 2x2 | The note's title in the head (a pin icon when pinned, the note's colour as a bar), the note rendered below, fading out at the bottom. |
| 4x2 | The same, wider. |
| 4x4 | The note on top, then "Recent notes": the latest other notes (title, date, first line), as many as fit. |

Which note: the one chosen in the widget's settings (`config.note`; the
cog in edit mode or its context menu lists "Most recent note" and the
latest notes), by default the note changed last (`updated_at`, so a pinned
note that has not changed lately is not it). A chosen note that went to
the trash falls back to the most recent. A first heading that repeats the
title is left out of the rendering.

Interactions: a checklist box ticks the item in place
(`toggleTaskLine`, saved at once); a link opens through the link router; a
tag opens the note in the window; a tap anywhere else on the text turns
the note into a plain text field (the markdown source), saved by itself
800 ms after the last keystroke with `PUT /api/notes/:id` and flushed when
the field loses focus (Escape leaves it), then rendered again. A reload
never replaces the text being typed; a failed save outlines the field in
red and is retried. The head's button opens the note in the window.

**`recent` ("Recent notes")**, sizes 2x2 (default), 4x2, 4x4: the latest
notes as the window lists them (pinned first, then by last change), one
line of title and one of text each, with the note's colour as a bar; 4x2
in two columns (one on a narrow phone card), 4x4 with the date at the end
of each title. Rows that do not fit are left out. A tap opens the note; the
head's plus opens the window on a new note.

Empty: "No notes yet" with a button that opens Notes; "Notes not
available" when the server does not answer.

Data: `GET /api/notes?view=notes&limit=24` and `GET /api/notes/:id`,
reloaded every minute while the desktop is visible, on `notes:changed` and
on a `notes_*` assistant action. Hand-offs to the window (`plugin:focus`
or, before it mounts, `openPluginWith`): `{ note }` shows a note,
`{ new: true }` starts one. Both sides send `notes:changed`
(`{ note_id, source: 'widget' | 'window' }`) after a save; the window
reloads the open note from a widget save unless it is being edited there.

## Verification

`node plugins/notes/web/markdown.test.mjs` and
`node plugins/notes/web/widget.test.mjs` (the widgets against a DOM shim). The window was also driven in
Playwright against an in-memory API at desktop, a 420 px window, phone
portrait and landscape (rows, opening, Read mode and ticking a box, list
continuation while creating a note, search highlight, the trash), with no
page errors, no overflow and no text buttons on the phone.
