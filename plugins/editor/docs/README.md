# Editor

A plain text and code editor for LiteAura. Process plugin (`runtime = "process"`),
crate `shiny-editor-plugin`, no build step for the web side.

- **Files**: opens any text file in the user's home (the virtual home
  `~/.shiny/home/<id>`, or the bound OS home). Paths are canonicalized and
  anything outside the home is refused (`src/fsx.rs`). UTF-8, UTF-8 with BOM and
  Latin-1 are read; line endings are normalized to LF in the buffer and written
  back as they were (LF or CRLF). Binary files (NUL bytes, UTF-16) are refused;
  the cap is 16 MB. Saves are atomic (temp file plus rename, permissions kept).
- **Window**: tabs, line numbers, syntax highlighting for JS/TS, Rust, Python,
  JSON, HTML, CSS, Markdown, shell, TOML, YAML, SQL, C/C++, Java, Go, XML and diff,
  current line, bracket matching, auto-indent, Tab and Shift+Tab, comment toggle,
  find and replace (case, whole word, regex), go to line, word wrap, font size,
  Markdown preview split, recent files, unsaved-changes guard, external change
  detection, phone layout. See [window.md](window.md).
- **Large files**: only the visible rows are rendered; above 4000 lines or 250k
  characters the textarea holds a window of 1200 lines around the caret and the
  view keeps its own undo history (see window.md, "Large files").
- **Session**: open tabs, cursors and unsaved drafts are stored per user, so a
  reload or another device restores them.
- **AI tools**: `editor_open`, `editor_read`, `editor_write`, `editor_patch`,
  `editor_find`, `editor_list_open`. See [tools.md](tools.md) and
  [`skills/editor.md`](../skills/editor.md).
- **Desktop widget** "Recent files": the files opened last, a tap opens one,
  + opens a new tab; at 4x4 the first lines of the latest
  ([window.md](window.md#widget)).
- **Routes**: [routes.md](routes.md).

## Layout of the source

| File | Role |
|---|---|
| `src/fsx.rs` | Home sandbox, decoding/encoding, atomic writes |
| `src/edits.rs` | Patch engine used by `editor_patch` (exact, find/replace, line ranges, insert) and `editor_find` |
| `src/store.rs` | Recent files, session tabs and drafts, the pending-open queue |
| `src/routes.rs` | HTTP routes for the window |
| `src/tools/mod.rs` | AI tools |
| `migrations/001_init.sql` | `editor_recent`, `editor_tabs`, `editor_pending` |
| `web/core.js` | Pure logic: languages, tokenizer, editing helpers, search |
| `web/view.js` | The editing surface (textarea over a highlighted, virtualized row layer) |
| `web/plugin.js` | The window: tabs, toolbar, find bar, preview, session, tools reactions |

## Tests

- `cargo test -p shiny-editor-plugin` (sandbox, decoding, patch engine, store).
- `node plugins/editor/web/core.test.mjs` (tokenizer, editing helpers, search).

## Opening from Files

The window registers `onOpenFromFiles('editor', ...)`. For Files to route text
files here, core must map the text extensions (see `TEXT_EXTENSIONS` in
`web/core.js`) to `editor` in `FILE_OPENERS` (`web/js/files.js`) and the
launcher's `openerOf`. That mapping is a core change and is not part of this plugin.
