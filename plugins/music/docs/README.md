# music: your music library and internet radio

> Part of the Shiny plugin set · [Plugins overview](../../../docs/plugins/README.md)

`music` is one player for three things: the user's own music files (a library
indexed from `~/Music` and any folders they add), internet radio through the
public **Radio Browser** directory, and free, legal streaming (**Discover**:
Audius, the Internet Archive, and Jamendo with the user's own client ID). It replaces the `radio` plugin: every radio
feature is still here, in the window's Radio section and as `music_radio_*`
tools.

| | |
|---|---|
| **Category** | `Media` |
| **Version** | `0.1.6` |
| **Runtime** | `process` (`shiny-plugin-music`) |
| **Rust crate** | `shiny-music-plugin` |
| **Replaces** | `radio` (`replaces = ["radio"]`) |
| **Agent tools** | 20, see [tools.md](./tools.md) |
| **REST routes** | 43 under `/api/music`, see [routes.md](./routes.md) |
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
- **Home.** The window opens on a showcase: a hero banner of trending
  tracks and shelves of recent albums, stations and trending music, with
  the player as a floating bar. See [window.md](./window.md).
- **Browsing.** Albums (cover grid), artists, songs, genres, folders,
  playlists, favourites and recently played, plus search over titles,
  artists and albums.
- **Playback.** Play, pause, seek, next, previous, shuffle, repeat (all, one),
  volume, mute and a queue (play next, add to the queue, reorder, remove).
  The next track is preloaded so albums run on without a gap. Media keys and
  the OS media controls work through `mediaSession`. Audio is served by track
  id with HTTP ranges, so seeking works on large files.
- **Desktop widget.** "Now playing" (1x1 to 4x4): the cover, title and
  artist (or the station and its song), play/pause, previous/next, progress,
  the star and the next tracks; with the window closed it shows what played
  last and play reopens the window and carries on. See
  [window.md](./window.md#widget).
- **Opens files from Files.** Double-clicking an mp3, flac, ogg, opus, m4a,
  aac or wav file in Files plays it at once and the queue carries on after
  it. A file outside the music folders is indexed on its own and kept out of
  the library views.
- **Playlists, favourites, history.** Create, rename, add, remove, reorder and
  delete playlists; star tracks; every play counts (after 30 seconds or half
  the track) and joins the recently played list.
- **Radio.** Opens on a grid of the popular stations of the desktop's
  country (country, genre, favourites and recent are chips over the grid);
  search stations, play them with a tap, favourite stations and the stations
  played lately, with ICY track titles and cover art for the song on air.
- **Discover.** Free, legal streaming next to the library and the radio,
  opening on a grid of playable tracks from the last source used:
  Audius (trending, genres, moods, playlists, search; no key), the Internet
  Archive (live concerts from the Live Music Archive, 78 rpm records,
  netlabels, community audio; no key) and Jamendo (Creative Commons; only
  once the user entered their own client ID in the settings, which is kept
  per user on the server, shown masked and sent only to `api.jamendo.com`).
  Suggestions follow the desktop language where the source can. A streamed
  track joins the same queue, favourites, playlists and history as a file,
  shows its licence, and can be downloaded into
  `~/Music/<Artist>/<Album or Discover>/` (tagged, then indexed) when its
  licence allows it. ccMixter was considered and left out: its query API
  answers, but its audio files refuse plain requests (403), so nothing would
  play.
- **Now playing.** The window reports what plays to `POST /api/music/state`
  (the assistant reads it through `music_now_playing`) and as the
  `music:nowplaying` window event the desktop can show.

## Files

| Path | What |
|---|---|
| `plugin.toml` | Installer manifest (`replaces = ["radio"]`) |
| `migrations/001_init.sql`, `migrations/002_opened_files.sql`, `migrations/003_discover.sql` | The plugin's tables (002 adds the `external` flag for opened files, 003 the source columns for streamed tracks) |
| `src/plugin.rs` | Manifest, persona, skill, routes and tools |
| `src/paths.rs` | Home, cache and library folder rules |
| `src/tags.rs` | Tag reading and writing (`lofty`), file name guesses, test fixtures |
| `src/library.rs` | Scan, index queries, browse and search |
| `src/enrich.rs` | MusicBrainz and Cover Art Archive lookups for missing details |
| `src/artwork.rs` | MusicBrainz client, rate limit, User-Agent |
| `src/covers.rs` | Cover cache on disk |
| `src/stream.rs` | Range requests for audio |
| `src/store.rs` | Favourites, plays, playlists, radio stations |
| `src/search.rs` | Playlists and saved stations for the desktop search |
| `src/state.rs` | The window's now-playing report |
| `src/routes.rs`, `src/radio_routes.rs` | REST routes |
| `src/radio_browser.rs` | Radio Browser client |
| `src/discover/` | Discover: ids, licences and download rules, stored rows, downloads (`mod.rs`); the Audius, Internet Archive and Jamendo clients |
| `src/discover_routes.rs` | Discover routes and the Jamendo client ID setting |
| `src/tools/` | Agent tools (`library.rs`, `radio.rs`, `discover.rs`) |
| `skills/music.md` | The assistant's skill |
| `web/plugin.js`, `web/plugin.css` | The window |
| `web/i18n/*.json` | Window strings in every language |

## Desktop search

Music takes part in the launcher's search (`search = "titles"` in
`plugin.toml`, see [desktop-search.md](../../../docs/core/desktop-search.md)).
The tracks are files in the home, already in the files index, so
`src/search.rs` offers what only the player knows:

- each playlist (`playlist:<id>`, kind `playlist`): its name, the number of
  tracks, and its tracks as "artist - title" lines in the body (kept only
  when the user allows contents for Music); opening it hands
  `{ "playlist": id }` and the window opens the playlist;
- each saved (favourite) radio station (`station:<uuid>`, kind `station`):
  its name, country and genres; opening it hands `{ "station": uuid }`, and
  the window switches to the Radio favourites and plays the station.

The store sends each change as it is written: playlists made, filled,
reordered, renamed, deleted or compacted after a scan removed tracks
(`write_items`, `rename_playlist`, `delete_playlist`), stations saved or
unsaved (`set_station_favorite`), and a saved station's details refreshed by
a play (`station_played`). The full list answers a rebuild. The window
handles the hand-off in `showSearchHit` (on mount through `takeHandOff`, and
from the `plugin:focus` listener in `wireMusicEvents`).

## Tests

```sh
cargo test -p shiny-music-plugin
node --experimental-vm-modules plugins/music/web/plugin.smoke.mjs
node plugins/music/web/widget.test.mjs
```

The Rust tests build MP3, FLAC and WAV fixtures in a temporary folder (no
audio files in the repository) and cover tag reading and writing, the
incremental scan, opening files from outside the library, range responses,
playlists, lookups and the tool selections, and for Discover the Audius,
Archive and Jamendo parsers, the licence and download rules, file name
sanitising, the Jamendo key storage and masking and the "Jamendo only with a
key" rule. `cargo test -p shiny-music-plugin -- --ignored live` reaches
Audius and the Archive for real (and Jamendo when `JAMENDO_CLIENT_ID` is set).
The smoke test drives the real window against a DOM shim: agent actions,
duplicate delivery, old Radio cards, a file opened from Files (plays now, the
queue carries on), the carry-over of the Radio window's last station, and
Discover (sources with and without a Jamendo key, results played through
the resolve route in the shared queue, an Archive item with its licence
line, downloads, the masked key in the settings). It also checks that Radio
and Discover open straight onto their cards, that chips refresh the grid in
place, that scrolling loads the next page, that a detail page has one Back
and that coming back restores the grid and its scroll, and the desktop
widget's side: the `music:player` snapshot, `music:command` and the resume
hand-off. The widget test draws the Now playing widget at every size, live
and with the window closed.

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

Published from `0.1.0` with `replaces = ["radio"]` and `min_host = "0.3.7"`,
the first server release with the replacement logic and the `music_*` tool
cards. `packaging/default-plugins` lists `music` instead of `radio`. The
published `radio` entry stays in the catalogue for older servers.
