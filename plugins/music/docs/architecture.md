# Music: architecture

A process plugin (`runtime = "process"`, binary `shiny-plugin-music`, stopped
after ten idle minutes). The window plays; the plugin indexes, serves bytes,
remembers and looks things up.

## Data

Per user, in the plugin's database (`migrations/001_init.sql`, `002_opened_files.sql`):

| Table | Holds |
|---|---|
| `music_folders` | The library folders a user chose (none: the defaults) |
| `music_settings` | `online_lookup`, `last_scan`, `folders_custom` |
| `music_tracks` | One row a file: path, size and mtime (for incremental scans), tags, duration, bitrate, cover key, what the lookup found (`mb_*`), play count, last played, `external` (a file opened from outside the library folders) |
| `music_favorites` | Starred tracks |
| `music_plays` | Play history (the newest 2000 a user) |
| `music_playlists`, `music_playlist_items` | Playlists and their ordered tracks |
| `music_lookups` | MusicBrainz answers, so a release or recording is asked once |
| `music_stations` | Radio stations played or starred |

On disk, under the user's home: covers in
`.cache/liteaura-music/covers/<sha256>.<ext>` (embedded art, a `cover.jpg`
style image next to the files, or the Cover Art Archive).

## Scan

`library::scan` walks the folders (hidden entries skipped, symlinked folders
not followed, symlinked files read), compares size and mtime with the index and reads only new or
changed files, in blocking batches of 48 inside one transaction each. Removed
files leave the index. After a scan, `enrich::fill_missing` looks up at most
40 albums or recordings that lack details, one MusicBrainz request a second
(`artwork::musicbrainz_turn`), and stores the answers in `mb_*` columns:
the file's own tags always win in the display, and a file is written only by
`music_write_tags` or `POST /api/music/tags`.

## Opened files

`POST /api/music/open` (and `music_play` / `music_queue` with `path`) goes
through `library::open_paths`: each path is resolved like a library folder
(`paths::resolve_folder`) and must stay in the home, on removable media or in
a library folder, before and after following symlinks. A file already in the
index is returned (re-read when its size or mtime changed); a new one is read
and stored with the scanner's own `upsert`. A file the scan would not index
itself (outside the folders, or under a hidden directory) gets `external = 1`
and `looked_up = 1`: it streams by id, shows up in the queue, recently played,
playlists and favourites, but not in albums, artists, songs, genres, folders,
search or the counts, and it is never looked up online on its own. A scan
keeps external rows while their file exists, drops them once it is gone, and
turns them into library tracks when their folder joins the library;
changing the folders leaves them alone.

## Playback

The window owns two `<audio>` elements: one plays, the other preloads the next
track twenty seconds before the end and takes over at `ended`. Tracks stream
from `/api/music/stream/:id` (HTTP ranges, so the browser seeks), stations
from their own URL. The window reports its state to `POST /api/music/state`
(kept in memory for six hours) so `music_now_playing` and `music_control`
know what plays, and fires `music:nowplaying` for the desktop.

## Radio

`radio_browser.rs` is the Radio Browser client (the same for the window's grid
and the assistant's search); `radio_routes.rs` adds the ICY title reader (with
the SSRF guard), the artwork lookup and the user's station lists.

## Replacing radio

`plugin.toml` says `replaces = ["radio"]`; the host side is described in
[process plugins](../../../docs/plugins/process-plugins.md#replacing-a-plugin).
