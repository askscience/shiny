# Music: agent tools

Twenty tools, in [`src/tools/`](../src/tools/); the contract the model reads
is [`skills/music.md`](../skills/music.md). Playback happens in the window's
`<audio>` element: the playback tools return what to play and the window acts
on the `agent:actions` event. `music_play` and `music_radio_play` also leave a
card (`music_selection`, `music_station`) that brings the Music window forward
and can play again.

## Library and playback

| Tool | Params | Does |
|---|---|---|
| `music_play` (aliases `play_music`, `play_song`) | one of `track_ids`, `discover_ids` (results of `music_discover`: tracks, or a whole Archive item, Audius playlist or Jamendo album, stored as playable rows), `playlist`, `album` (+`artist`), `artist`, `genre`, `folder`, `favorites`, `view` (`recent`, `top`, `added`), `query`, `path` / `paths` (audio files or folders in the home, indexed on the spot like `POST /api/music/open`, so a file outside the library plays too); `shuffle?`, `start?` | Replaces the queue and plays. Nothing named plays the whole library. Returns `{ label, count, track_ids (up to 1000), start, shuffle, tracks }` |
| `music_queue` | the same selection, `position?` (`next` or `end`) | Adds to the queue |
| `music_control` | `command` (`pause`, `resume`, `toggle`, `next`, `previous`, `seek`, `volume`, `mute`, `unmute`, `shuffle`, `repeat`), `value?` | `seek` in seconds or `"+30"`, `volume` 0 to 100 or `"+10"`, `repeat` `off`/`all`/`one` |
| `music_stop` (alias `stop_music`) | | Stops a track or a station |
| `music_now_playing` | | What the window reported: kind, title, artist, album or station, position, volume, shuffle, repeat, queue |
| `music_search` | `query`, `limit?` | Tracks (with ids), albums, artists |
| `music_browse` | `view` (`summary`, `artists`, `albums`, `songs`, `genres`, `folders`, `favorites`, `recent`, `top`, `added`), `artist?`, `album?`, `genre?`, `folder?` | Lists |
| `music_favorite` | `track_ids?`, `on?` | Without ids, the track playing now |
| `music_playlists` | `playlist?` | All playlists, or one playlist's tracks |
| `music_playlist_create` | `name` + an optional selection | Creates (and fills) a playlist |
| `music_playlist_edit` | `playlist`, `op` (`rename`, `add`, `remove`, `move`, `delete`) + `name`, a selection, `positions`, `track_ids`, `from`, `to` | Edits a playlist |
| `music_library` | `scan?`, `full?`, `add_folders?`, `remove_folders?`, `online_lookup?` | Folders, counts, scan state; rescans and folder changes |
| `music_lookup` | `track_ids?` or `album` + `artist?` | Looks tracks up on MusicBrainz and the Cover Art Archive now; files stay untouched |
| `music_write_tags` | `track_id?`, tag fields or `apply_found` | Writes tags into the user's file; only when the user asked |

## Discover

| Tool | Params | Does |
|---|---|---|
| `music_discover` | `source?` (`audius` default, `archive`, `jamendo` only with the user's key), `query?`, `genre?`, `mood?`, `view?` (`trending`, `playlists`, `featured`, `live`), `collection?` (`live`, `78rpm`, `netlabels`, `audio`), `id?` (a collection's tracks), `limit?` | Compact `tracks` and `collections` with ids, licences and whether each may be downloaded; uses the desktop language for suggestions. Says when Jamendo is not set up |
| `music_download` | `id?` (discover track id or a streamed track's id; none: the one playing) | Saves the track in `~/Music/<Artist>/<Album or Discover>/` with tags and licence and indexes it, only when the licence allows it |

The Jamendo client ID is not a tool parameter on purpose: the user enters it
in the settings, and it never passes through the chat.

## Radio

| Tool | Params | Does |
|---|---|---|
| `music_radio_play` (alias `tune_radio`) | `query`, `tag`, `stationuuid` or `favorite` (a favourite station's name) | Tunes in; returns the station and its `stream_url` |
| `music_radio_search` | `query?`, `tag?`, `country?`, `language?`, `limit?` | Stations ranked by votes |
| `music_radio_stations` | `list` (`favorites` or `recent`) | The user's stations |
| `music_radio_favorite` | `stationuuid?`, `on?` | Without a uuid, the station playing now |

The Radio plugin's tool names (`radio_play`, `radio_search`, `radio_stop`) are
not aliases here: while both plugins are installed on an older server, the
names would collide. Old chat records of those tools still draw as music
cards (`web/js/toolCards.js`).

## Context

Persona: "a music player and radio tuner; play the user's own music,
internet radio stations and free legal streaming (Audius, Internet Archive,
Jamendo)". Context line: "Music: enabled. The Music window plays the user's
music library (artists, albums, playlists), internet radio and free legal
streaming (Discover)."
