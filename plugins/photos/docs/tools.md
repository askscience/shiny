# Photos: agent tools

Ten tools, in [`src/tools/mod.rs`](../src/tools/mod.rs); the contract the
model reads is [`skills/photos.md`](../skills/photos.md). The filters are
the window's: `text` (or `query`), `from`, `to` (`YYYY`, `YYYY-MM`,
`YYYY-MM-DD`, inclusive), `place`, `album`, `camera`, `kind` (`photo`,
`video`), `favorites`, `view` (`favorites`, `videos`, `recent`, `trash`),
`ids`.

| Tool | Params | Does |
|---|---|---|
| `photos_search` (aliases `photo_search`, `search_photos`) | the filters, `limit?` (1 to 50) | `{ selection, count, span, photos, ids (up to 200) }` |
| `photos_show` (aliases `show_photos`, `photos_open`, `open_photos`) | the filters, `title?`, `viewer?`, `slideshow?` | Opens the window on the result: `{ title, count, view, ids (up to 2000), viewer, slideshow, photos }` |
| `photos_get` | `id` | Everything about one item |
| `photos_albums` (alias `photos_album`) | `action` (`list`, `create`, `add`, `remove`, `rename`, `delete`, `cover`), `album`, `name`, `ids` or the filters | Albums; `create` and `add` take filters instead of ids, never the whole library by accident |
| `photos_favorite` | `ids`, `on?` | Marks or unmarks favourites |
| `photos_trash` | `action` (`trash`, `restore`, `delete`, `empty`), `ids` | Files trash; `delete` and `empty` are permanent |
| `photos_rotate` | `id`, `direction?` (`right`, `left`), `turns?` | Lossless for JPEG |
| `photos_places` | | Places with counts (up to 60), places still to name, cameras |
| `photos_export` | `ids`, `folder` | Copies into a home folder: `{ folder, copied }` |
| `photos_library` | `action` (`status`, `scan`, `add_folder`, `remove_folder`), `folder`, `include_drives`, `online_places` | Library state, folders and settings |

Place names match the names stored from OpenStreetMap in any language the
user types them in only after a forward geocode: when the name is not among
the named places (or some places are still unnamed), the plugin looks the
place up on Nominatim and also matches photos inside its bounding box.

`photos_show` and its aliases bring the window forward (the agent runner
focuses a plugin when the tool name contains `show` or `open`).
