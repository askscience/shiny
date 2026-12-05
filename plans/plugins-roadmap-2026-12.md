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
| A–G | in progress |
| N1–N12 | scaffolded (workspace members, `publish = false`) |

## Core follow-ups collected from the plugin work

- A push channel for process plugins (`POST /api/notify` relayed on the
  `/api/events` SSE, with an optional sound), so Clock, Tasks, Calendar and
  Contacts reminders do not need to poll from `hud.js`.
- File type openers: Files and the launcher map extensions to plugins in
  `web/js/files.js` (`FILE_OPENERS`) and `launcher.js` (`openerOf`). Editor
  (text/code), Reader (EPUB), Photos and Music need entries; better a manifest
  field (`opens = [...]`).
- Next alarm in the HUD clock chip (`GET /api/clock/next`).
- Core icon mappings for the new plugins in `web/js/pluginIcon.js` (optional).
- Mail compose autocomplete from `/api/contacts/search`; calendar showing tasks
  (`/api/tasks/due`) and birthdays (`/api/contacts/birthdays`).
- Remove the dead PDF write-mode CSS from `web/css/tiles.css` (`.pdf-new*`,
  `.pdf-editor-toolbar-slot`, the write toolbar).
- Remove the long dashes still left in older plugin catalogue strings.
- Approval gate (`src/services/agent_runner.rs`, `describe_gated`): gate
  `mail_delete`, `mail_move`, `mail_archive`; show the draft's recipients when
  `mail_send` comes with `draft_id`.
- `web/js/tests/cspRadioHosts.test.mjs` still reads `plugins/radio/web/plugin.js`.
- LiteAura shell (`crates/liteaura`): `find`, `zoom` and `print` view ops,
  forwarded `find`/`printed`/`shortcut` view events, a key filter on page
  views and the `viewFind`/`viewZoom`/`viewPrint` caps, so the Browser's find,
  zoom and print work natively inside pages.
