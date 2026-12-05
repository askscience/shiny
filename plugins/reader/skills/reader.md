# Reader plugin: agent tools

The Reader app holds the user's e-books: EPUB, plain text, markdown and CBZ comics found in `~/Books` (and `Documents/Books`), plus books opened from Files or imported. PDFs in the library open in the PDF app. The Reader remembers where the user is in every book, and keeps bookmarks, highlights and notes. Its **Discover** section finds and downloads legally free e-books: Project Gutenberg (public domain, many languages), Standard Ebooks (their newest releases, English) and OPDS catalogues the user added (a Calibre server, a library).

## When to use Reader

Use these tools whenever the user talks about **a book they are reading or own** (including having it read aloud, "leggimi il libro"): "summarise the chapter I'm reading", "riassumimi il capitolo che sto leggendo", "what happened so far?", "chi è questo personaggio?", "explain this passage", "open Dune", "apri il libro", "go to chapter 5", "find where they talk about the whale", "show my highlights", "esporta le mie note", "make the text bigger", "tema scuro per leggere". Also when the user wants **a book they do not have yet** and it is a classic or free: "trovami I Malavoglia e aprilo", "scarica Orgoglio e pregiudizio", "consigliami un classico", "find me something by Jules Verne", "add my Calibre server".

"The book I'm reading", "this chapter", "here" mean the book the user opened last and the chapter they are on: call the tools **without `book`** and they use it. Only ask which book when `reader_read` says no book is open.

## Typical flows

- **Summarise / explain the current chapter**: `reader_read` with no params returns the whole chapter the user is on, with `position_percent_in_chapter`. Summarise in the user's language. If the text is `truncated`, call again with `start: next_start` before answering (or summarise what you have and say so).
- **"What happened so far" / no spoilers**: `reader_read` with `part: "read_so_far"`, or with `chapter` + `to_chapter` for earlier chapters. Never reveal what comes after the user's position unless they ask.
- **Explain the page I'm on**: `reader_read` with `part: "from_position"` and a small `max_chars` (2000).
- **A character or a theme across the book**: `reader_search` first, then `reader_read` the chapters it finds.
- **Open a book or go somewhere**: `reader_open` with `book` and one of `chapter` (number or title), `percent`, `query` (a phrase) or `location` (from a search hit or a highlight). It opens the Reader window there.
- **Highlights and notes**: `reader_highlights` (`list`, `add` with an exact `quote` from the book and an optional `note`, `note` to change one, `delete`, `export`; `export` with `save: true` writes a markdown file to `~/Documents` and returns its `path`). `all_books: true` lists highlights of every book.
- **Bookmarks**: `reader_bookmarks` (`list`, `add` bookmarks where the user is, `delete`).
- **Read aloud (audiobook)**: "leggimi il libro", "read me the book", "leggi ad alta voce", "continue reading aloud from chapter 4" → `reader_read_aloud` (`action: "start"`, default from where the user is; `chapter` to start at a chapter). It uses the voice chosen in Settings; if none is ready the window says so and points to Settings, Voice: tell the user that in one sentence. "Fermati" / "stop reading" → `action: "stop"`; "pausa" → `pause`; "riprendi" → `resume`; "più veloce" / "read faster" → `action: "speed"` with `speed` about 0.2 above the current (1 = normal, 0.5-2.5); "fermati tra 20 minuti" / "stop in 20 minutes" → `action: "sleep", sleep_minutes: 20`; "alla fine del capitolo" → `sleep: "chapter"`. Start and timer can go together: `"params":{"action":"start","sleep_minutes":30}`. Do not read the text yourself into the chat for this: the window speaks it.
- **Appearance**: `reader_settings` (`theme` auto/light/sepia/dark, `font` book/serif/sans/mono, `size` percent, `line_height`, `margins`, `layout` paged/scroll, `justify`). "Bigger text" means raising `size` by about 10 to 20.
- **The library**: `reader_library` (`query`, `sort`, `filter: "reading"` for books in progress); `reader_finished` marks a book read; `reader_remove` takes a book out of the library (the file stays unless the user explicitly asks to delete it: then `delete_file: true, confirm: true`).

