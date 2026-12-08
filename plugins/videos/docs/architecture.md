# Videos: architecture

A process plugin (`src/main.rs` runs `VideosPlugin` through the SDK, stopped
after 15 idle minutes) with its own tables, routes, tools and window.

## Modules

| Module | Role |
|---|---|
| `plugin.rs` | The plugin: skill, routes, tools, desktop search. |
| `paths.rs` | The user's home, the default folders (XDG and `~/Videos`), which folders are allowed, the cache directories under `~/.cache/liteaura-videos`. |
| `media.rs` | Video and subtitle extensions, MIME types, names to titles/shows/episodes, ffprobe and the thumbnail, the playback plan. |
| `library.rs` | The index: the scan (walk, plan, probe four files at a time), listings and views, shows and the next episode, folders, search, progress and watched marks. |
| `convert.rs` | Copies the engine can play: ffmpeg jobs (one at a time) with progress, the cache and its 20 GB limit. |
| `stream.rs` | Ranged file responses. |
| `store.rs` | Lists and Watch later. |
| `state.rs` | What plays, as the window reports it. |
| `search.rs` | Lists and shows for the desktop search. |
| `discover/` | The four sources (`archive.rs`, `peertube.rs`, `commons.rs`, `nasa.rs`) behind one `browse`/`detail`, a short answer cache, and `resolve`, which stores a chosen video as a row. |
| `routes.rs`, `discover_routes.rs` | The REST routes. |
| `tools/` | The agent tools. |

## Tables (`migrations/001_init.sql`)

- `videos_folders`, `videos_settings`: the user's folders and settings.
- `videos_items`: one row per video, a file or a Discover video
  (`source`, `source_id`, `remote_url`, licence and page fields); file rows
  keep the probe (`duration_ms`, size, container, codecs, `subs` as JSON),
  the parsed name (title, show, season, episode, year) and watching
  (`position_ms`, `watched`, `play_count`, `last_played`). `external = 1`
  marks rows outside the library views (Files, Discover).
- `videos_favorites`.
- `videos_lists` (`kind` `later` or `user`) and `videos_list_items`.

## Formats and conversion

`media::plan` decides per file: `direct` when the container and both codecs
play in the engine (QtWebEngine: H.264, VP8, VP9, AV1; AAC, MP3, Opus,
Vorbis; MP4 and WebM), `remux` when only the container is wrong (`-c:v copy`,
audio copied when MP4 takes it, else AAC), `convert` otherwise (libx264
veryfast CRF 21, AAC 192k). Output goes to `<id>-<mtime>.mp4.part` with
`+faststart` and is renamed when done, so a changed file gets a new copy.
Progress comes from ffmpeg's `-progress` against the known duration.

## Discover

Each source turns its API into `DVideo` pages: Internet Archive advanced
search and item metadata (the H.264 MP4 derivative), Sepia Search and the
instance API for PeerTube (web videos, else HLS fragments, up to 1080p),
the Commons API (`filetype:video`, VP9 WebM transcodes), and the NASA images
API with its asset list (large, medium or mobile MP4 and SRT captions). Only
HTTPS URLs are kept. The window plays the source's URL directly; the plugin
never proxies the video.
