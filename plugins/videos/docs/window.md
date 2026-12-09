# Videos: the window

`web/plugin.js` (with `web/plugin.css`, loaded by the window itself) is the
Videos window. Its default export is the usual surface
`{ name: 'videos', icon: 'ui/video', mount, unmount, getElement, wireEvents, contextMenu }`.
Controls come from `web/ui` (`segmented`, `searchBar`, `toolButton`,
`slider`, `mediaCard`, `heroBanner`, `shelf`, `shelfCard`, `paneStack`, `chip`, `progress`, `emptyState`,
`spinner`, dialogs); icons from the catalogue (`ui/subtitles` and
`ui/speed` were added to it for this window). Every string is in `web/i18n`.

## Layout

- **Window bar** (`data-window-bar`): the Home | Library | Discover | Lists
  switch (icons alone on a phone, kept there with `data-keep`), the search
  field (YouTube from Home, the library, or free videos in Discover), and in
  the library the rescan button and the folders page. On the folders page
  the + adds the typed path, or with the field empty opens the shell's
  folder picker (`pickFolder` in web/js/filePicker.js) and adds the folder
  chosen there.
- **Home** (the window always opens here): a showcase with no head. A chip
  row (For you, Your videos, Films, Podcasts, TED, then your YouTube
  topics), a hero banner that rotates the first five YouTube picks (Watch,
  Later; Archive films when YouTube does not answer), then horizontal
  shelves, each filled as its source answers: Continue watching, two
  YouTube shelves ("Because you watched...", a topic), shows, classic
  films, new video podcasts, more YouTube topics, NASA and TED. A YouTube
  chip opens that topic's grid; the others open the library or Discover.
  Back from there returns home. Searching from Home lists YouTube results.
- **Rail** (the library only): Home, Continue watching, Shows, Films,
  Folders, Recently watched, Favourites. On a phone the rail is the first
  pane of the stack.
- **Content**: a section's view starts with its cards (the rail and the bar
  already name it; no page title); an open item has a head with Back, its
  title, a mono meta line and its actions. Then 16:9 card grids (a progress bar on started videos, a tick on
  watched ones, the length), a show's episodes by season with the next one
  to watch, a folder, a list, or a Discover video's page (artwork, licence
  line, description; Play, Watch later, open on the source).
- **Discover**: a chip strip over the grid (the source as a menu chip, then
  its categories); the grid loads more as it scrolls. Tapping a card opens
  the video's page.
- **Menus** (right-click, press and hold, or the card's button): play, play
  from the start, mark watched, favourite, Watch later, add to a list, open
  the show, open on the source.

## The player

Tapping a library video plays it at once (resuming); the player covers the
rail and the content. The top row has Back (closes the player) and the
title; the bottom has the position with times and the controls: previous,
ten seconds back, play or pause, ten seconds forward, next, mute and
volume, subtitles, speed and fullscreen. The rows hide while the video
plays and come back with the pointer or a tap.

- **Keys**: space or `k` play/pause, arrows seek and set the volume, `j`/`l`
  seek, `f` fullscreen, `m` mute, `c` the next subtitle track, Shift+N and
  Shift+P next and previous, Escape leaves fullscreen and then the player.
  The system Back (Android, Escape anywhere) closes the player too.
- **Fullscreen** is the window's own: the window asks core with
  `app:fullscreen-window { name: 'videos', on, media: true }` (only the top
  bar comes back over the video) and the player covers the window bar too.
  When core leaves fullscreen (`fullscreen:change`), the player follows.
- **Copies**: for a `remux` video the window starts the copy and shows its
  progress; for `convert` it explains and waits for Convert. Stop cancels.
- **Bookkeeping**: the position goes to `POST /progress` every 10 seconds,
  on pause, on close and at the end; a play counts once after 20 seconds (or
  half a short video); at the end the next video in the queue plays.
- **State**: what plays goes to `POST /state` on every change and every 15
  seconds while playing.

## YouTube videos

YouTube videos play in YouTube's own embedded player (`enablejsapi`), an
iframe in the stage under the top bar, which stays visible on black; the
window's bottom controls, keys, progress saving and play counts step aside
(YouTube's controls work inside the frame), and the top bar has a
fullscreen button. Each start goes to `POST /youtube/watched` so the
suggestions learn from it. When the frame reports the end (postMessage
`onStateChange` 0) the next video in the queue plays, else the first
suggestion.

## AI wiring

`agent:actions` (and `window.__lastAgentActions` when the window mounts
late): `videos_play` fetches the rows by id and plays them (`start`,
`start_at_s`, `fullscreen`); `videos_control` maps its command onto the
player; `videos_lists` and `videos_library` refresh the page. Each action
is handled once.

## From outside

- **Files**: video extensions open here (`web/js/files.js`); POST
  `/api/videos/open` turns them into rows and they play at once.
- **Desktop search**: `plugin:focus` (or `window.__pendingPluginFocus`) with
  `{ list }` opens a list, with `{ show }` a show, with `{ play }` (the
  desktop widget) plays that video.

## Widget

`web/widget.js` draws the desktop widget **Continue watching**
(`web/widgets.json`, sizes 2x2 and 4x2, 4x2 by default; styles in
`web/widget.css`). It reads `GET /api/videos/videos?view=continue&limit=3`:
library videos, opened files, YouTube and Discover rows stopped halfway,
the last watched first.

| Size | Shows |
|---|---|
| 2x2 | The first video's thumbnail full-bleed with its title, the show or author and the minutes left, a progress bar and play |
| 4x2 | The same on the left, and the next two as small thumbnails with their progress and title on the right |

Play (or one of the rows) opens the window with `{ play: <id> }`; the window
takes it like the desktop search's hand-off (`window.__pendingPluginFocus`
on mount, or `plugin:focus` when it is open, once), fetches the row with
`GET /api/videos/videos?ids=` and plays it from where it stopped. A tap
elsewhere on the card opens the window. With nothing to continue, an empty
state whose button opens Videos. The widget reads the list again each time
it comes back on screen (progress only moves while the window plays).

## Test

`web/plugin.smoke.mjs` runs the window against a DOM shim and a fake API
(`scripts/test-web.sh` runs it with the other windows' smoke tests);
`web/widget.test.mjs` runs the Continue watching widget at both sizes;
`scripts/test-responsive-ui.mjs videos` checks the layout at five sizes.
