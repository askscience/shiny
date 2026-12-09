# Music: the window

`web/plugin.js` (with `web/plugin.css`, loaded by the window itself with the
module's version query, so an update never meets a cached stylesheet) is the
Music window. Its default export is the usual surface
`{ name: 'music', icon, mount, unmount, getElement, wireEvents, contextMenu }`.
Controls come from `web/ui` (`segmented`, `searchBar`, `toolButton`,
`iconButton`, `slider`, `mediaCard`, `heroBanner`, `shelf`, `shelfCard`, `paneStack`, `emptyState`, `toggleRow`, `chip`, `sheet`, `modal`,
dialogs); icons from the catalogue (`ui/shuffle`, `ui/skip-next`,
`ui/skip-previous` and `ui/repeat-one` were added to it for this window).
Every string is in `web/i18n`.

## Layout

- **Home** (the window always opens here): a showcase with no head. A chip
  row (For you, Your music, Radio, Discover), a hero banner of Audius
  trending tracks (cover art, Listen and Mix), then horizontal shelves:
  recently played albums, albums added lately, stations as round logos and
  trending tracks. Each shelf appears once it has something; a card plays or
  opens its detail page, and Back from there returns home. Searching from
  Home searches the library.
- **Window bar** (`data-window-bar`): the Home | Library | Radio | Discover switch
  (icons alone on a phone), the search field (songs, albums and artists;
  stations by name; or free music in the current source), and in the
  library a rescan button (it spins while a scan runs) and the folders page,
  in Discover the settings page.
- **Navigation rail** (the library only): Albums, Artists, Songs, Genres,
  Folders, Playlists, Favourites, Recently played. Radio and Discover have no
  rail: picking the section shows its grid at once.
- **Chip strip** (Radio and Discover): the only thing above the grid (no
  head there): one row of chips that never wraps; it scrolls sideways with a
  faded edge. It starts with the filter chip (an icon: genres, and in
  Discover moods, in a bottom sheet on a phone or a dialog on a desktop,
  where they wrap); a genre or mood in use follows as one chip that removes
  it. A chip refreshes the grid in place; it is never a page to enter.
  Hidden on detail pages, which have the head with Back.
- **Content**: a head with the title, a mono meta line (counts, durations,
  scan progress) and the page's actions (play all, shuffle all, new playlist,
  rename, delete), then cover grids, track lists or a detail page (album,
  artist, genre, playlist, folder) with a back button. Track rows show the
  number, title, artist and album, duration, a star and a menu.
- **Player bar**: a floating pill over the content's bottom edge (rounded,
  blurred, at most 920 px wide), hidden while nothing plays and the queue is
  empty; when it shows, the content and the queue keep room for it. In a
  narrow window or on a phone it is compact: one row with the cover, title
  and artist, play or pause and next, over a thin progress line; a tap on
  the cover or the title opens the full controls below, the arrow (or the
  title again) folds them. Cover, title (a marquee when it is long) and meta, the star,
  shuffle, previous, play or pause, next, repeat (off, all, one), stop, the
  position slider with times (a "Live" mark for a station), mute and volume,
  and the queue button.
- **Queue panel**: slides over the content; click a row to play it, drag to
  reorder, remove, clear, or use a row's menu (move up, move down).

On a phone or in a narrow window the library's rail and content become a
pane stack (the rail is the floor, a page slides in over it); in Radio and
Discover the content is the whole stack, so the grid is the first thing on
screen. There is one Back, the head's: it leaves a detail page (also on the
system Back) or, in the library, returns from the content to the rail; the
stack adds no second one. The player bar puts its transport on a second row
and hides the volume slider; buttons stay icon only.

## Grids (Radio and Discover)

Cards in a responsive grid (`auto-fill`, three columns on a phone): square
artwork (a station's logo whole, or an icon when there is none), one title
line and one muted line, and for a track its duration on the artwork; no
numbers. A tap plays: a station tunes in, a track plays the
grid from there (a window of 60 around it in a long grid). Archive items and
Audius playlists open their track list instead. Everything else is in the
card's menu: the small button on the artwork (on hover with a mouse, always
on touch), a right-click, or press and hold. Skeleton cards show while a
page loads; the next page loads as the scroll nears the end (36 stations,
30 tracks, 24 Archive items a page); empty and error states sit in the grid.
Leaving a grid for a detail page or another section and coming back within
ten minutes, with the same filters, brings back the same grid at the same
scroll position without asking the source again.

## Radio

The grid opens on the popular stations (Radio Browser votes) of the
desktop's country: the browser's region when its language is the desktop
language, else the desktop language's country. Strip: the filter chip
(genres: pop, rock, jazz, classical, news, talk, dance, electronic,
ambient, oldies, hip hop, metal, reggae, folk, blues, world), the genre in
use, the country (a menu: Worldwide, then countries by name, from
`Intl.DisplayNames`), Popular, Favourites and Recently played (each only
once there are some). Search looks for stations by name worldwide. The filter and the
country are kept in `localStorage` (`music.radio`).

## Discover

The grid opens on the last source used (Audius on the first visit; Jamendo
only while the user has a client ID) and its first view. Strip: the filter
chip (genres and moods; the Archive takes genres only, Audius playlists
neither), the genre and mood in use, the source (one chip with its name; a
menu lists Audius, Internet Archive and Jamendo once there is a key), the
source's views (Trending, Playlists for Audius; Live concerts, 78 rpm
records, Netlabels, Community audio for the Archive; Popular, Featured for
Jamendo), and at the end play all and shuffle all. Source, view and filters
are kept in `localStorage` (`music.discover`).

