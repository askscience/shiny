# Reader window

## Library

- The window bar, in the order of the window layout rule
  (`docs/core/ui-components.md`): the sections All, Reading, Finished and
  Papers (a segmented control with an icon per option; icons only below
  700px), the search ("Search books"), then the actions: Import (the one
  labelled primary), Discover (globe) and Look for new books (refresh) as
  icon buttons with tooltips, and the sort (Recently read, Title, Author,
  Recently added) as a compact select that folds into More first.
- Below 520px (a narrow window, a phone) the search is its magnifier; it
  opens over the sections while it is selected or holds a query.
- The body is the grid of covers, with no page title or count: placeholder
  with initials and a stable hue when a book has none, progress bar per
  book. Drop files to import, pull to refresh.
- Import accepts PDFs too.
- Context menu on a book: open, mark finished or not, open original PDF (PDFs), show in Files,
  remove from the library, delete the file (with confirmation).
- The last open book reopens when the window is opened again.

## Discover

- Opened from the window bar (globe) or the window's menu; a pane over the
  library. The library's window-bar actions are hidden while it is shown (as
  in the book view).
- One minimal layout for every source, on phone and desktop: the bar holds
  Back, the source chip (a small menu: Project Gutenberg, Standard Ebooks,
  arXiv, each catalogue, plus edit and remove for the current catalogue),
  the search (title or author; keywords for arXiv) and + (add a catalogue);
  below 520px the search is its magnifier and opens over the source chip.
  Below the bar one chip row that scrolls sideways and never wraps; then the
  results. No selects on screen.
- The chip row starts with a filter chip (lit when filters differ from the
  defaults) that opens a sheet: the books' language for Gutenberg; for
  arXiv "search in" (all fields, title, author, abstract), the order (most
  relevant, newest first) and the full category list, each with a star to
  follow it. Then: Gutenberg's lists ("Classics in <language>", novels,
  poetry, children, adventure, mystery, science fiction, theatre,
  philosophy, history), Standard Ebooks' new releases, arXiv's current
  category and followed categories, or a catalogue's start / up / where you
  are. A catalogue shows its sections as rows.
- A line says when the source has no books in the chosen language (English
  shown) or only a few (English follow).
- Book cards like the library's: cover (proxied), title, author, language
  and source; a check on books already in the library. arXiv papers are
  rows: title (three lines at most), short authors ("A, B et al."), date and
  category. More pages load while scrolling.
- A book opens a dialog: authors, language, source, year, downloads,
  subjects, summary, the one-line public-domain note for Gutenberg and
  Standard Ebooks, the book's page, and Download and read (progress bar,
  then the book opens) or Open when it is already in the library.
- A paper opens a dialog: authors, date, version and update, categories,
  the abstract with light TeX ($x^2$, Greek letters, `\mathbb`, fractions
  as text), comment, journal and DOI, the one-line licence note (personal
  reading only), and Read (saves when needed, then opens), Save to library,
  Copy BibTeX, Open the PDF (the PDF app when installed, else the file is
  shown in Files) and Open on arxiv.org. Saving shows its stage: fetching
  the paper, saving the figures, downloading the PDF, reflowing it.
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
- Formulas, tables and figures wider than the column scroll sideways in
  their own box (never clipped, never wider than a column in paged mode); a
  swipe on such a box scrolls it instead of turning the page.
- Formulas (MathML from arXiv papers) are rendered by the browser; read
  aloud says a short formula once (its TeX turned into words and symbols),
  announces a long displayed one as "formula" and skips long inline ones.
- **PDFs**: opening one that is not reflowed asks: Reflow (progress, then it
  opens) or, when the PDF app is installed, Open in the PDF app, otherwise
  Show in Files. A reflowed PDF shows one short line under the bar ("the
  layout may be imperfect", or "only the first N of M pages" when the
  conversion stopped at the page limit; dismissable) and an "Open original PDF" action
  in the bar (the PDF app when installed, else Show in Files). When the
  assistant opens a PDF and the PDF app is not installed, the Reader opens
  it and offers to reflow it.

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
- The position is saved 800 ms after the page settles, and each save sends
  `reader:position` (`{ book_id, progress }`) for the desktop widget.

## Phone

`paneStack` (library, Discover, the book), icon-only buttons, no title bar,
the side panel as a full pane and popovers as sheets. The read-aloud button
stays in the bar (`data-keep`) while other actions fold into More; the
player is a row of icons at the bottom, the speed readout hidden. The library's
window bar (sections, search, Import; Discover, Look for new books and the
sort fold into More) is hidden while a book or Discover is open
(`data-pane` on the tile), and on a phone the empty header row with it; the title keeps at least 96px on a phone or a narrow
window, so other actions fold into More first.

## Widget

`web/widgets.json` offers one desktop widget, `reading` ("Reading"), drawn
by `web/widget.js` with `web/widget.css` (prefix `reader-w-`). Sizes:

| Size | Shows |
|---|---|
| 2x2 (default) | The cover with the round continue button beside it, the title (two lines), a meter with the percentage read. |
| 4x2 | The cover at full height, then "Reading", the title, the authors, and at the foot the meter with the percentage and the continue button. |

The book is the first of `GET /api/reader/library?filter=reading` (started,
not finished, most recently opened first) whose file is still there. A
book without a cover gets the library's coloured one with its initials.
Continue, the cover or the title open the book in the window where it was
left (`{ book }` hand-off, `plugin:focus` or `openPluginWith` before the
window mounts; the window opens it at its saved position). Empty: "No book
in progress" with a button that opens the library; "Reader not available"
when the server does not answer. No settings.

The library is read every five minutes while the desktop is visible and on
a `reader_*` assistant action. While the window reads, `reader:position`
moves the meter of the same book without a request, and a different book
makes the widget reload (it is now the latest).
