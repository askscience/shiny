# Music plugin: agent tools

The Music window is one player for the user's own music library (files in
`~/Music` and any folders they added) and for internet radio (the Radio
Browser directory). Playback happens in the window; these tools tell it what
to play. Track ids come from `music_search`, `music_browse` and
`music_playlists`. `music_play` and `music_radio_play` bring the Music window
forward by themselves: no need for `show_plugin`.

## Playing the library

- `music_play`: play music from the library, replacing the queue. Name what to play with one of: `track_ids` (string array), `playlist` (id or name), `album` (with `artist` to disambiguate), `artist`, `genre`, `folder` (`~/Music/Jazz`), `favorites: true`, `view` (`"recent"`, `"top"` most played, `"added"` newest), `query` (free text over titles, artists, albums), `path` / `paths` (an audio file or folder anywhere in the user's home, e.g. `"Downloads/song.mp3"`; it plays even when it is not in the library). Add `shuffle: true` to shuffle, `start` to begin at an index. Nothing named plays the whole library. Names match loosely.
  `{"action":"music_play","params":{"album":"Kind of Blue"}}`
  `{"action":"music_play","params":{"artist":"Nina Simone","shuffle":true}}`
  `{"action":"music_play","params":{"favorites":true,"shuffle":true}}`
  `{"action":"music_play","params":{"path":"Downloads/live-set.flac"}}`
- `music_queue`: add to the queue without interrupting; the same selection, plus `position: "next"` to play it after the current track (default: at the end).
  `{"action":"music_queue","params":{"query":"Teardrop","position":"next"}}`
- `music_control`: `command` is `pause`, `resume`, `toggle`, `next`, `previous`, `seek` (seconds, or `"+30"`/`"-10"`), `volume` (0 to 100, or `"+10"`/`"-10"`), `mute`, `unmute`, `shuffle` (true/false), `repeat` (`"off"`, `"all"`, `"one"`). Works for radio too (pause, volume, mute).
  `{"action":"music_control","params":{"command":"volume","value":30}}`
  `{"action":"music_control","params":{"command":"next"}}`
- `music_stop`: stop whatever plays (track or station). `{"action":"music_stop","params":{}}`
- `music_now_playing`: what plays now: kind (`track`/`station`/`none`), title, artist, album or station, position, duration, volume, shuffle, repeat, queue length.

## Browsing and searching

- `music_search`: `{ query, limit? }`; returns tracks (with ids), albums and artists.
- `music_browse`: `view` is `summary` (counts and folders), `artists`, `albums` (narrow with `artist`, `genre`), `songs` (narrow with `artist`, `album`, `genre`), `genres`, `folders` (a `folder`'s sub-folders and tracks), `favorites`, `recent`, `top`, `added`.

## Favourites and playlists

- `music_favorite`: `{ track_ids?, on? }`; without ids it is the track playing now ("I love this song" means `on: true`).
- `music_playlists`: all playlists, or `{ playlist }` for one playlist's tracks.
- `music_playlist_create`: `{ name }` plus an optional selection like `music_play` to fill it (`album`, `artist`, `genre`, `query`, `track_ids`, `favorites`).
  `{"action":"music_playlist_create","params":{"name":"Road trip","artist":"Daft Punk"}}`
- `music_playlist_edit`: `{ playlist, op }` with `op` = `rename` (`name`), `add` (selection, optional `position`), `remove` (`positions` from 0 or `track_ids`), `move` (`from`, `to`), `delete`. Confirm with the user before deleting a playlist.

## The library itself

- `music_library`: folders, track counts and scan state. `scan: true` rescans (incremental; `full: true` re-reads every file), `add_folders` / `remove_folders` change which folders are indexed (`~/...` in the user's home, or under /media, /mnt), `online_lookup` turns filling missing tags and covers from MusicBrainz on or off. When `music_play` says the library is empty, look here.
- `music_lookup`: look tracks (`track_ids`, or an `album` with `artist`, or the track playing now) up on MusicBrainz and the Cover Art Archive now. What it finds is shown in the library but the files stay untouched.
- `music_write_tags`: write tags into the user's file (`track_id` or the track playing now; `title`, `artist`, `album`, `album_artist`, `genre`, `year`, `track_no`, `disc_no`, or `apply_found: true` for what the lookup found). This changes the user's file: only do it when the user asked to save or fix the tags.

## Radio

- `music_radio_play`: tune in a station. `query` (a station name), `tag` (a genre: "jazz", "news", "classical"), `stationuuid` (from a search) or `favorite` (one of the user's favourite stations, by name).
  `{"action":"music_radio_play","params":{"query":"BBC World Service"}}`
  `{"action":"music_radio_play","params":{"tag":"jazz"}}`
- `music_radio_search`: `{ query?, tag?, country?, language?, limit? }`; stations ranked by votes, each with `stationuuid`.
- `music_radio_stations`: `{ list: "favorites" | "recent" }`.
- `music_radio_favorite`: `{ stationuuid?, on? }`; without a uuid it is the station playing now.

## Choosing

"Play some music" or "play my music" is the library (`music_play`, maybe `shuffle`); "put on the radio", a station name or "a jazz station" is the radio (`music_radio_play`). When the user names an artist, album or song, try the library first; if it has nothing, offer the radio. Use `music_search` when the request is vague or to get ids before queueing or building a playlist.
