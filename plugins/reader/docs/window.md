# Reader window

## Library

- Grid of covers (placeholder with initials and a stable hue when a book has
  none), progress bar per book, search, filter (all, reading,
  finished) as a segmented control, sort select, import button, drop files
  to import, pull to refresh.
- Context menu on a book: open, mark finished or not, show in Files,
  remove from the library, delete the file (with confirmation).
- The last open book reopens when the window is opened again.

## Discover

- Opened from the window bar (globe), the phone's action bar or the
  window's menu; a pane over the library (Back returns to it).
- Bar: the source switcher (Project Gutenberg, Standard Ebooks, each
  catalogue), add a catalogue (+), and for a catalogue its menu (edit name
  and credentials, remove).
- Search field (title or author) and the books' language: the desktop
  language first, "All languages" too.
- Gutenberg lists as chips: "Classics in <language>" (the popular books in
  that language), novels, poetry, children, adventure, mystery, science
  fiction, theatre, philosophy, history. Standard Ebooks shows its new
  releases. A catalogue shows its sections as rows, with "catalogue start"
  and "up one level" once inside.
- A line says when the source has no books in the chosen language (English
  shown) or only a few (English follow).
- Cards like the library's: cover (proxied), title, author, language and
  source; a check on books already in the library. More pages load while
  scrolling.
- A book opens a dialog: authors, language, source, year, downloads,
  subjects, summary, the one-line public-domain note for Gutenberg and
  Standard Ebooks, the book's page, and Download and read (progress bar,
  then the book opens) or Open when it is already in the library.
- Add a catalogue: address, name, user name, password (sent only to that
  catalogue).

## Reading view

- Bar: back, contents, search, bookmark, highlights, read aloud, appearance,
  assistant.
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

## Read aloud

- The speaker button reads from the first sentence shown, with the voice
  chosen in Settings. No voice ready: a short hint with a button that opens
  Settings, Voice.
- A player bar over the footer: previous sentence (restarts the sentence
  after two seconds), play/pause, next sentence, the speed readout and menu
  (0.8× to 2×, plus the Settings speed), the sleep timer (15, 30, 60 minutes
  or end of chapter; it lets the sentence finish), close.
- The sentence being read is highlighted and kept on screen (pages turn,
  scroll mode scrolls). A tap on the text jumps the voice there. The end of
  a chapter goes on into the next; the end of the book closes the player.
- Lock screen and media keys (Media Session): book title, author, chapter,
  cover; play, pause, previous and next sentence.
- Leaving the book (library, Discover, another book, closing the window)
  stops reading.

## Input

- Keys: Left/Right, PageUp/PageDown, Space (Shift+Space back), Up/Down in
  paged mode, Home/End, Ctrl+F search, Ctrl+D bookmark, Escape closes popovers.
- Touch: swipe to turn pages; tap zones (left 30% back, right 30% forward,
  middle toggles the bars).
- Wheel turns pages in paged mode.
- The position is saved 800 ms after the page settles.

## Phone

`paneStack` (library, Discover, the book), icon-only buttons, no title bar,
the side panel as a full pane and popovers as sheets. The read-aloud button
stays in the bar (`data-keep`) while other actions fold into More; the
player is a row of icons at the bottom, the speed readout hidden. The window
bar's library actions (import, Discover, look for new books) are hidden while
a book is open (`data-pane="reader"` on the tile), and on a phone the empty
header row with them; the title keeps at least 96px on a phone or a narrow
window, so other actions fold into More first.