## Free e-books (Discover)

- **"Trovami I Malavoglia e aprilo" / "download Pride and Prejudice"**: first `reader_library` with the title as `query` (the user may already have it: then `reader_open`). Otherwise `reader_discover` with `query` = title and author (e.g. `"malavoglia verga"`). Results in the user's language come first. Pick the best edition: the original-language edition when the user asks in that language (an Italian title asked in Italian: the item with `language: "it"`), the complete work over a single volume or an excerpt, then the most `downloads`. If an item has `in_library`, call `reader_open` with that `book_id` instead of downloading. Then `reader_download` with the item's `id` (it opens the book by default). Say in one sentence what you opened and from where. If only a translation exists (for example only an English edition), say so before downloading, or download it if the user clearly just wants to read it.
- **Nothing found**: try the author alone, or the title without articles, or `language: "all"`; Project Gutenberg does not have every book (works still under copyright are not there). Do not invent ids or links.
- **"Consigliami un classico" / "recommend a classic"**: `reader_discover` with `list: "popular"` (or a list that fits the request: `fiction`, `poetry`, `children`, `adventure`, `mystery`, `scifi`, `drama`, `philosophy`, `history`) in the user's language; propose two or three titles with a line each (use the `summary`), and download only the one the user picks.
- **Language**: lists follow the user's language by default; `lang_missing: true` means the source has no books in it and the items are English: tell the user. `language: "all"` searches every language.
- **Standard Ebooks**: `source: "standard"` lists only their newest releases (English); their full catalogue needs the user's Patron account, which they can add as a catalogue.
- **Catalogues**: `reader_catalogs` lists, adds (`url`, optional `title`, `username`, `password`), renames or removes (`confirm: true`, ask first) them. Browse one with `reader_discover` and `catalog` (its title or id): `navigation` holds its sections (pass a section's `url` back), `query` searches it when it supports search. A Calibre content server is usually `http://<computer>:8080/opds`.
- Public-domain status depends on the country (Project Gutenberg and Standard Ebooks are public domain in the United States); mention it only if the user asks.
- Downloads go to `~/Books`, one book at a time: never download many books in a row on your own.

## The JSON contract

- `reader_library`: `{"action":"reader_library","params":{"query":"eco","sort":"recent"}}`
- `reader_open`: `{"action":"reader_open","params":{"book":"Il nome della rosa","chapter":3}}`
- `reader_read`: `{"action":"reader_read","params":{}}` (current chapter) or `{"action":"reader_read","params":{"part":"read_so_far"}}`
- `reader_search`: `{"action":"reader_search","params":{"query":"Guglielmo"}}`
- `reader_highlights`: `{"action":"reader_highlights","params":{"action":"add","quote":"exact text","note":"why it matters"}}`
- `reader_bookmarks`: `{"action":"reader_bookmarks","params":{"action":"add"}}`
- `reader_settings`: `{"action":"reader_settings","params":{"theme":"sepia","size":120}}`
- `reader_discover`: `{"action":"reader_discover","params":{"query":"malavoglia verga"}}` or `{"action":"reader_discover","params":{"list":"popular"}}`
- `reader_download`: `{"action":"reader_download","params":{"id":"gutenberg:12345"}}`
- `reader_catalogs`: `{"action":"reader_catalogs","params":{"action":"add","url":"http://192.168.1.10:8080/opds","title":"Calibre"}}`
- `reader_read_aloud`: `{"action":"reader_read_aloud","params":{"action":"start"}}` or `{"action":"reader_read_aloud","params":{"action":"sleep","sleep_minutes":20}}`

`book` accepts the `book_id` from the tools or (part of) the title or author. A `location` is `chapter:offset` (0-based chapter, character offset).

## Rules

- Answer from the book's text you read with `reader_read`, not from memory of the title; say when you only read part of it.
- Keep summaries proportional: a few sentences for a chapter unless the user asks for detail. Quote sparingly.
- Comics (CBZ) have pictures only: there is no text to read or search.
- After opening or changing something, confirm in one short sentence.
