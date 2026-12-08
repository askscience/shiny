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

Discover sources are `archive`, `peertube`, `commons`, `nasa`, `ted`
(views `latest`, `science`, `society`, `education`, `arts`, `kids`,
`music`, `news`, `teded`) and `podcast` (view `latest`: the newest episodes
of the starter shows). A Discover video is `{ id, source, source_id, kind,
title, author, year, duration_s, artwork, description, license,
license_url, page_url, stream_url, captions_url, published?, show?,
attribution? }`; `kind` is `video` (a `<video>` plays `stream_url`) or
`youtube`. `resolve` also takes `youtube:<id>` and `podcast:` ids.

A stored row of a YouTube video has `kind: "youtube"` and `embed_url`
(every other row `kind: "video"`): it plays in YouTube's embed player.

Example TED video:

```json
{ "id": "ted:166820", "source": "ted", "kind": "video", "title": "\"Say What!\" / \"Nervous\"",
  "author": "Tolliver", "attribution": "TED", "year": 2023, "published": 1691765326, "duration_s": 380,
  "artwork": "https://pi.tedcdn.com/...jpg", "license": "CC BY-NC-ND 4.0",
  "license_url": "https://creativecommons.org/licenses/by-nc-nd/4.0/",
  "page_url": "https://www.ted.com/talks/tolliver_say_what_nervous", "show": "TED Talks Music",
  "stream_url": "https://download.ted.com/products/166820.mp4?apikey=172BB350-0009" }
```

## YouTube

Keyless (the public results page and `oembed`), played in the embed player.
An item is:

```json
{ "id": "youtube:z-Xl9tGqH14", "source": "youtube", "kind": "youtube", "video_id": "z-Xl9tGqH14",
  "title": "Beginner Blender Tutorial (2026)", "channel": "Blender Guru", "author": "Blender Guru",
  "duration": "4:19:10", "duration_s": 15550, "thumbnail": "https://i.ytimg.com/vi/z-Xl9tGqH14/hq720.jpg?...",
  "embed_url": "https://www.youtube.com/embed/z-Xl9tGqH14", "page_url": "https://www.youtube.com/watch?v=z-Xl9tGqH14" }
```

| Route | What |
|---|---|
| `GET /youtube/search` | `q`, `limit?` (20, at most 40) → `{ query, results, count }`. The search counts as a topic signal. |
| `GET /youtube/home` | `per_topic?` (12), `max_topics?` (8) → `{ chips: [{ name, score, count }], sections: [{ topic, kind, videos }], recent: [{ id, video_id, title, channel }], count }`. Sections: `because` (up next for the last watch), then one `topic` shelf per chip; `trending` for a user with no signals. |
| `GET /youtube/topic` | `name`, `limit?` → `{ topic, results, count }`: one chip's videos, ranked. Records nothing. |
| `GET /youtube/suggest` | `video` (an id or `youtube:<id>`), `title?`, `channel?`, `limit?` → `{ results, count, based_on: { video_id, title, channel } }`. Without a seed: the last watch, the strongest topic, then trending. The seed counts as a watch. |
| `POST /youtube/watched` | `{ video_id, title?, channel?, duration?, thumbnail? }`: the ranker learns the watch and the video becomes the user's row, played now (`oembed` fills a missing title) → `{ video }` (a row, with `kind: "youtube"` and `embed_url`). |
| `POST /youtube/forget` | Clears what the ranker learnt (rows stay). |

## Video podcasts

Shows come from the iTunes Search API, episodes from the feeds; only video
episodes are kept. A show is `{ id, feed_url, title, author, artwork,
description, genre, page_url, license, latest_at, episode_count,
episodes? }`; an episode is a Discover video:

```json
{ "id": "podcast:75fc6f8a4ca67559/89f3524d45cfe603", "source": "podcast", "kind": "video",
  "title": "tagesschau 20:00 Uhr, 07.12.2026", "author": "tagesschau", "show": "tagesschau",
  "published": 1796670000, "year": 2026, "duration_s": 997, "artwork": "https://images.tagesschau.de/...",
  "page_url": "https://www.tagesschau.de/tagesschau_20_uhr/video-1696990.html",
  "stream_url": "https://tagesschau-progressive.ard-mcdn.de/video/2026/1207/TV-20261207-2021-5100.webxl.h264.mp4",
  "license": "", "license_url": "" }
```

| Route | What |
|---|---|
| `GET /podcasts/featured` | `episodes?` (3) → `{ shows, count }`: the starter shows, most recently updated first. |
| `GET /podcasts/search` | `q`, `limit?` (20) → `{ query, shows, count }`: iTunes results for `q` and `q video` whose feeds carry video. |
| `GET /podcasts/show` | `url` (a feed) or `id` (a show seen before), `limit?` (50) → `{ show, subscribed }`, episodes newest first. |
| `GET /podcasts/subscriptions` | `episodes?` (3), `limit?` (30) → `{ shows, latest, count }`: the user's shows and their newest episodes together. |
| `POST /podcasts/subscribe` | `{ url }` or `{ id }`: follows a video feed (400 for a feed without video) → `{ show, subscribed }`. |
| `POST /podcasts/unsubscribe` | `{ id }` or `{ url }` → `{ removed }`. |
