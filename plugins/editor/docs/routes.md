# Editor: routes

All routes are per user (`user_id`) and resolve paths inside the user's home.
Paths in requests and responses are home-relative. JSON bodies are read with a
48 MB limit.

| Method | Path | Params / body | Returns |
|---|---|---|---|
| GET | `/api/editor/file` | `?path=...&track=1` | `{ path, name, content, eol, encoding, mtime, size }`. `track=1` adds the file to recent files. Errors: not found, outside the home, binary, too large. |
| PUT | `/api/editor/file` | `{ path, content, eol?, encoding?, base_mtime?, overwrite?, previous_path?, create_dirs? }` | `{ path, name, mtime, size, encoding, eol, created }`, or `{ conflict: "changed" \| "exists", path, mtime }` with status 200 when the file changed on disk since `base_mtime` (or exists and no `base_mtime` was given) and `overwrite` is false. `previous_path` (save as) renames the recent entry. |
| POST | `/api/editor/stat` | `{ paths: [...] }` (up to 64) | `{ files: [{ path, exists, mtime?, size? }] }`, used by the window to detect external changes. |
| GET | `/api/editor/recent` | | `{ recent: [{ path, opened_at }] }` (newest first, 30 kept) |
| DELETE | `/api/editor/recent` | `?path=...` (omit to clear all) | `{ removed }` |
| GET | `/api/editor/session` | | `{ tabs: [{ tab_id, position, path, title, language, dirty, base_mtime, cursor, active, eol, encoding, draft }] }` |
| PUT | `/api/editor/session` | `{ tabs: [...], active? }` | `{ saved }`. Replaces the stored tabs. A dirty tab sent without `draft` keeps its stored draft; drafts above 8 MB are not stored. |
| GET | `/api/editor/pending` | | `{ open: [{ path, line }] }`. Drains the files queued by `editor_open` while the window was not mounted (entries older than a day are dropped). |
