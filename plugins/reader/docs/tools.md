# Reader tools

Every tool works on the book the user is reading when `book` is left out
(`book` takes a `book_id` or part of the title or author). Locations are
`chapter:offset` (0-based chapter). The window follows tool changes through
`agent:actions`.

| Tool | Params | Result |
|---|---|---|
| `reader_library` | `query?`, `sort?`, `filter?`, `limit?`, `rescan?` | `books`, `current` |
| `reader_open` | `book?`, `path?`, `chapter?` (1-based number or title), `percent?`, `query?`, `location?` | The book and where it opened. A PDF returns `open_file` for the PDF app. |
| `reader_read` | `book?`, `chapter?`, `to_chapter?`, `part?` (`chapter`, `read_so_far`, `from_position`), `max_chars?` (12000, max 40000), `start?` | `text`, `chapter_title`, `position_percent_in_chapter`, `truncated`, `next_start` |
| `reader_search` | `query`, `book?`, `limit?` | `hits` with `location` and the passage |
| `reader_highlights` | `action?` (`list`, `add`, `note`, `delete`, `export`), `book?`, `all_books?`, `quote?`, `note?`, `color?`, `highlight_id?`, `save?` | Highlights; `export` returns markdown and, with `save`, the `path` in `~/Documents` |
| `reader_bookmarks` | `action?` (`list`, `add`, `delete`), `book?`, `label?`, `bookmark_id?` | Bookmarks; `add` uses the current position |
| `reader_settings` | `theme?`, `font?`, `size?`, `line_height?`, `margins?`, `layout?`, `justify?`, `publisher_styles?` | The settings (read when no params) |
| `reader_finished` | `book`, `finished?` | The book |
| `reader_remove` | `book`, `delete_file?`, `confirm?` | Removes from the library; deleting the file needs `confirm: true` |

`reader_highlights` with `add` finds the `quote` in the text (whitespace
tolerant, current chapter first), so the assistant highlights by quoting.
`read_so_far` stops at the user's position: no spoilers.

The skill `skills/reader.md` covers the flows (summarise the current chapter,
what happened so far, explain this page, characters across the book).
