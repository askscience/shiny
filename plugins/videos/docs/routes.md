# Videos: REST routes

All under `/api/videos`, for the signed-in user. Routes answer
`{ success, data }` except the byte routes (stream, thumb, subtitles).

## Library

| Route | What |
|---|---|
| `GET /library` | `{ summary, scan, last_scan, library, ffmpeg }`: counts, the scan's state, the folders, whether ffmpeg is installed. |
| `POST /library/scan` | `{ full? }`: starts a scan (only new or changed files unless `full`). |
| `GET /library/folders` | `{ folders: [{ path, display, exists }], custom }`. |
| `PUT /library/folders` | `{ folders: [...] }`: sets the folders (an empty list goes back to the defaults) and scans. |
| `GET /videos` | `q`, `view` (`all`, `continue`, `recent`, `films`, `unwatched`, `favorites`, `added`), `show`, `season`, `folder`, `ids` (comma separated, kept in order), `limit`, `offset`. |
| `GET /videos/:id` | One video; with `prepare` when it needs a copy. |
| `GET /shows` | `q?`: shows with episode and season counts, watched count, a thumbnail and `next_id`. |
| `GET /show?name=` | `{ name, seasons, next_id, episodes }`. |
| `GET /folders?path=` | A folder's sub-folders and videos; the library roots without `path`. |
| `GET /search?q=` | `{ videos, shows }`. |
| `POST /open` | `{ paths }` (home-relative files or folders): rows for files from Files, indexed on their own when outside the library. |

A video is `{ id, title, show, season, episode, year, duration_ms, width,
height, resume_ms, watched, favorite, play_count, last_played, ext, vcodec,
acodec, subs, source, author, description, license, license_url, page_url,
stream_url, thumb_url, plan, display_folder?, sidecars? }`. `plan` is
`direct`, `remux` or `convert`.

## Bytes

| Route | What |
|---|---|
| `GET /stream/:id` | A file with HTTP ranges (4 MB chunks); its converted copy once made, else `409 { plan, prepare }`; a Discover video redirects (302) to the source. |
| `GET /prepare/:id` | The copy's state: `{ plan, prepare: { state, kind, progress, error } }`, `state` one of `none`, `queued`, `running`, `done`, `failed`, `cancelled`. |
| `POST /prepare/:id` | Starts the copy (one ffmpeg at a time). |
| `DELETE /prepare/:id` | Stops it. |
| `GET /thumb/:id` | A JPEG made by ffmpeg on first use (two at a time), cached; a Discover video redirects to its artwork. |
| `GET /subtitles/:id` | `file=` (a subtitle file beside the video) or `track=` (an embedded text track); a Discover video's captions without either. Always WebVTT. |

## Watching and lists

| Route | What |
|---|---|
| `POST /progress` | `{ id, position_s, duration_s }`; at 92% the video is watched, its position goes back to 0 and it leaves Watch later. |
| `POST /played` | `{ id }`: one more play, now as the last played. |
| `POST /watched` | `{ ids, watched }`. |
| `POST /favorites` | `{ ids, favorite }`. |
| `GET /lists` | Watch later first, then the user's lists, each with a count and thumbnail. |
| `POST /lists` | `{ name, video_ids? }`. |
| `GET /lists/:id` | `{ id, name, kind, videos }`. |
| `PUT /lists/:id` | `{ name }` renames; `{ from, to }` moves a video. |
| `DELETE /lists/:id` | Deletes a list (Watch later is only emptied). |
| `POST /lists/:id/videos` | `{ video_ids }`. |
| `POST /lists/:id/remove` | `{ positions }` or `{ video_id }`. |
| `POST /later` | `{ video_ids }`: adds to Watch later. |
| `GET /state`, `POST /state` | What the window is playing (it reports; the assistant reads). |

## Discover

| Route | What |
|---|---|
| `GET /discover/sources` | `{ sources: [{ id, name, views }] }`. |
| `GET /discover/browse` | `source`, `view`, `q`, `limit`, `offset` → `{ source, view, videos, has_more }`. |
| `POST /discover/resolve` | `{ ids }` → `{ videos, failed }`: finds each video's stream and stores it as a row. |
