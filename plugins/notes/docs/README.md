# Notes plugin

Markdown notes for LiteAura: a list (pinned first, then by last change), an
editor with live preview, checklists you tick in the rendered note, `#tags`
with a tag filter, colours, pin, archive, a 30-day trash, pictures pasted or
dropped into a note, SQLite FTS5 full-text search, Markdown export (and
"Open in Word"), `.md`/`.txt` import, and `notes_*` tools so the assistant
can do all of it.

| | |
|---|---|
| Plugin name | `notes` |
| Runtime | `process` (`bin/shiny-plugin-notes`), idle-stopped after 10 minutes |
| Category | `Office` |
| Crate | `shiny-notes-plugin` |
| Tables | `notes`, `notes_attachments`, `notes_fts` (FTS5) |
| Web surface | `web/plugin.js` + `web/markdown.js` + `web/plugin.css` (prefix `notes-*`); widgets `web/widget.js` + `web/widget.css` (prefix `notes-w-`) |
| Status | in the plugin catalogue |

## What it adds

- The `notes_*` tools ([tools.md](tools.md)) and the skill `skills/notes.md`,
  which tells the assistant to use Notes for "write down / remember that /
  prendi nota / segnati che" requests, but not for its own memory of the user.
- The `/api/notes` routes ([routes.md](routes.md)).
- The Notes window ([window.md](window.md)).
- **Desktop widgets** "Note" (one note, the most recent or a chosen one,
  rendered, ticked and written in place) and "Recent notes"
  ([window.md](window.md#widget)).

## Note model

| Field | Meaning |
|---|---|
| `title` | Optional. Without one the first non-empty body line (markdown stripped) is shown (`display_title`). |
| `body` | Markdown, up to 1 MB. |
| `tags` | Derived on every save: the `#hashtags` in the body (outside code) plus `extra_tags`, lowercase. Stored as `" a b "` so one tag is matched with `LIKE '% a %'`. |
| `extra_tags` | Tags set without writing them in the body (`notes_tag`, the `tags` field of the API). |
| `color` | `""` or one of red, orange, yellow, green, teal, blue, purple, pink, gray. |
| `pinned`, `archived` | Flags. Pinning or archiving does not change `updated_at` ("modified" means the content changed). |
| `trashed_at` | Set while the note is in the trash; notes older than 30 days there are removed at load and whenever the list is read. |

Hashtag rule (shared by `src/text.rs` and `web/markdown.js`): `#` followed by
letters, digits, `_` or `-` with at least one letter, at the start of a line or
after a space or punctuation, never after a letter, digit, `/`, `&` or `#`, and
never inside inline code or a fenced block. `# Heading` is not a tag.

Pictures are stored in `notes_attachments` (BLOB, max 20 MB, image types only)
and the body refers to them as `![name](/api/notes/files/<id>)`. They are
removed with the note when it is deleted for good. Export inlines them as
`data:` URLs so the `.md` file is self-contained.

## Search

`notes_fts` is an FTS5 table (`unicode61 remove_diacritics 2`) kept in step by
the store on every write (no triggers). Queries are split into words, each
quoted as a prefix (`"word"*`), so user input can never be FTS syntax; a word
starting with `#` filters by tag. Ranking is `bm25` with the title weighted 8,
tags 4, body 1; the hit passage comes from `snippet()`. The FTS migration is a
file of its own (`002_fts.sql`): on a SQLite without FTS5 only it fails and
search falls back to `LIKE`. At load the index is rebuilt if it does not hold
exactly one row per note.

## Desktop search

Notes takes part in the launcher's search (`search = "titles"` in
`plugin.toml`, see [desktop-search.md](../../../docs/core/desktop-search.md)).
`src/search.rs` turns a note outside the trash into an item: its display
title, its tags as the subtitle, its markdown as the body (kept only when the
user allows contents for Notes) and `{ "note": id }` to open it. The store
sends each change as it is written (create, edit, trash, restore, delete);
the full list answers a rebuild. The window opens a note handed to it from
the launcher (`showNote`, from `plugin:focus` or `window.__pendingPluginFocus`).

## Source layout

```
plugins/notes/
├── plugin.toml
├── skills/notes.md
├── migrations/001_init.sql   notes, notes_attachments
├── migrations/002_fts.sql    notes_fts (FTS5)
├── src/lib.rs, main.rs, plugin.rs
├── src/store.rs              every read/write, shared by routes and tools
├── src/text.rs               hashtags, titles, excerpts, checklists, search terms
├── src/routes.rs, src/tools/mod.rs
└── web/plugin.js, markdown.js, markdown.test.mjs, plugin.css, icon.svg, i18n/
```

## Tests

- `cargo test -p shiny-notes-plugin`: text helpers, the store against a real
  SQLite file with and without FTS5 (ordering, search, tags, trash, purge,
  pictures, export/import round trip, index repair, home files), every tool
  end to end, route/handler wiring, and that the skill names every tool.
- `node plugins/notes/web/markdown.test.mjs`: renderer escaping and link/picture
  safety, inline and block markdown, checklist toggling, editing helpers.
