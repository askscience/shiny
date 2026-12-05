# Reader routes

All routes are under `/api/reader`, per user, JSON unless noted.

| Method | Path | Purpose |
|---|---|---|
| GET | `/library?q=&sort=&filter=&limit=` | Books (`recent`, `title`, `author`, `added`, `progress`; `all`, `reading`, `unread`, `finished`), plus `current`. Triggers a scan when the last is older than 5 minutes. |
| POST | `/scan` | Rescan the library folders now. |
| POST | `/import` | Raw file body, `x-file-name` header (percent-encoded). Saved into `~/Books` (unique name), max 200 MB; rejected and removed when it cannot be read as a book. |
| POST | `/open-path` | `{ path }` (home-relative or absolute): add a file to the library and return the book (used when Files opens a book). |
| GET / PUT | `/settings` | Reading settings; PUT merges and clamps a patch. |
| GET | `/books/:id` | Book with metadata, `path`, `home_path`, `chapter_list` (`index`, `title`, `length`), `toc` (`title`, `chapter`, `anchor`, `level`), position, `bookmarks`, `highlights`. |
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
