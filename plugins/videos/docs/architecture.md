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
| `discover/` | The sources (`archive.rs`, `peertube.rs`, `commons.rs`, `nasa.rs`, `ted.rs`, `podcast.rs`, `youtube.rs`) behind one `browse`/`detail`, a short answer cache, and `resolve`, which stores a chosen video as a row. `feed.rs` reads RSS for TED and the podcasts; `youtube_suggest.rs` is the YouTube ranker. |
| `routes.rs`, `discover_routes.rs`, `youtube_routes.rs`, `podcast_routes.rs` | The REST routes. |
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

`migrations/002_youtube_podcasts.sql`:

- `videos_youtube_signals`: each YouTube watch and search (`kind` `watch` or
  `search`), the newest 500 per user, replayed into the ranker's model the
  first time a user is seen after a restart.
- `videos_podcast_subs`: the podcasts each user follows (feed key, URL,
  title, author, artwork).
- `videos_podcast_feeds`: feed key to URL for every podcast opened, shared,
  so an episode id resolves after a restart.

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

TED comes from TED's own video podcast feeds (one per topic, plus TED-Ed),
read with `feed.rs`: MP4 talks on `download.ted.com`, CC BY-NC-ND 4.0,
credited to the speaker and TED. TED's general feeds now redirect to the
audio-only TED Talks Daily and the topic feeds stopped growing in 2023, so
`latest` is the newest talks they hold, not this week's.

Video podcasts: the iTunes Search API finds shows by name (for `q` and
`q video`); the first 192 KB of each feed tells video from audio
(`podcast:medium` video or film, or most enclosures `video/*` or
`.mp4`/`.m4v`/`.mov`), remembered for 12 hours. Feeds are read up to 12 MB,
cached for 30 minutes, and only fetched from public hosts (every redirect
too). An episode plays from its enclosure; `http://` art and media are
asked for over `https://`. A starter list of active video podcasts
(`podcast::STARTERS`: TWiT shows, Democracy Now!, tagesschau, c't uplink,
UCTV Science, DW Video-Thema) fills the home and the `latest` view.

## YouTube

Ported from the YouTube plugin (`youtube_client.rs`, `suggest.rs`), which
stays installed for now. Search scrapes the results page's `ytInitialData`
(browser User-Agent, 5 s connect and 20 s total timeouts, results cached
ten minutes, at most 512 searches). One video's details come from
`oembed`. Playback is the embed iframe; a stored row keeps the embed URL in
`remote_url` and gets `kind: "youtube"` and `embed_url` in its JSON.

The ranker is content based: keywords of the seed's title and channel make
one or two searches, candidates are scored on keyword overlap, same
channel, overlap with recent watches, YouTube's own order and a penalty for
clips under a minute; the seed and watched videos are left out. Topic chips
come from the user's searches (a short query stays one phrase) and watches
(channel, recurring title keywords), weighted by recency, fragments folded
into their topic, at most 20. The home is one ranked shelf per chip (five
searches at a time), led by "up next" for the last watch; trending for a
user with no signals.

The YouTube plugin kept this model in memory only. Here every watch and
search also lands in `videos_youtube_signals`. The first time a user is
loaded, the YouTube plugin's watch history (`youtube_history`, up to 300
rows, with their times) is copied in once: every plugin opens the host's
one database (`DATABASE_URL`), so its table is readable, and it is only
read (`videos_settings.youtube_import` records the count and stops a second
import). Its queue and playlists are not imported.
