# Reader plugin

An e-book reader for LiteAura: EPUB 2 and 3, plain text (`.txt`), markdown
(`.md`) and CBZ comics, with a library, paginated or scrolling reading, themes,
a table of contents, search, bookmarks, highlights with notes (exported as
markdown) and `reader_*` tools so the assistant can open, read, summarise and
annotate the book the user is reading. PDFs found in the library open in the
PDF app.

| | |
|---|---|
| Plugin name | `reader` |
| Runtime | `process` (`bin/shiny-plugin-reader`), idle-stopped after 10 minutes (no background work) |
| Category | `Media` |
| Crate | `shiny-reader-plugin` |
| Tables | `reader_books`, `reader_bookmarks`, `reader_highlights`, `reader_settings` |
| Web surface | `web/plugin.js` + `web/model.js` + `web/plugin.css` (prefix `reader-*`) |
| Status | `publish = false` (in development) |

## What it adds

- The `reader_*` tools ([tools.md](tools.md)) and the skill `skills/reader.md`
  ("summarise the chapter I'm reading", "riassumimi il capitolo che sto
  leggendo", "what happened so far", "open Dune at chapter 5").
- The `/api/reader` routes ([routes.md](routes.md)).
- The Reader window ([window.md](window.md)).

## Library

- Folders scanned: `~/Books` and `<XDG documents>/Books` (from
  `~/.config/user-dirs.dirs`), depth 5, at most 5000 files, dot folders
  skipped. A scan runs when the library is listed and the last one is older
  than 5 minutes, or on demand (`POST /scan`, pull to refresh, `rescan`).
- Files opened from Files ("open in owning app") or by `reader_open` with a
  `path` are added too, wherever they are in the home (or under `/media`,
  `/run/media`, `/mnt`).
- Import (button or drop) copies the file into `~/Books` with a unique name.
- A book whose file disappeared is marked `missing`; "remove" hides it (the
  file stays) unless the user also asks to delete the file.

## Parsing (server side, `src/book.rs`)

- **EPUB**: `META-INF/container.xml` to the OPF; metadata (title, authors,
  series from `calibre:series` or `belongs-to-collection`, language,
  publisher, description, identifier, date); spine; cover (EPUB 3
  `cover-image`, EPUB 2 `<meta name="cover">`, or a guide/first image); TOC
  from the EPUB 3 nav or the NCX.
- **Chapters** are sanitized (`src/html.rs`): an allowlist of tags and
  attributes, scripts/styles/forms/iframes dropped, ids prefixed `rd-` and
  classes `bk-`, images and internal links rewritten to Reader routes
  (`data-chapter` + `data-anchor`), external links marked `data-external`.
- **Publisher CSS** is sanitized (`src/css.rs`): scoped under `.reader-pub`,
  no `url()`, no colours, fonts, sizes or positioning (the reader settings
  win), and it can be switched off (`publisher_styles`).
- **TXT**: encoding sniffed (BOM, UTF-16, UTF-8, else Latin-1); Project
  Gutenberg headers give title, author and language; chapters split at
  short isolated heading lines, else every ~40k characters.
- **MD**: front matter title/author, chapters at the top heading level,
  rendered to safe HTML (raw HTML escaped, pictures beside the file).
- **CBZ**: images in natural order, one per page; `ComicInfo.xml` metadata.
- Parsed books are cached (LRU of 6, keyed by path and mtime).

## Positions

A location is `chapter:offset`: the 0-based spine index and a character offset
in the chapter's text content. The server (`html::flat_text`) and the window
(DOM `textContent`) count the same characters, so a position, bookmark or
highlight saved on one side is found on the other. Book progress weights
chapters by their text length. A book is marked finished at 99.5%.

## Settings

Per user (`reader_settings`): `theme` (auto follows the desktop, light, sepia,
dark), `font` (book, serif, sans, mono), `size` (70 to 200%), `line_height`
(1.0 to 2.4), `margins` (narrow, normal, wide), `layout` (paged, scroll),
`justify`, `publisher_styles`.

## Tests

- `cargo test -p shiny-reader-plugin` (parsing, sanitizing, store, search,
  routes and tools tables).
- `node plugins/reader/web/model.test.mjs` (page geometry, locations,
  progress, settings).

## Core integration still needed

`web/js/files.js` (`FILE_OPENERS`) does not map `epub` and `cbz` to `reader`
yet, so Files does not offer the Reader for them; the window already handles
`onOpenFromFiles('reader', …)`.
