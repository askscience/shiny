# Reader plugin

An e-book reader for LiteAura: EPUB 2 and 3, plain text (`.txt`), markdown
(`.md`) and CBZ comics, with a library, paginated or scrolling reading, themes,
a table of contents, search, bookmarks, highlights with notes (exported as
markdown), a Discover section that finds and downloads legally free e-books,
read aloud with the desktop's voice (an audiobook mode), and `reader_*` tools so the assistant can open, read, summarise and annotate
the book the user is reading, or find and download a new one. Discover also
searches arXiv and saves papers as books (`~/Books/Papers`, the "Papers"
filter). PDFs open in the PDF app when it is installed, or are reflowed into
text inside the Reader's own binary (no PDF plugin needed).

| | |
|---|---|
| Plugin name | `reader` |
| Runtime | `process` (`bin/shiny-plugin-reader`), idle-stopped after 10 minutes (no background work) |
| Category | `Media` |
| Crate | `shiny-reader-plugin` |
| Tables | `reader_books`, `reader_bookmarks`, `reader_highlights`, `reader_settings`, `reader_catalogs`, `reader_downloads`, `reader_arxiv_follows` (migration `003_arxiv.sql`) |
| Web surface | `web/plugin.js` + `web/discover.js` + `web/readaloud.js` + `web/model.js` + `web/plugin.css` (prefix `reader-*`); widget `web/widget.js` + `web/widget.css` (prefix `reader-w-`) |
| Status | in the plugin catalogue |

## What it adds

