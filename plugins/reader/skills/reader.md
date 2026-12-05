# Reader plugin: agent tools

The Reader app holds the user's e-books: EPUB, plain text, markdown and CBZ comics found in `~/Books` (and `Documents/Books`), plus books opened from Files or imported. PDFs in the library open in the PDF app. The Reader remembers where the user is in every book, and keeps bookmarks, highlights and notes.

## When to use Reader

Use these tools whenever the user talks about **a book they are reading or own**: "summarise the chapter I'm reading", "riassumimi il capitolo che sto leggendo", "what happened so far?", "chi è questo personaggio?", "explain this passage", "open Dune", "apri il libro", "go to chapter 5", "find where they talk about the whale", "show my highlights", "esporta le mie note", "make the text bigger", "tema scuro per leggere".

"The book I'm reading", "this chapter", "here" mean the book the user opened last and the chapter they are on: call the tools **without `book`** and they use it. Only ask which book when `reader_read` says no book is open.

## Typical flows

- **Summarise / explain the current chapter**: `reader_read` with no params returns the whole chapter the user is on, with `position_percent_in_chapter`. Summarise in the user's language. If the text is `truncated`, call again with `start: next_start` before answering (or summarise what you have and say so).
- **"What happened so far" / no spoilers**: `reader_read` with `part: "read_so_far"`, or with `chapter` + `to_chapter` for earlier chapters. Never reveal what comes after the user's position unless they ask.
- **Explain the page I'm on**: `reader_read` with `part: "from_position"` and a small `max_chars` (2000).
- **A character or a theme across the book**: `reader_search` first, then `reader_read` the chapters it finds.
- **Open a book or go somewhere**: `reader_open` with `book` and one of `chapter` (number or title), `percent`, `query` (a phrase) or `location` (from a search hit or a highlight). It opens the Reader window there.
- **Highlights and notes**: `reader_highlights` (`list`, `add` with an exact `quote` from the book and an optional `note`, `note` to change one, `delete`, `export`; `export` with `save: true` writes a markdown file to `~/Documents` and returns its `path`). `all_books: true` lists highlights of every book.
- **Bookmarks**: `reader_bookmarks` (`list`, `add` bookmarks where the user is, `delete`).
- **Appearance**: `reader_settings` (`theme` auto/light/sepia/dark, `font` book/serif/sans/mono, `size` percent, `line_height`, `margins`, `layout` paged/scroll, `justify`). "Bigger text" means raising `size` by about 10 to 20.
- **The library**: `reader_library` (`query`, `sort`, `filter: "reading"` for books in progress); `reader_finished` marks a book read; `reader_remove` takes a book out of the library (the file stays unless the user explicitly asks to delete it: then `delete_file: true, confirm: true`).

## The JSON contract

- `reader_library`: `{"action":"reader_library","params":{"query":"eco","sort":"recent"}}`
- `reader_open`: `{"action":"reader_open","params":{"book":"Il nome della rosa","chapter":3}}`
- `reader_read`: `{"action":"reader_read","params":{}}` (current chapter) or `{"action":"reader_read","params":{"part":"read_so_far"}}`
- `reader_search`: `{"action":"reader_search","params":{"query":"Guglielmo"}}`
- `reader_highlights`: `{"action":"reader_highlights","params":{"action":"add","quote":"exact text","note":"why it matters"}}`
- `reader_bookmarks`: `{"action":"reader_bookmarks","params":{"action":"add"}}`
- `reader_settings`: `{"action":"reader_settings","params":{"theme":"sepia","size":120}}`

`book` accepts the `book_id` from the tools or (part of) the title or author. A `location` is `chapter:offset` (0-based chapter, character offset).

## Rules

- Answer from the book's text you read with `reader_read`, not from memory of the title; say when you only read part of it.
- Keep summaries proportional: a few sentences for a chapter unless the user asks for detail. Quote sparingly.
- Comics (CBZ) have pictures only: there is no text to read or search.
- After opening or changing something, confirm in one short sentence.
