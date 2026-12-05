# Reader tools

Every tool works on the book the user is reading when `book` is left out
(`book` takes a `book_id` or part of the title or author). Locations are
`chapter:offset` (0-based chapter). The window follows tool changes through
`agent:actions`.

| Tool | Params | Result |
|---|---|---|
| `reader_library` | `query?`, `sort?`, `filter?`, `limit?`, `rescan?` | `books`, `current` |
| `reader_open` | `book?`, `path?`, `reflow?`, `chapter?` (1-based number or title), `percent?`, `query?`, `location?` | The book and where it opened. A PDF not reflowed returns `open_file` for the PDF app (the window offers reflow when that app is missing); `reflow: true` converts it and opens it in the Reader (`reflowed`, `note`). |
| `reader_read` | `book?`, `chapter?`, `to_chapter?`, `part?` (`chapter`, `read_so_far`, `from_position`), `max_chars?` (12000, max 40000), `start?` | `text`, `chapter_title`, `position_percent_in_chapter`, `truncated`, `next_start` |
| `reader_search` | `query`, `book?`, `limit?` | `hits` with `location` and the passage |
| `reader_highlights` | `action?` (`list`, `add`, `note`, `delete`, `export`), `book?`, `all_books?`, `quote?`, `note?`, `color?`, `highlight_id?`, `save?` | Highlights; `export` returns markdown and, with `save`, the `path` in `~/Documents` |
| `reader_bookmarks` | `action?` (`list`, `add`, `delete`), `book?`, `label?`, `bookmark_id?` | Bookmarks; `add` uses the current position |
| `reader_settings` | `theme?`, `font?`, `size?`, `line_height?`, `margins?`, `layout?`, `justify?`, `publisher_styles?` | The settings (read when no params) |
| `reader_finished` | `book`, `finished?` | The book |
| `reader_remove` | `book`, `delete_file?`, `confirm?` | Removes from the library; deleting the file needs `confirm: true` |
| `reader_discover` | `query?`, `source?` (`gutenberg`, `standard`, `catalog`, `arxiv`), `author?`, `field?`, `category?`, `sort?` (arXiv), `catalog?`, `list?`, `language?` (default the conversation's; `all`), `page?`, `url?`, `limit?` (10, max 40) | `items` (`id`, `title`, `authors`, `language`, `summary`, `downloads`, `in_library`), `lang_missing`, `english_added`, `navigation`, `next_page`, `catalogs` |
| `reader_download` | `id?` (from `reader_discover`, or an arXiv id) or `url?`, `format?` (`pdf`: an arXiv paper's PDF only), `open?` (default true) | The book (`book_id`, `title`, `path`), `already`, `item_id`, `reflowed`; the window opens it |
| `reader_arxiv` | `action?` (`categories`, `follows`, `follow`, `unfollow`, `bibtex`, `paper`), `category?`, `id?` | Categories with names, followed ones, a BibTeX entry or a paper's metadata (default: the paper being read) |
| `reader_read_aloud` | `action?` (`start`, `stop`, `pause`, `resume`, `speed`, `sleep`), `book?`, `chapter?`, `location?`, `speed?` (0.5-2.5), `sleep_minutes?`, `sleep?` (`chapter`, `off`) | `start`: the book, `chapter`, `offset`, `moved`, `here`; the window reads aloud. Other actions echo the request for the window |
| `reader_catalogs` | `action?` (`list`, `add`, `rename`, `remove`), `url?`, `title?`, `username?`, `password?`, `catalog?`, `confirm?` | `catalogs` (no passwords); `remove` needs `confirm: true` |

`reader_highlights` with `add` finds the `quote` in the text (whitespace
tolerant, current chapter first), so the assistant highlights by quoting.
`read_so_far` stops at the user's position: no spoilers.

`reader_read_aloud` only asks the window: the reading itself (the desktop's
voice, `/api/tts`) happens there. `start` with `chapter` or `location` saves
that position first, so a closed window opens there and starts.

`reader_download` of a book already downloaded opens the library copy
(`already: true`) instead of fetching it again.

arXiv papers are books: `reader_read` returns a paper's sections as chapters
(the first chapter is the title, authors and abstract; formulas as `$TeX$`).

The skill `skills/reader.md` covers the flows (also "trovami gli ultimi paper
su diffusion models", "riassumimi questo articolo", "spiegami la sezione 3",
following a category, BibTeX, reflowing a PDF) and the book flows (summarise the current chapter,
what happened so far, explain this page, characters across the book, "find
I Malavoglia and open it", "recommend a classic", adding a Calibre server).
