# Photos: REST routes

All routes are under `/api/photos`, need a session and act on the calling
user's library. Ids are numbers; `ids` accepts an array or a comma list.

## Library

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/library` | | `{ summary, scan, last_scan, places_pending, naming_places, library, decoders }`; starts a scan when the last one is older than 15 minutes |
| POST | `/library/scan` | `{ full?: bool }` | `{ started, scan }`; `full` reads every file again |
| GET | `/library/folders` | | Folders (default, added, drives) and the settings `include_drives`, `online_places` |
| POST | `/library/folders` | `{ add?, remove?, include_drives?, online_places? }` | The folders again; adding a folder or turning drives on rescans |

## Items

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/items` | `view` (`all`, `favorites`, `videos`, `recent`, `trash`), `album_id`, `album`, `ids`, `q`, `from`, `to` (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`), `day` (`MM-DD`: taken on this day of any year; with `to` for past years only), `place`, `place_key` (cells joined with `;`), `camera`, `favorites`, `kind` (`photo`, `video`), `limit` | `{ count, items }`, compact rows `[id, taken_ts, kind 0/1, favourite 0/1, seconds, version]` |
| GET | `/items/:id` | | Everything about one item: dates, place, camera, exposure, size, `home_path`, `can_edit`, `can_rotate`, `thumb_url`, `display_url`, `file_url`, albums |
| GET | `/thumb/:id` | `size` (snapped to 256, 512, 1024, 2048) | `image/jpeg`; 404 when no decoder can read the file |
| GET | `/file/:id` | `download=1` | The original file, with `Range` support |

## Edits

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/favorite` | `{ ids, on? }` | `{ changed, favorite }` |
| POST | `/rotate` | `{ id, turns }` (quarter turns, negative to the left) | `{ result, item }` |
| POST | `/trash` | `{ ids }` | `{ trashed }` (moved to `~/.Trash`) |
| POST | `/restore` | `{ ids }` | `{ restored, paths }` |
| POST | `/delete` | `{ ids }` | `{ deleted }` (trashed items only, permanent) |
| POST | `/trash/empty` | | `{ deleted }` |

## Places and cameras

| Method | Path | Returns |
|---|---|---|
| GET | `/places` | `{ points: [[id, lat, lon]], places: [{ name, country, count, latest, lat, lon, cover_id, keys }] }` |
| GET | `/cameras` | `{ cameras: [{ name, count }] }` |

## Albums

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/albums` | | `{ albums: [{ id, name, count, cover_id, ... }] }` |
| POST | `/albums` | `{ name, ids? }` | `{ album_id, added }` |
| PUT | `/albums/:id` | `{ name?, cover_id? }` | `{ album_id }` |
| DELETE | `/albums/:id` | | `{ album_id, deleted }` (photos stay) |
| POST | `/albums/:id/add` | `{ ids }` | `{ album_id, added }` |
| POST | `/albums/:id/remove` | `{ ids }` | `{ album_id, removed }` |

## Export

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/export` | `{ ids, folder? }` | Without `folder`: a zip (`application/zip`, up to 512 MB). With `folder` (`~/Desktop/Rome`): `{ folder, copied }` |
