# Photos: the window

`web/plugin.js` (with `web/plugin.css`, loaded by the window itself, and the
pure helpers in `web/model.js`) is the Photos window. Its default export is
the usual surface (`name: 'photos'`, `mount`, `unmount`, `getElement`,
`wireEvents`, `contextMenu`). Controls come from `web/ui` (`searchBar`,
`toolButton`, `controlButton`, `hairlineList`, `keyValue`, `toggleRow`,
`emptyState`, `modal`, `confirmDialog`, `promptDialog`,
`pushBack`, `spinner`, `toast`); icons from the catalogue. Every string is in
`web/i18n` (26 languages).

## Layout

- **Window bar**: the search field (places, dates, cameras, albums, file
  names; debounced), zoom out and zoom in between years, months and days,
  select, look for new photos (spins while a scan runs) and settings.
- **Rail**: Library, Favourites, Videos, Recently added, Places, Albums,
  Trash, and at the bottom the scan or place-naming progress. In a window
  narrower than 700 px or on a phone it becomes a strip of icons above the
  content.
- **Head**: a back button (from an album, a place or a result), the title,
  a mono count, and the view's actions (slideshow, rename or delete an
  album, empty the trash).
- **Grid**: a virtualised grid grouped by day, month or year (the zoom
  level, kept in `localStorage` as `photos.level`; ctrl+wheel or pinch on
  the trackpad also changes it). Only the rows in view are in the DOM, so a
  large library scrolls smoothly. Cells show the thumbnail (`/thumb/:id`), a
  duration badge for videos and a star for favourites; a file without a
  preview (HEIC without a decoder) shows a placeholder icon. Recently added
  and Trash are ungrouped, newest first.
- **Selection**: the select button, a long press or ctrl/shift click start
  it; shift selects a range, a group header's button selects its day. The
  selection bar offers select all, favourite, add to album, remove from
  album, export (zip download or copy to a folder), trash; in the Trash,
  restore and delete for good.
- **Places**: a Leaflet map with the desktop's own tiles
  (`/api/map/tiles`), photos clustered into thumbnail pins with a count;
  clicking a cluster zooms in, at street level it opens the photos. Beside
  it (below on a phone) the list of places with a cover and a count.
- **Albums**: a grid of album cards with their cover and count, and a card
  to make a new album. An album opens as a grid.

## Viewer

A photo or video opens in a lightbox over the window.

- **Zoom and pan**: wheel, pinch, double click, `+` `-` `0`;
  drag to pan when zoomed.
- **Moving**: swipe, the side arrows, or the arrow keys. `Esc` closes.
- **Info panel** (`i`): date (with a note when it came from the file name or
  the file time), place, coordinates, a small map, camera, lens, exposure,
  size and megapixels, duration, file path, albums. On a phone it is a sheet
  from the bottom.
- **Slideshow** (space): 4.5 seconds a photo, videos play to their end (up
  to 30 seconds); the bars hide while it runs (they come back when the pointer moves).
- **Videos** play in a `<video>` element from `/file/:id` with range
  requests.
- **Actions**: favourite (`f`), rotate left and right (lossless for JPEG),
  info, "Edit" (opens the photo in the editor layer, see
  [editor-window.md](editor-window.md); photos inside the home only), share (the system share sheet when available, otherwise a
  download), and a menu with add to album, use as album cover, download,
  copy to folder and remove from album; trash (`Delete`) or restore.

## Settings

A modal with the library folders (default, added, drives; remove an added
one), add a folder, include cameras and memory cards, name places online
(with a note on what is sent), and read every photo again (a full rescan).

## Agent

The window listens to `agent:actions`. A `photos_show` outcome opens its
photos as a result view (or the named section, or the viewer for one photo
or with `viewer`, or a slideshow); other photo tools reload the current
view. A `photos_show` that arrives before the window is mounted is kept and
applied on mount.

## Widget

`web/widgets.json` offers one desktop widget, `frame` ("Photo frame"),
drawn by `web/widget.js` with `web/widget.css` (prefix `photos-w-`), on a
full-bleed card (`ui-widget--bleed`). Sizes:

| Size | Shows |
|---|---|
| 2x2 | The photo edge to edge, nothing over it (a 512 px thumbnail). |
| 4x2 (default) | The photo with its date at the bottom on a scrim ("3 years ago" for this day in past years, the full date on hover). |
| 4x4 | The same with where the photos come from above the date: "Photo frame", the album's name or "On this day". |

The photos (no videos) are shuffled and crossfade (0.9 s, a slight zoom
settling; instant with reduced motion) every 10 seconds, or the interval
chosen in the settings (5 s, 10 s, 30 s, 1 or 5 minutes, `config.interval`).
The slideshow runs only while the desktop is visible; back on screen within
30 minutes it goes on with the same deck. A picture that does not load is
dropped from the deck.

Settings (`config.source`): "All photos" (the newest 500, the default),
"This day in past years" (taken on today's month and day in an earlier
year: `day=MM-DD&to=<last year>`, filtered in the widget too so an older
server works; a day with none falls back to all photos and is labelled so)
or one album from the "Album" submenu (`config.album`).

A tap opens the photo in the viewer: the hand-off `{ photo, album? }`
(`plugin:focus`, or `openPluginWith` before the window mounts) shows the
album when one is given and still exists, else all photos, and opens the
viewer on that photo so the arrows go on from there. Empty: "No photos
yet" with a button that opens Photos; "Photos not available" when the
server does not answer.

Data: `GET /api/photos/items?kind=photo&limit=500` (with `album_id`, or
`day` and `to`) and `GET /api/photos/albums` for the settings, read again
every 30 minutes while visible, when the settings change and on a
`photos_*` assistant action.

## Phone

Grid first, then the viewer: the rail is a strip of icon buttons, the head
and selection bar keep icon-only buttons, cells are edge to edge, the
viewer has no side arrows (swipe instead) and its info panel is a bottom
sheet. There is no bottom action bar: search, select, look for new photos
and settings stay in the window bar, slideshow in the head.