- The `reader_*` tools ([tools.md](tools.md)) and the skill `skills/reader.md`
  ("summarise the chapter I'm reading", "riassumimi il capitolo che sto
  leggendo", "what happened so far", "open Dune at chapter 5").
- The `/api/reader` routes ([routes.md](routes.md)).
- The Reader window ([window.md](window.md)).
- A **desktop widget** "Reading": the book being read, its cover and how
  far you got, with a button that goes on where you left off
  ([window.md](window.md#widget)).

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

## Read aloud (`web/readaloud.js`)

The book read by the text-to-speech chosen in Settings, Voice (engine, voice
and speed from `web/js/preferences.js`), through the core `POST /api/tts`.
Nothing in the plugin process: the window does it all.

- **Text**: the chapter's DOM is cut into paragraphs and sentences
  (`model.js` `speechUnits`): language-aware abbreviations (English, Italian,
  German, French, Spanish, Portuguese; initials such as "J. R. R."), a
  lowercase word after "..." continues the sentence, footnote markers
  (`noteref`, short `sup`) are not spoken, note bodies and page-break labels
  are skipped, an image is described only when its `alt` is meaningful.
  A sentence over 240 characters is split at a semicolon, comma or space.
- **Requests**: one or two sentences per request (a short sentence takes the
  next one of the same paragraph), at most 240 characters, the book's
  language (else the voice/UI language). The chunk playing and the two after
  it are fetched ahead, never more than two requests at a time; stop, pause
  and jumps abort or skip what is not needed. The next chapter is parsed from
  its HTML before the current one ends, so the voice goes on without a gap.
- **Speed**: chunks are synthesized at the Settings speed; the player's
  speed is the audio's playback rate over it (pitch kept), heard at once.
- **Following**: the sentence is highlighted (CSS Custom Highlight API,
  marks without it) and kept on screen: paged mode turns the page when the
  estimated voice position (by characters over the audio's duration) leaves
  it, scroll mode scrolls smoothly; a page the user turned by hand is left
  alone until the next sentence. The saved position is the voice's.
- **Availability**: `GET /api/voice/status` (cached 30 s) for the engine in
  force; without a ready engine the button shows a hint that opens
  Settings, Voice (`openCoreWindowSection('settings', 'voice')`).
- **Limits**: playback lives in the window: going back to the library,
  opening another book or closing the Reader stops it. The highlight inside
  a two-sentence chunk is an estimate. Autoplay may be refused when the
  assistant starts reading before any click: the player then waits on Play.

## Discover (`src/discover/`)

Find and download legally free e-books, all from the plugin process (the
window never talks to a third-party host; covers come through
`/api/reader/discover/cover`).

| Source | How | Status (checked 2026-12-05) |
|---|---|---|
| Project Gutenberg | Gutendex JSON (`gutendex.com/books/`: search, `languages`, `topic`, `sort=popular`); when Gutendex fails or times out (12 s), Gutenberg's own OPDS search (`gutenberg.org/ebooks/search.opds/`, `l.<lang>` and `s.<subject>` prefixes). EPUB `https://www.gutenberg.org/ebooks/<n>.epub3.images` (the version with pictures), cover `cache/epub/<n>/pg<n>.cover.medium.jpg`. | Gutendex answers its popular lists fast but often returns 503 or times out on uncached searches (volunteer service, overloaded); the OPDS fallback covers that. `www.gutenberg.org` itself is blocked by DNS on some networks (seen on an Italian ISP, which resolves it to a block address): searches through Gutendex still work there, but covers and downloads fail with "could not reach www.gutenberg.org (offline, or blocked on this network)". The plugin does not work around such blocks. |
| Standard Ebooks | The public Atom feed `standardebooks.org/feeds/atom/new-releases` (15 newest books, EPUB enclosures, thumbnails). A download answers with a small page whose `meta refresh` carries a download token: the plugin follows it once, on the same host. | Works. The full OPDS catalogue, the "all" Atom feed and search answer 401 (Patron accounts only): a Patron can add `https://standardebooks.org/feeds/opds` as a catalogue with their e-mail and password. |
| LiberLiber | | Dropped: no OPDS or other machine-readable catalogue (`/opds` is 404; the RSS feed is the blog). HTML is not scraped. |
| arXiv | See [arXiv](#arxiv-srcdiscoverarxivrs) below. | Works (checked 2026-12-05). |
| OPDS catalogues | OPDS 1.x Atom feeds the user adds by URL: navigation feeds (sections), acquisition feeds (EPUB first, then CBZ, TXT, MD, PDF; buy/borrow links skipped), `next` pages, search through the OpenSearch description (`rel="search"`, the Atom template is used) or a direct `{searchTerms}` template, HTTP basic auth. | A Calibre content server (`http://<host>:8080/opds`) is the typical case. |

- **Language**: the window asks for the desktop language (any of the 26),
  the assistant for the conversation's. Lists use the source's language
  filter; when a source has no book in that language, English ones are shown
  (`lang_missing`), when it has fewer than 8, English ones follow
  (`english_added`). A search spans every language and sorts the asked one
  first, then English. Standard Ebooks is English only. Catalogue results
  are sorted the same way when entries carry `dc:language`.
- **Lists** (Gutenberg): popular ("Classics in <language>"), fiction,
  poetry, children, adventure, mystery, science fiction, drama, philosophy,
  history (Gutendex `topic`).
- **Result ids**: `gutenberg:<n>`, `standard:<author/title path>`,
  `cat:<catalog id>:<hash of the entry id>`. The first two are
  self-describing; catalogue ids live in an in-memory registry filled by
  the last searches (after a restart of the process: search again).
- **Downloads**: one book at a time, on request. Streamed into
  `~/Books/.reader-download-<uuid>.part` (a dot file the scan skips), at
  most 200 MB (refused early on `Content-Length`, cut while streaming
  otherwise), checked (an EPUB/CBZ must be a ZIP, a PDF `%PDF`, never an HTML
  page), then renamed to `Author - Title.ext` (characters unsafe on any
  system removed, 100 + 60 characters at most, ` (2)` when the name exists:
  nothing is overwritten) and added to the library. `reader_downloads`
  records `(source, source_id) → book_id`, so results show "in your
  library" and a second download opens the copy instead. The window follows
  a job (`/discover/jobs/:id`) for its progress bar.
- **Caching**: catalogue pages and Gutendex answers are cached 10 minutes
  (64 entries) per process, so browsing does not hit the sources again.
- **User-Agent**: `LiteAura-Reader/0.1 (e-book reader; one book at a time on
  user request)`; no user data is sent.

### arXiv (`src/discover/arxiv.rs`, `src/discover/arxiv_html.rs`)

- **API**: the Atom API at `https://export.arxiv.org/api/query`
  (`search_query`, `start`, `max_results` 20 per page, `sortBy`
  `submittedDate` or `relevance`). Keywords go to `all:`, or `ti:`, `abs:`,
  `au:` (the field select, or `author`); a category is `cat:cs.LG`, a whole
  archive `cat:math*`. With no keywords the list is the newest papers in the
  chosen category (else the user's first followed category, else `cs.AI`).
- **Politeness**: one shared rate limiter for every arXiv request (API, HTML
  pages, figures, PDFs): at most one request every 3 seconds, waiting
  instead of failing. API answers are cached 10 minutes. The User-Agent is
  the Reader's generic one; no user data is sent. Hosts: `arxiv.org`,
  `www.arxiv.org`, `export.arxiv.org` only.
- **Ids**: `arxiv:<id>` with new (`2401.01234v2`) and old
  (`hep-th/9711200`) ids; arxiv.org `abs`, `pdf` and `html` addresses are
  understood too.
- **Categories**: 27 offered (main computer science, statistics,
  mathematics and physics groups, plus q-bio, q-fin, econ, eess), names
  translated in the window (`plugin.reader.arxiv.cat.*`). Followed
  categories are stored per user in `reader_arxiv_follows`.
- **Saving a paper**: the HTML version (`arxiv.org/html/<id>`, LaTeXML) when
  it exists: the article is sanitized with MathML kept (`html.rs`
  `MATH_KEEP`; no scripts, styles, SVG or `annotation-xml`), the front
  matter (title, authors, abstract) becomes the first chapter and every
  top-level section a chapter (subsections in the table of contents),
  footnotes become EPUB notes (popovers), citations link to the
  bibliography, figures are fetched from arxiv.org only (at most 80, 12 MB
  each, 160 MB in all), and the whole is written as an EPUB 3
  (`src/epub_write.rs`) into `~/Books/Papers/Author - Title.epub`: readable
  offline. Without an HTML version (404) the PDF is downloaded into
  `~/Books/Papers` and reflowed (below). Title, authors and `arXiv:<id>vN`
  come from the API metadata. `reader_downloads` records `arxiv` (the
  readable copy) and `arxiv-pdf` (the PDF), so a second save opens the copy.
- **BibTeX** is built locally from the metadata (`@misc` with `eprint`,
  `archivePrefix`, `primaryClass`, DOI when present).
- **Licence**: papers are for personal reading only: each paper has its own
  licence (often arXiv's non-exclusive distribution licence), so they are
  not redistributed. The window shows that line in a paper's dialog.

## PDF reflow (`src/reflow.rs`)

PDFs are converted to text inside the Reader binary, so it works whether or
not the PDF plugin is installed. It never calls the PDF plugin.

- **Code**: PdfCraft (`github.com/storytold/pdfcraft`, pinned revision
  `f137a289`): `pdfcraft-cos` (objects), `pdfcraft-render` (`inspect`:
  pages and text with positions), `pdfcraft-edit` (reading-order blocks and
  images), `pdfcraft-create` (image encoding) and `pdfcraft-export` (blocks
  to HTML). `pdfcraft-engine` is not linked (it pulls a JavaScript engine,
  OCR and signing). `export_pages` is ported from the engine's
  `compare.rs` with an attribution comment; PdfCraft is MIT OR Apache-2.0,
  Copyright (c) 2026 ArtCraft Team and the PdfCraft contributors.
- **Chapters**: cut at the highest heading level found at least twice,
  else every 10 pages ("p. 1-10"); a chapter never spans more than 30
  pages. Running heads and page numbers (repeated short lines) and rotated
  text (arXiv's side stamp) are dropped. Pictures become EPUB images. The
  result is an EPUB 3 read by the normal book pipeline.
- **Cache**: `data/reader-reflow/<key>.epub` (or `SHINY_READER_REFLOW_DIR`),
  the key a hash of the path, size and modification time, so a changed file
  is converted again. Pruned to 1 GB, oldest first.
- **Limits**: 800 pages (a cut conversion records `<done> <total>` in
  `<key>.pages` beside the package; the window shows a translated note and
  `GET /books/:id` returns `reflow_pages`), 180 seconds, 200 MB files, 96 MB of pictures; runs in
  `spawn_blocking`, panics in the parser are caught. Password-protected PDFs
  are refused.
- **When**: on request (the window's "Reflow" choice, `POST
  /books/:id/reflow`, `reader_open` with `reflow: true`) and for arXiv
  papers without HTML. Opening a PDF by default still means the PDF app
  when it is installed. `FILE_OPENERS` is unchanged.
- **Limits of the result**: tables, multi-column layouts and formulas come
  out approximately (formulas as text; ligatures are spelled out, the title
  comes from the metadata or the first heading); "Open original PDF" is always
  offered (the PDF app when installed, else Show in Files).

### Network policy (`src/discover/net.rs`)

- Only `http` and `https`; timeouts (10 s connect, 30 s read, 12 to 25 s per
  page, 10 minutes per download); size limits (8 MB per page, 6 MB per
  cover, 200 MB per book); covers must be `image/*` and not SVG; the proxy
  answers with `nosniff` and `default-src 'none'`.
- **Built-in sources** are fetched only on `gutendex.com`,
  `www.gutenberg.org`, `gutenberg.org` and `standardebooks.org`, through a
  client whose DNS resolver drops loopback, private, link-local, CGNAT and
  unique-local addresses, and whose redirects must stay public and on those
  hosts. The cover proxy without a catalogue only fetches those hosts.
- **User catalogues may be on the LAN**, like a feed the user subscribes to
  in Feeds: a Calibre server at home is the main use. A catalogue whose
  address is private (an IP literal, `localhost`, `*.local`, a bare host
  name, or a name resolving to a private address) is fetched with a client
  that follows redirects only on the same origin. A catalogue on a public
  address uses the public-only client, so a public feed can never make the
  plugin fetch a LAN address. Links to other hosts found in a catalogue are
  fetched as public addresses, without credentials.
- **Credentials**: stored in `reader_catalogs.password` encrypted at rest
  (`enc:v1:`, AES-256-GCM, key `data/reader.key`, the mail and calendar
  scheme), sent as HTTP basic auth only to the catalogue's own origin
  (scheme, host and port), never returned by the routes or tools.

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

## Desktop search

Reader takes part in the launcher's search (`search = "titles"` in
`plugin.toml`, see [desktop-search.md](../../../docs/core/desktop-search.md)).
The book files are already in the files index, so Reader offers what only it
knows: one item per book in the library (not removed, file still there),
built in `src/search.rs`. The title (or the file name) is the title, the
authors the subtitle, and the body holds the user's highlights and their
notes, the labels of their bookmarks and the book's description (kept only
when the user allows contents for Reader). Opening it hands `{ "book": id }`
to the window.

The store sends each change as it is written: a scan, an import, a download
or an open (`upsert`, `set_meta`, `touch`, `set_missing`, `set_position` when
it brings a removed book back), a removal (`remove`), and every highlight and
bookmark write. Changes are gathered for under half a second and sent
together, so a scan of a large library is a few calls. The full list answers
a rebuild. The window opens a book handed to it from the launcher
(`takeHandOff` on mount, or the `plugin:focus` listener in
`wireReaderEvents`).

## Tests

- `cargo test -p shiny-reader-plugin` (parsing, sanitizing, store, search,
  routes and tools tables; Discover: Gutendex JSON, OPDS navigation and
  acquisition feeds, OpenSearch templates, Standard Ebooks' Atom and
  refresh page, file names, the address policy, download size limits and an
  end-to-end catalogue download against a local server, catalogue
  passwords sealed at rest).
- `cargo test -p shiny-reader-plugin -- --ignored live` (network: Gutendex
  in Italian, Standard Ebooks' feed and one Standard Ebooks download; arXiv
  search and a paper's HTML; with `READER_LIVE_HOME=<dir>` a paper saved
  from HTML and one from its PDF, reflowed).
- `READER_REFLOW_PDF=<file> READER_REFLOW_OUT=<file.epub> cargo test -p
  shiny-reader-plugin -- --ignored reflow_file_from_env` reflows any PDF.
- `node plugins/reader/web/model.test.mjs` (page geometry, locations,
  progress, settings, Discover query strings, languages, job progress, arXiv
  query strings, short author lists, light TeX, how formulas are spoken).

## Core integration still needed

`web/js/files.js` (`FILE_OPENERS`) does not map `epub` and `cbz` to `reader`
yet, so Files does not offer the Reader for them; the window already handles
`onOpenFromFiles('reader', …)`.
