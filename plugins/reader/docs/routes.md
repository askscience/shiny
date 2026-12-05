# Reader routes

All routes are under `/api/reader`, per user, JSON unless noted.

| Method | Path | Purpose |
|---|---|---|
| GET | `/library?q=&sort=&filter=&limit=` | Books (`recent`, `title`, `author`, `added`, `progress`; `all`, `reading`, `unread`, `finished`, `papers`), plus `current`. Each row has `paper` (an arXiv paper or a file in a `Papers` folder). Triggers a scan when the last is older than 5 minutes. |
| POST | `/scan` | Rescan the library folders now. |
| POST | `/import` | Raw file body, `x-file-name` header (percent-encoded). Saved into `~/Books` (unique name), max 200 MB; rejected and removed when it cannot be read as a book. PDFs are accepted. |
| POST | `/open-path` | `{ path }` (home-relative or absolute): add a file to the library and return the book (used when Files opens a book). |
| GET / PUT | `/settings` | Reading settings; PUT merges and clamps a patch. |
| POST | `/books/:id/reflow` | Reflow a PDF into text (cached). Starts a job like a download: `{ job_id, state: "running", stage: "reflow", received, total }` (pages); follow it with `/discover/jobs/:id`, `done` carries the `book`. |
| GET | `/books/:id` | `reflowed` tells whether a PDF is read as text, `reflow_pages` `{ done, total }` when its conversion stopped at the page limit; a PDF not reflowed yet returns its metadata only (no chapters). Book with metadata, `path`, `home_path`, `chapter_list` (`index`, `title`, `length`), `toc` (`title`, `chapter`, `anchor`, `level`), position, `bookmarks`, `highlights`. |
| DELETE | `/books/:id?file=1` | Remove from the library; `file=1` also deletes the file (only inside the allowed folders). |
| GET | `/books/:id/chapter?i=` | `{ index, count, title, html, css, format }`: sanitized chapter HTML and the URLs of its stylesheets. |
| GET | `/books/:id/res?p=` | A resource of the book (images, sanitized CSS), with `nosniff` and a restrictive CSP. |
| GET | `/books/:id/cover` | Cover image (404 when none). |
| PUT | `/books/:id/position` | `{ chapter, offset, fraction }`: saves the position and progress. |
| POST | `/books/:id/finished` | `{ finished }`. |
| GET | `/books/:id/search?q=` | Hits with `chapter`, `chapter_title`, `offset`, `length`, `location`, `before`, `match`, `after` (case and accents ignored). |
| GET / POST | `/books/:id/bookmarks` | List; add `{ chapter, offset, label? }`. |
| DELETE | `/bookmarks/:id` | Delete a bookmark. |
| GET / POST | `/books/:id/highlights` | List; add `{ chapter, start, end, quote, note?, color? }`. |
| GET | `/books/:id/highlights/export` | Markdown text, filename in `x-reader-filename`. |
| PUT / DELETE | `/highlights/:id` | Change `note` / `color`; delete. |

## Discover

| Method | Path | Purpose |
|---|---|---|
| GET | `/discover?source=&catalog=&list=&q=&lang=&page=&url=&field=&author=&category=&sort=` | Browse or search a source: `source` is `gutenberg` (default), `standard`, `arxiv` or `catalog` (with `catalog` = id); for arXiv `field` (`all`, `ti`, `abs`, `au`), `author`, `category` and `sort` (`latest`, `relevance`), items carry `arxiv` (`version`, `updated`, `primary`, `comment`, `journal_ref`, `doi`, `pdf_url`, `html_url`, `bibtex`) and the answer `category`, `total`, `follows`; `lang` a two-letter code or `all` (default `Accept-Language`); `url` a catalogue section or `next_url`. Returns `items` (`id`, `title`, `authors`, `language`, `summary`, `subjects`, `published`, `downloads`, `page`, `cover_url`, `in_library`, `downloadable`), `navigation` (`title`, `url`, `summary`), `lists`, `list`, `lang_missing`, `english_added`, `next_page` / `next_url`, `searchable`, `via`, `note`. |
| GET | `/discover/cover?u=&c=` | A cover through the plugin (built-in hosts, or the catalogue `c`'s origin with its credentials, or a public host it links to). `nosniff`, `default-src 'none'`, cached a day. |
| POST | `/discover/download` | `{ id }` (a result id) or `{ url }` (a book address on a known source), `pdf: true` for an arXiv paper's PDF only. Starts a download job: `{ job_id, item_id, title, state: "running", stage, received, total }` (`stage` for arXiv: `html`, `figures`, `pdf`, `reflow`). |
| GET | `/arxiv` | `{ categories: [{ code, name }], follows }`. |
| PUT | `/arxiv/follows` | `{ category, follow }`: follow or stop following a category; returns `{ follows }`. |
| GET | `/discover/jobs/:id` | The job: `state` `running`, `done` (with `book`, a library row, and `already`) or `error` (with `error`). Jobs are kept 15 minutes after they end. |
| GET | `/catalogs` | `{ catalogs }`: `catalog_id`, `title`, `url`, `host`, `username`, `has_password`, `searchable` (never the password). |
| POST | `/catalogs` | `{ url, title?, username?, password? }`: checked (the address must answer with an OPDS / Atom feed, with the credentials), then saved; the search template is learnt from its OpenSearch description. |
| PUT | `/catalogs/:id` | `{ title?, username?, password? }` (the address does not change). |
| DELETE | `/catalogs/:id` | Remove a catalogue (downloaded books stay). |
