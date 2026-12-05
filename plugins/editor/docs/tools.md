# Editor: agent tools

Registered in `src/plugin.rs`, implemented in `src/tools/mod.rs`. All paths are
home-relative and go through the same sandbox as the routes. The model-facing
rules live in [`skills/editor.md`](../skills/editor.md).

| Tool | Params | Returns / behaviour |
|---|---|---|
| `editor_open` | `{ path, line?, create? }` | Validates that the file is text, queues it for the window and adds it to recent files. `create: true` makes an empty file first. Returns `{ path, line, created, lines, size }`. The window reacts through `agent:actions`; when it is not mounted the open waits in `editor_pending` until it mounts. |
| `editor_read` | `{ path, start_line?, end_line?, unsaved? }` | Returns `content` with lines prefixed `"{n:>5} \| "`, plus `start_line`, `end_line`, `total_lines`, `truncated`, `unsaved_changes`, `from_unsaved_buffer`. At most 2000 lines or 200k characters per call. `unsaved: true` reads the window's stored draft for that file. |
| `editor_write` | `{ path, content }` | Creates or replaces the file (folders created). An existing file keeps its line endings and encoding. Returns `{ path, created, lines, bytes, mtime, changed, window_had_unsaved_changes }`. |
| `editor_patch` | `{ path, edits: [...], dry_run? }` | Applies edits in order: `{ old, new, all? }`, `{ find, replace, regex?, case_sensitive?, all? }`, `{ start_line, end_line?, text }`, `{ insert_at, text }`. An `old` snippet must occur exactly once unless `all`. Returns `{ path, replacements, changed, lines, preview, dry_run, window_had_unsaved_changes, mtime? }`. |
| `editor_find` | `{ path, query, regex?, case_sensitive?, max? }` | Case-insensitive by default. Returns `{ path, query, total, matches: [{ line, column, text, line_text }] }` (max 100 by default, 500 at most). |
| `editor_list_open` | `{}` | `{ open: [{ path, title, language, dirty, active }], recent: [{ path }] }` from the stored session. |

`changed` is a list of `{ start_line, end_line }` ranges in the new text.

## Window reaction

`web/plugin.js` listens for `agent:actions`:

- `editor_open`: focuses the plugin and opens the file (or the existing tab) at `line`.
- `editor_write` / `editor_patch`: when the file is open and clean, the tab
  reloads and the changed lines flash. When the tab has unsaved changes, the
  external-change banner offers reload or keep instead. When the file is not
  open, it is opened.
