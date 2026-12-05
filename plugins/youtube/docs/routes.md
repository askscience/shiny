# YouTube — REST routes

All routes are `auth` and registered in [`src/plugin.rs`](../src/plugin.rs).

| Method | Path | Query | Purpose |
|---|---|---|---|
| `GET` | `/api/youtube/search` | `?q=&limit=` | Search results. |
| `GET` | `/api/youtube/suggest` | `?video_id=&title=&channel=&query=&limit=` | Recommendations. |
| `GET` | `/api/youtube/categories` | — | The user's topic chips. |
| `GET` | `/api/youtube/home` | — | Homepage shelves ("For you" per category). |

Responses use `{ "success": true, "data": … }`. The home profile is derived
from searches/watches.

## Library (src/library.rs)

Per user, in the plugin database. A `video` body is
`{ video_id, title?, channel?, duration?, thumbnail? }`; list entries carry
their own row `id` plus the video fields.

| Method | Path | Body / query | Returns |
|---|---|---|---|
| `GET` | `/api/youtube/history` | `?limit=` (default 100) | `{ history }`, newest first |
| `POST` | `/api/youtube/history` | `{ video }` | `{ entry }` (a replay moves to the top; 500 kept) |
| `POST` | `/api/youtube/history/remove` | `{ id }` | `{ removed }` |
| `POST` | `/api/youtube/history/clear` | | `{ cleared }` |
| `GET` | `/api/youtube/queue` | | `{ queue }` |
| `POST` | `/api/youtube/queue/add` | `{ video, next? }` | `{ queue }` (`next` puts it first) |
| `POST` | `/api/youtube/queue/next` | | `{ next, queue }` (pops the first) |
| `POST` | `/api/youtube/queue/remove` | `{ id }` | `{ queue }` |
| `POST` | `/api/youtube/queue/clear` | | `{ queue: [] }` |
| `GET` | `/api/youtube/playlists` | | `{ playlists }` with `count` and a `thumbnail` |
| `POST` | `/api/youtube/playlists` | `{ name }` | `{ playlist }` |
| `POST` | `/api/youtube/playlists/rename` | `{ id, name }` | `{ playlist }` |
| `POST` | `/api/youtube/playlists/delete` | `{ id }` | `{ deleted }` |
| `GET` | `/api/youtube/playlists/items` | `?id=` | `{ playlist, items }` |
| `POST` | `/api/youtube/playlists/add` | `{ id, video }` | `{ items }` (no duplicates) |
| `POST` | `/api/youtube/playlists/remove` | `{ id, item_id }` | `{ items }` |
| `POST` | `/api/youtube/playlists/play` | `{ id }` | `{ playlist, next, queue }` (the playlist replaces the queue) |
