# music: your music library and internet radio

> Part of the Shiny plugin set · [Plugins overview](../../../docs/plugins/README.md)

`music` is one player for two things: the user's own music files (a library
indexed from `~/Music` and any folders they add) and internet radio through the
public **Radio Browser** directory. It replaces the `radio` plugin: every radio
feature is still here, in the window's Radio section and as `music_radio_*`
tools.

| | |
|---|---|
| **Category** | `Media` |
| **Version** | `0.1.0` (unpublished: `publish = false`) |
| **Runtime** | `process` (`shiny-plugin-music`) |
| **Rust crate** | `shiny-music-plugin` |
| **Replaces** | `radio` (`replaces = ["radio"]`) |
| **Agent tools** | 18, see [tools.md](./tools.md) |
| **REST routes** | 35 under `/api/music`, see [routes.md](./routes.md) |
| **Window surface** | yes, see [window.md](./window.md) |
| **Database tables** | 9, see [architecture.md](./architecture.md) |
| **Dependencies** | `shiny-plugin-sdk`, `lofty` (tags), `reqwest` (rustls), `axum`, `tokio`, `futures`, `sha2`, `hex`, `serde`, `uuid` |

## What it does

- **Library.** Scans the music folders (default: the XDG music directory and
  `~/Music`; the user can set several, in the home or under `/media`, `/mnt`),
  incrementally: only new or changed files are read again. Tags come from the
  files through `lofty` (ID3v1/v2, Vorbis comments, FLAC, MP4, Opus, WAV),
  with embedded covers, durations and bitrates. A file without tags gets a
  title and artist guessed from its name.
- **Online details.** Missing titles, albums, years and covers are looked up
  on MusicBrainz and the Cover Art Archive after a scan (rate limited to one
  request a second, with the User-Agent MusicBrainz asks for; answers and
  covers are cached on disk). What is found is shown next to the file's own
  tags and never written into a file unless the user asks
  (`music_write_tags`, or "Save found tags to the file" in the window).
  The user can turn lookups off.
- **Browsing.** Albums (cover grid), artists, songs, genres, folders,
  playlists, favourites and recently played, plus search over titles,
  artists and albums.
- **Playback.** Play, pause, seek, next, previous, shuffle, repeat (all, one),
  volume, mute and a queue (play next, add to the queue, reorder, remove).
  The next track is preloaded so albums run on without a gap. Media keys and
  the OS media controls work through `mediaSession`. Audio is served by track
  id with HTTP ranges, so seeking works on large files.
- **Opens files from Files.** Double-clicking an mp3, flac, ogg, opus, m4a,
  aac or wav file in Files plays it at once and the queue carries on after
  it. A file outside the music folders is indexed on its own and kept out of
  the library views.
- **Playlists, favourites, history.** Create, rename, add, remove, reorder and
  delete playlists; star tracks; every play counts (after 30 seconds or half
  the track) and joins the recently played list.
- **Radio.** Search stations, play them, favourite stations and the stations
  played lately, with ICY track titles and cover art for the song on air.
- **Now playing.** The window reports what plays to `POST /api/music/state`
  (the assistant reads it through `music_now_playing`) and as the
  `music:nowplaying` window event the desktop can show.

## Files

| Path | What |
|---|---|
| `plugin.toml` | Installer manifest (`replaces = ["radio"]`) |
| `migrations/001_init.sql`, `migrations/002_opened_files.sql` | The plugin's tables (002 adds the `external` flag for opened files) |
| `src/plugin.rs` | Manifest, persona, skill, routes and tools |
| `src/paths.rs` | Home, cache and library folder rules |
| `src/tags.rs` | Tag reading and writing (`lofty`), file name guesses, test fixtures |
| `src/library.rs` | Scan, index queries, browse and search |
| `src/enrich.rs` | MusicBrainz and Cover Art Archive lookups for missing details |
| `src/artwork.rs` | MusicBrainz client, rate limit, User-Agent |
| `src/covers.rs` | Cover cache on disk |
| `src/stream.rs` | Range requests for audio |
| `src/store.rs` | Favourites, plays, playlists, radio stations |
| `src/state.rs` | The window's now-playing report |
| `src/routes.rs`, `src/radio_routes.rs` | REST routes |
| `src/radio_browser.rs` | Radio Browser client |
| `src/tools/` | Agent tools (`library.rs`, `radio.rs`) |
| `skills/music.md` | The assistant's skill |
| `web/plugin.js`, `web/plugin.css` | The window |
| `web/i18n/*.json` | Window strings in every language |

## Tests

```sh
cargo test -p shiny-music-plugin
node --experimental-vm-modules plugins/music/web/plugin.smoke.mjs
```

The Rust tests build MP3, FLAC and WAV fixtures in a temporary folder (no
audio files in the repository) and cover tag reading and writing, the
incremental scan, opening files from outside the library, range responses,
playlists, lookups and the tool selections.
The smoke test drives the real window against a DOM shim: agent actions,
duplicate delivery, old Radio cards, a file opened from Files (plays now, the
queue carries on) and the carry-over of the Radio window's last station.

## Replacing radio

The `radio` plugin had no tables: its only state was the last station picked
by hand, in the browser's `localStorage` (`radio.now_playing`). The Music
window copies that station once (`music.radioMigrated` marks it done) and
drops the old key when Radio is no longer active.

Servers that understand `replaces` (see
[process plugins](../../../docs/plugins/process-plugins.md#replacing-a-plugin))
install `music` where `radio` is installed, carry each user's activation over
and uninstall `radio`. Older servers ignore the field and keep `radio`, whose
catalogue entry stays for them.

Old chat records keep working: `radio_*` tool cards draw as music cards, and
an old Radio card's Play button plays in the Music window once Radio is gone.

## Shipping

The plugin is in development and not offered (`publish = false`). To ship it:

1. Remove the `publish = false` line from `plugin.toml` (the version stays
   `0.1.0`, its first publication).
2. In `packaging/default-plugins`, replace `radio` with `music`.
3. Set `min_host` for `music` to the first server release that has the
   replacement logic (`replaces` in `src/plugins/catalog.rs`) and the
   `music_*` tool cards (`web/js/toolCards.js`, `web/js/artifacts.js`): an
   older server would install `music` next to `radio` and draw its tool calls
   as generic cards.
4. Publish with `scripts/plugin-catalog.py` as usual; keep the published
   `radio` entry for servers older than that release.
