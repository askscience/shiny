# Music: the window

`web/plugin.js` (with `web/plugin.css`, loaded by the window itself) is the
Music window. Its default export is the usual surface
`{ name: 'music', icon, mount, unmount, getElement, wireEvents, contextMenu }`.
Controls come from `web/ui` (`segmented`, `searchBar`, `toolButton`,
`iconButton`, `slider`, `mediaCard`, `paneStack`, `emptyState`, `toggleRow`,
dialogs); icons from the catalogue (`ui/shuffle`, `ui/skip-next`,
`ui/skip-previous` and `ui/repeat-one` were added to it for this window).
Every string is in `web/i18n`.

## Layout

- **Window bar** (`data-window-bar`): the Library | Radio | Discover switch
  (icons alone on a phone), the search field (songs, albums and artists;
  stations and genres; or free music in the current source), and in the
  library a rescan button (it spins while a scan runs) and the folders page,
  in Discover the settings page.
- **Navigation rail**: Albums, Artists, Songs, Genres, Folders, Playlists,
  Favourites, Recently played; in the radio Top stations, Favourites,
  Recently played; in Discover a source switch (Audius, Internet Archive,
  and Jamendo once the user saved a client ID; a short list with names in a
  wide window, a row of icons in a narrow one or on a phone, where the
  section switch shows icons too) above the source's views: Trending,
  Playlists, Genres, Moods (Audius); Live concerts, 78 rpm records,
  Netlabels, Community audio (Archive); Popular, Featured, Genres, Moods
  (Jamendo).
- **Content**: a head with the title, a mono meta line (counts, durations,
  scan progress) and the page's actions (play all, shuffle all, new playlist,
  rename, delete), then cover grids, track lists or a detail page (album,
  artist, genre, playlist, folder) with a back button. Track rows show the
  number, title, artist and album, duration, a star and a menu.
- **Player bar**: cover, title (a marquee when it is long) and meta, the star,
  shuffle, previous, play or pause, next, repeat (off, all, one), stop, the
  position slider with times (a "Live" mark for a station), mute and volume,
  and the queue button.
- **Queue panel**: slides over the content; click a row to play it, drag to
  reorder, remove, clear, or use a row's menu (move up, move down).

On a phone or in a narrow window the rail and the content become a pane
stack (the rail is the floor, a page slides in over it with a Back button),
the player bar puts its transport on a second row and hides the volume
slider; buttons stay icon only.

## Discover

Results are track rows with artwork, title, artist and licence, duration, a
star and a menu, or cover cards for collections (Archive items, Audius
playlists) that open a detail page with the hero, one licence line (a link
to the licence, or "Free to stream from ..." with a link to the source
page) and the tracks. Genres and moods are chips above the results.
Clicking a row plays the list from there: the window posts the ids to
`POST /api/music/discover/resolve`, which stores them as rows, and they play
in the same queue as files (next, previous, shuffle, repeat, media keys,
favourites, playlists and the history all behave the same). A track's menu
adds About this track (a detail page with the licence line), Download (only
when the licence allows it) and Open the source page; links open through
the desktop's `openUrl`. The desktop language goes along as `lang` so
suggestions can follow it.

The settings page (the gear in Discover, the folder button in the library)
holds the music folders, the online lookup switch and the Jamendo client ID:
a password field with a short hint, icon buttons to save, test (one Jamendo
request), get a key (the Jamendo developer site) and remove; once saved only
the masked key shows as the placeholder.

## Menus

- Track: play, play next, add to the queue, add to a playlist (or a new one),
  favourite, go to album, go to artist, look up online, save found tags to the
  file (asks first), and in a playlist move up, move down, remove.
- Album: play, shuffle, play next, add to the queue, look up online.
- Playlist: rename, delete (asks first; the songs stay).
- Station: play, favourite.
- Window (right-click on the frame): play or pause, next, previous, stop,
  queue, rescan.

## Playback

One `<audio>` plays tracks (`/api/music/stream/:id`) and stations (their own
URL); a second preloads the next track and takes over at the end. Shuffle
keeps the current track and shuffles the rest (the order comes back when it
is turned off). A play counts after 30 seconds or half the track. Volume,
mute, shuffle, repeat, the queue (ids, position in it, time in the track) and
the last station are kept in `localStorage` (`music.*`). Closing the window
stops the sound and keeps all of that for the next time.

Media keys and the OS controls go through `navigator.mediaSession` (metadata,
position, play, pause, stop, previous, next, seek).

While a station plays, the window polls its ICY title every 20 seconds and
looks the song's cover up (`/api/music/radio/artwork`); a new station raises a
"Now playing" notification. The cover, or the station's logo, also tints the
window's glow.

## Now playing

After every change (and every 15 seconds while playing) the window posts its
state to `/api/music/state` and dispatches `music:nowplaying` on `window` with
the same object: `{ kind, playing, track_id, title, artist, album, station,
stationuuid, cover_url, position_s, duration_s, volume, muted, shuffle,
repeat, queue_length, queue_index }`.

## Opened from Files

The window registers with `onOpenFromFiles('music', ...)` (web/js/files.js),
and core's `FILE_OPENERS` sends mp3, flac, ogg, oga, opus, m4a, aac and wav
files to it. A double-click in Files (or a recent file in the launcher, a
download in the Browser, an attachment in Mail) brings the window forward,
posts the path to `POST /api/music/open`, waits for the window to mount and
for the saved queue to come back, then plays the file at once: it goes in
right after the track that plays (or before the one waiting, when nothing
plays), so the queue carries on after it. A station that plays gives way. A
file the route refuses shows "This track could not be played". Without the
Music plugin, `openWithPlugin` fails and Files falls back to its own audio
preview.

## AI wiring

`agent:actions` (deduplicated: the shell may deliver an answer's actions
twice, and replays them to a window opened by that answer):

| Action | The window |
|---|---|
| `music_play` | Fetches the tracks by id and plays them (shuffle, start); a `path` the tool indexed plays the same way |
| `music_queue` | Adds them next or at the end |
| `music_control` | Pause, resume, toggle, next, previous, seek, volume, mute, shuffle, repeat |
| `music_stop` | Stops |
| `music_radio_play` | Tunes in the station |
| `music_favorite`, `music_radio_favorite` | Updates the stars |
| `music_playlist_*`, `music_library`, `music_lookup`, `music_write_tags` | Refreshes the page and the scan state |
| `music_download` | Says where the file went and refreshes |

`artifact:action` (buttons on chat cards): `music_play` (the card's track
ids), `music_radio_play`, `music_stop`; and the Radio plugin's `radio_play`
and `radio_stop` once Radio itself is not active.

## From Radio

On first mount the window copies the Radio window's last station
(`localStorage` `radio.now_playing`) into its own (`music.station`), once,
and removes the old key when Radio is gone.

## Tests

`node --experimental-vm-modules plugins/music/web/plugin.smoke.mjs` runs the
window against a DOM shim (see [README](./README.md#tests)).
