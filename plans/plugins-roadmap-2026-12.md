# Plugin roadmap (December 2026)

Agreed with the user on 2026-12-05: improve every non-game plugin where it
falls short and add the missing everyday apps as new plugins. Flatpak is out.
Word is for writing, PDF is for opening and annotating.

Rules for all of it:

- Work on `main`. Existing plugins keep their `version` (raising it publishes);
  new plugins carry `publish = false` until they are ready.
- Controls come from `web/ui` (docs/core/ui-components.md). Add a missing
  component there instead of styling one plugin.
- Every visible string goes through the plugin's i18n catalogues (all locales).
  No long dashes in user-facing text.
- Every feature the window has, the assistant gets too: tools plus the skill.
- Docs under `plugins/<name>/docs/` and the CHANGELOG are updated with the code.
- Nothing runs local generation models (image, music, TTS) to test.

## Wave 1: existing plugins

| # | Plugin | Work |
|---|---|---|
| A | calendar | recurring and multi-day events, week and agenda views, per-event reminders fired by the plugin process (not the window), ICS import/export, CalDAV sync, colours, drag to move |
| B | mail | threads (In-Reply-To/References), reply all, drafts, move/archive, flag, rich-text compose, signatures, one long-lived IMAP connection with IDLE, FTS5 search, AI tools to mark, move and delete |
| C | image | crop, resize, undo/redo history, text and freehand drawing |
| D | impress | images, tables and free text boxes on slides, PDF and PPTX export, undo/redo |
| E | calc | cell formatting, several sheets per workbook, sort, lookup functions (VLOOKUP, HLOOKUP, INDEX, MATCH, XLOOKUP), charts, XLSX import/export |
| F | word + pdf | Word: find and replace, comments, footnotes, the templates PDF had (letter, invoice, report, notes). PDF: no more writing new documents; existing written documents stay readable and can be moved to Word |
| G | browser, terminal, youtube, files | browser find in page, zoom, print; terminal search, font size, theme, split panes; youtube history, queue, playlists; files zip create/extract |

## Wave 2: new plugins

| # | Plugin | Work |
|---|---|---|
| N1 | notes | markdown notes with search, pins, tags |
| N2 | tasks | to-dos, lists, due dates, reminders, shown in the calendar |
| N3 | contacts | address book, vCard import/export, used by mail |
| N4 | music | the radio plugin renamed to Music: radio plus a local library player (tags, covers through the existing MusicBrainz lookup), albums/artists, playlists, queue; replaces the published radio plugin through a new `replaces` field |
| N5 | photos | gallery by date and place, albums, opens in Image |
| N6 | reader | EPUB reader with library and reading position |
| N7 | feeds | RSS/Atom news and podcasts |
| N8 | recorder | voice memos with optional transcription |
| N9 | screenshot | full screen, area, window, quick annotation |
| N10 | monitor | CPU, memory, GPU, disks, processes |
| N11 | clock | alarms, timers, stopwatch, world clock |
| N12 | editor | plain text and code editor |

## Progress

Each finished item gets a commit and a CHANGELOG entry; this table tracks it.

| Item | Status |
|---|---|
| A–G | done (commits 83d23fc, 261021f, fbc64fe and earlier); versions unchanged until the user publishes |
| N1 notes, N2 tasks, N3 contacts, N4 music, N9 screenshot, N10 monitor, N11 clock, N12 editor | done, `publish = false` |
| N5 photos, N6 reader | done (079ed69), `publish = false` |
| N8 recorder | done (0d5cbf0), `publish = false` |
| N7 feeds | done (7b3c9c2), `publish = false` |

## Core follow-ups collected from the plugin work

- ~~A push channel for process plugins~~ (done; Clock, Tasks, Contacts, Calendar, Feeds migrated, polling kept for older servers; raise `min_host` when publishing them). Old note: A push channel for process plugins (`POST /api/notify` relayed on the
  `/api/events` SSE, with an optional sound), so Clock, Tasks, Calendar and
  Contacts reminders do not need to poll from `hud.js`.
- File type openers: done for Editor, Reader (epub, cbz), Calc, Impress,
  Calendar and Contacts in `web/js/files.js`. Audio to Music done too. Still open:
  and a manifest field (`opens = [...]`) instead of the core table.
- ~~Next alarm in the HUD clock chip~~ (done).
- ~~Core icon mappings for the new plugins~~ (done, all icon sets).
- ~~Mail compose autocomplete; calendar showing tasks and birthdays~~ (done).
  Optional: a `/api/mail/addresses?q=` route over the whole mail cache.
- ~~Remove the dead PDF write-mode CSS~~ (done).
- ~~Remove the long dashes still left in older plugin catalogue strings~~ (done).
- ~~Approval gate for mail move/archive/delete and Editor writes~~ (done).
- ~~`cspRadioHosts.test.mjs` reading `plugins/radio`~~ (done).
- ~~Responsive harness stand-in for Calc's evaluate route~~ (done).
- A plugin shortcut registry on top of the shell's `setShortcuts` op (the Print keys already reach Screenshot from pages).
- Photos: HEIC needs libheif tools; Edit in Image only for photos in the home.
- ~~LiteAura shell find/zoom/print~~ (done; print saves a PDF, `window.print()` from pages still needs a confirmation step; liteaura-mac unchanged). Old note: LiteAura shell (`crates/liteaura`): `find`, `zoom` and `print` view ops,
  forwarded `find`/`printed`/`shortcut` view events, a key filter on page
  views and the `viewFind`/`viewZoom`/`viewPrint` caps, so the Browser's find,
  zoom and print work natively inside pages.
