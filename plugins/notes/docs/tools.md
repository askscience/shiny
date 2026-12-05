# Notes: agent tools

Defined in [`src/tools/mod.rs`](../src/tools/mod.rs); the model reads
[`skills/notes.md`](../skills/notes.md). Every tool goes through the same
store as the window. `note_id` accepts the id or the note's exact title
(case-insensitive; a note outside the trash, most recently changed, wins).

| Tool | Params | Does |
|---|---|---|
| `notes_create` | `{ body, title?, tags?, pinned?, color? }` | New note; returns `note_id`, `title`, `tags`. |
| `notes_list` | `{ view?, tag?, limit? }` | Notes of a view (default `notes`, 50), pinned first then by last change, with `excerpt` and checklist progress. |
| `notes_search` | `{ query, view?, tag?, limit? }` | Full-text search (default view `all`); each result has `match`. |
| `notes_read` | `{ note_id }` | The full markdown body and metadata. |
| `notes_update` | `{ note_id, body?, mode?: replace\|append\|prepend, title?, color? }` | Changes a note; refused for a note in the trash. |
| `notes_check` | `{ note_id, item, done? }` | Ticks/unticks a checklist item by text or 1-based number (toggles without `done`). |
| `notes_tag` | `{ note_id, add?, remove? }` | Adds/removes tags; a removed `#tag` in the body loses its `#`. |
| `notes_pin` | `{ note_id, pinned? }` | Pin (default) or unpin. |
| `notes_archive` | `{ note_id, archived? }` | Archive (default) or bring back. |
| `notes_delete` | `{ note_id, permanent?, confirm? }` | To the trash; `permanent:true` + `confirm:true` deletes for good. |
| `notes_restore` | `{ note_id }` | Out of the trash. |
| `notes_empty_trash` | `{ confirm: true }` | Deletes every trashed note. |
| `notes_tags` | `{}` | Tags with their note counts. |
| `notes_export` | `{ note_id, folder? }` | Writes `<title>.md` (pictures inlined) into the home (`Documents` by default, never overwriting); returns `path`. Word opens it. |
| `notes_import` | `{ path }` | Makes a note from a home-relative `.md`/`.txt` file (2 MB max). |

The home is the caller's OS home when the account is bound to one, else the
virtual `~/.shiny/home/<id>` the Files plugin serves. Every tool has a
translatable status line (`step_ui`, keys `plugin.notes.steps.*`).

The window listens to `agent:actions`: after a `notes_*` tool it reloads and
opens the note the assistant touched (switching to the archive or trash view
when that is where the note is). If the open note has unsaved edits it keeps
them and says so.