Tracks are cards; collections (Archive items, Audius playlists) are cards
that open a detail page with the hero, one licence line (a link to the
licence, or "Free to stream from ..." with a link to the source page) and
the tracks as rows (artwork, title, artist and licence, duration, a star
and a menu). Tapping a track plays from there: the window posts the ids to
`POST /api/music/discover/resolve`, which stores them as rows, and they play
in the same queue as files (next, previous, shuffle, repeat, media keys,
favourites, playlists and the history all behave the same). A track's menu
adds About this track (a detail page with the licence line), Download (only
when the licence allows it) and Open the source page; links open through
the desktop's `openUrl`. The desktop language goes along as `lang` so
suggestions can follow it.

A track's artist opens their tracks: the artist in a row's subtitle is a
link, and the track menu and the About page have Go to artist. Audius and
Jamendo artists open a detail page like a collection (their picture, name
and tracks, most played first, up to 100); the Internet Archive has no
artist pages, so its artists turn into a Discover search for the name. On
the artist's own page the name is plain text and the menu leaves the entry
out.

The settings page (the gear in Discover, the folder button in the library)
holds the music folders, the online lookup switch and the Jamendo client ID.
The + next to the folder field adds what is typed there; with the field empty
it opens the shell's folder picker (`pickFolder` in web/js/filePicker.js),
the small Files window listing only folders, and adds the chosen one:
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
- Discover track card: play, play next, add to the queue, add to a playlist,
  favourite, go to artist, about this track, download (when the licence
  allows it), open the source page.
- Discover collection card: open, play, shuffle, add to the queue, open the
  source page.
- Window (right-click on the frame): play or pause, next, previous, stop,
  queue, rescan.

## Playback

One `<audio>` plays tracks (`/api/music/stream/:id`) and stations (their own
URL); a second preloads the next track and takes over at the end. Shuffle
keeps the current track and shuffles the rest (the order comes back when it
is turned off). A play counts after 30 seconds or half the track. Volume,
mute, shuffle, repeat, the queue (ids, position in it, time in the track) and
the last station are kept in `localStorage` (`music.*`). Closing the window
while something plays keeps it playing: the shell unmounts the window with
`{ reason: 'close' }` and the player, which lives in the module, carries on
under the widget. Closing it while paused, or unloading it for an update,
stops the sound; all of the above is kept for the next time.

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

## Widget

`web/widget.js` draws the desktop widget **Now playing** (`web/widgets.json`,
sizes 1x1, 2x2, 4x2 and 4x4, 4x2 by default; styles in `web/widget.css`):

| Size | Shows |
|---|---|
| 1x1 | The cover with play/pause |
| 2x2 | The cover full-bleed, the title and the artist over it, play/pause |
| 4x2 | Cover, "Now playing" (or "Last played"), title, artist, progress, previous, play/pause, next and the favourite star |
| 4x4 | The same with the next three tracks of the queue; a station, or an empty queue, draws the cover full-bleed with the controls over it |

A station shows its ICY title with the artist and the station's name, and
has no progress, previous or next. A tap on the card outside the buttons
opens the window.

How it talks to the window:

- **Live state.** On every `renderPlayer()` (and with each report) the window
  publishes a snapshot as the `music:player` window event and keeps the
  latest on `window.__musicPlayer`: the report's fields plus `live` (the
  window is open), `favorite`, `upcoming` (the next three tracks: `id,
  title, artist, cover_url`), the exact position and `at` (when it was
  taken, so the widget moves the bar on its own while it plays). Closing the
  window publishes `live: false`.
- **Buttons.** While the window is open the widget sends `music:command`
  with `{ command: 'toggle' | 'next' | 'previous' | 'favorite' }`; the window
  acts as on its own buttons.
- **Window closed.** The widget shows what the window reported last
  (`GET /api/music/state`; after six hours without a report, the newest
  track of `GET /api/music/recent`), with the favourite and the next tracks
  of the saved queue read through `GET /api/music/tracks?ids=`. The star
  works through `POST /api/music/favorites`. Play, previous and next drive
  the plugin's own player without the window: the widget loads the window's
  module through the shell (`loadPluginModule('music')` in web/js/tiles.js,
  which imports it without mounting) and calls its `widgetControl(command,
  { kind, track })`. The first press brings back the saved station or the
  saved queue at the track shown, then plays; the snapshot then reads
  `live: true` (the window open, or this player playing without it), so
  later presses go through `music:command` as with the window open. Opening
  Music finds the same player playing, and closing the window leaves it
  playing for the widget. On a shell without `loadPluginModule` play opens the window with
  `{ resume: 'track' | 'station', track }` instead (`openPluginWith`, taken on
  mount or through `plugin:focus`, once): the window waits for its saved
  queue and plays that track from where it stopped (or the saved station).
- **Nothing played yet**: an empty state whose button opens Music.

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
window against a DOM shim (see [README](./README.md#tests)): Radio and
Discover show cards without a click, chips refresh the grid in place,
scrolling loads more, one Back on a phone, and Back restores the grid; it
also checks the widget's side (the snapshot, `music:command`, the resume
hand-off). `node plugins/music/web/widget.test.mjs` runs the widget itself
at every size, live and with the window closed.
