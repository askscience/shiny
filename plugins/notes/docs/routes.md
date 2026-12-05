# Notes: REST routes

All routes need a signed-in user (`auth`) and only ever see that user's notes.
Registered in [`src/plugin.rs`](../src/plugin.rs), handled in
[`src/routes.rs`](../src/routes.rs). JSON answers use `{ "success": true, "data": … }`.

| Method | Path | Body / query | Answer |
|---|---|---|---|
| `GET` | `/api/notes` | `?view=notes\|pinned\|archive\|trash\|all&tag=&q=&limit=` | `{ notes, count, view, counts: { notes, archive, trash }, search: "fts"\|"like" }`. Rows are summaries (no body): `note_id`, `title`, `display_title`, `excerpt`, `tags`, `color`, `pinned`, `archived`, `trashed`, `trashed_at`, `checklist { done, total }`, `has_images`, `created_at`, `updated_at`, and while searching `snippet` (hits between `\u0002` and `\u0003`). Also purges trash older than 30 days. |
| `POST` | `/api/notes` | `{ title?, body?, tags?, color?, pinned? }` | The new note (full). |
| `GET` | `/api/notes/tags` | | `{ tags: [{ tag, count }] }` over notes outside the trash. |
| `POST` | `/api/notes/import` | `{ name, text }` (`.md`, `.markdown`, `.txt`) | The new note. A leading `# Heading` becomes the title, else the file name. |
| `POST` | `/api/notes/empty-trash` | | `{ deleted }`. |
| `GET` | `/api/notes/files/:id` | | The stored picture's bytes (`Cache-Control: immutable`). |
| `GET` | `/api/notes/:id` | | The full note (summary fields plus `body`, `extra_tags`). |
| `PUT` | `/api/notes/:id` | `{ title?, body?, tags?, color?, pinned?, archived? }` | The note. Only given fields change; `tags` replaces `extra_tags`. |
| `DELETE` | `/api/notes/:id` | `?permanent=1` | Moves to the trash (answer: the summary), or deletes for good with its pictures (`{ note_id, deleted: true }`). |
| `POST` | `/api/notes/:id/restore` | | The note, out of the trash. |
| `GET` | `/api/notes/:id/export` | | `text/markdown` attachment: title heading, body, extra tags as a `#tag` line, pictures inlined as `data:` URLs. `x-notes-filename` carries the percent-encoded file name. |
| `POST` | `/api/notes/:id/attachments` | raw image bytes; `Content-Type`, `X-File-Name` (percent-encoded) | `{ attachment_id, url, name, mime, size }`. Images only (png, jpeg, gif, webp, bmp, avif), 20 MB max. |

Path parameters arrive through the `x-shiny-path-params` header (see
[runtime & ABI](../../../docs/plugins/runtime-abi.md)).
