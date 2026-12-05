# Reader window

## Library

- Grid of covers (placeholder with initials and a stable hue when a book has
  none), progress bar per book, search, filter (all, reading,
  finished) as a segmented control, sort select, import button, drop files
  to import, pull to refresh.
- Context menu on a book: open, mark finished or not, show in Files,
  remove from the library, delete the file (with confirmation).
- The last open book reopens when the window is opened again.

## Reading view

- Bar: back, contents, search, bookmark, highlights, appearance, assistant.
- **Paged** mode uses CSS columns (two columns on wide windows) moved with
  `translateX`; **scroll** mode is a plain vertical flow.
- Footer: chapter title, page of pages, seekable book progress track and
  percent.
- Side panel (tabs): contents (TOC), bookmarks, highlights, search results.
- Selecting text shows a bar: highlight colours, note, copy, ask the
  assistant. Clicking a highlight opens its menu (colour, note, delete).
- Footnote references (`noteref`) open in a popover instead of jumping.
- Appearance popover: theme, font, size, line height, margins, layout,
  justify, publisher styles.
- Assistant menu (via the chat): summarise this chapter, what happened so
  far, explain this page; the selection bar adds explain and translate.
- Comics show one picture per page.

## Input

- Keys: Left/Right, PageUp/PageDown, Space (Shift+Space back), Up/Down in
  paged mode, Home/End, Ctrl+F search, Ctrl+D bookmark, Escape closes popovers.
- Touch: swipe to turn pages; tap zones (left 30% back, right 30% forward,
  middle toggles the bars).
- Wheel turns pages in paged mode.
- The position is saved 800 ms after the page settles.

## Phone

`paneStack` (library, then the book), icon-only buttons, no title bar, the
side panel as a full pane and popovers as sheets.
