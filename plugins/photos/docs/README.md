# photos: your photo and video library

> Part of the Shiny plugin set · [Plugins overview](../../../docs/plugins/README.md)

`photos` is LiteAura's photo library: it indexes the user's pictures and
videos, reads their EXIF data, and shows them as a timeline, on a map, in
albums and in a full-screen viewer.

| | |
|---|---|
| **Category** | `Media` |
| **Version** | `0.2.2` |
| **Runtime** | `process` (`shiny-plugin-photos`), idle stop after 10 minutes |
| **Rust crate** | `shiny-photos-plugin` |
| **Agent tools** | 10, see [tools.md](./tools.md) |
| **REST routes** | 23 under `/api/photos`, see [routes.md](./routes.md) |
| **Window surface** | yes, see [window.md](./window.md) |
| **Database tables** | 6 (`migrations/001_init.sql`) |
| **Dependencies** | `shiny-plugin-sdk`, `shiny-osm` (Nominatim client), `kamadak-exif` (EXIF, pure Rust), `image` (thumbnails), `zip` (export), `reqwest`, `axum`, `tokio`, `chrono`, `serde` |

## What it does

- **Sources.** The XDG pictures folder (`XDG_PICTURES_DIR` from
  `~/.config/user-dirs.dirs`, e.g. `~/Immagini`) plus `~/Pictures`, any
  folders the user adds (in the home or on a drive), and the `DCIM` folder of
  removable drives mounted under `/media/<user>`, `/run/media/<user>` or
  `/mnt` (can be turned off).
- **Incremental scan.** Only new or changed files (size or mtime) are read
  again. Files on a drive that is unplugged are marked offline and come back
  when it returns; files deleted from a reachable folder leave the library.
  Opening the window rescans when the last scan is older than 15 minutes.
- **Metadata.** `kamadak-exif` reads the date (with the offset when present),
  camera, lens, exposure, ISO, focal length, orientation and GPS. Videos go
  through `ffprobe` (duration, size, `creation_time`, ISO 6709 location).
  Without a date the plugin reads one from the file name
  (`IMG_20240501_...`, `2024-05-01 ...`), then falls back to the file time.
- **Dates.** `taken_ts` is the wall-clock time the camera recorded, stored as
  if it were UTC, so a photo taken at 21:00 in Tokyo groups under that day
  wherever the user is now.
- **Places.** Coordinates are bucketed into 5 km cells and named through
  OpenStreetMap Nominatim (one request per second, cached in
  `photos_places`). This sends rounded coordinates only and can be turned off
  in the settings. Searching a place that is not named yet uses a forward
  geocode bounding box.
- **Thumbnails.** Made on the server and cached under
  `~/.cache/liteaura-photos/thumbs`, keyed by id, mtime, orientation,
  rotation and size (256, 512, 1024, 2048). JPEGs are decoded at a reduced
  DCT scale. Video posters come from `ffmpeg`. HEIC/HEIF/AVIF use
  `heif-dec`/`heif-convert` (libheif) or `ffmpeg` when they can decode it;
  otherwise the window shows a placeholder.
- **Rotation.** JPEGs are rotated losslessly by rewriting the EXIF
  orientation tag in place (or adding a minimal EXIF block). Other formats
  keep a rotation in the database applied to previews and the viewer.
- **Trash.** Deleting moves the file to the Files trash (`~/.Trash`); the
  Trash section lists the library's trashed items and can restore them to
  their folder, delete them for good or empty the trash.
- **Export.** A zip download of the selection (stored, up to 512 MB) or a
  copy into a folder of the home.
- **Desktop widget.** "Photo frame": the photos full-bleed, crossfading
  while the desktop is visible, from all of them, an album or this day in
  past years; a tap opens the photo ([window.md](./window.md#widget)).

## Desktop search

Photos takes part in the launcher's search (`search = "titles"` in
`plugin.toml`, see [desktop-search.md](../../../docs/core/desktop-search.md)).
The photos themselves are already in the files index, so `src/search.rs`
offers what only the library knows:

- each album the user made (`album:<id>`, kind `album`): its name and the
  number of items in it; opening it hands `{ "album": id }` to the window,
  which shows the album;
- each named place of the user's photos (`place:<name>|<country>`, kind
  `place`, the groups of the Places view): the place name, its country and
  count, so "Lisbon" finds the place; opening it hands
  `{ "place": name, "country": country }`, and the window shows the photos
  of that place as its Places row does (or the Places view if the place has
  gone).

The desktop widget hands `{ "photo": id }` (with `"album": id` when it
shows an album) to open one photo in the viewer.

The editor's documents are not offered: they are copies of pictures that
have a file in the home already.

Albums and places are views over the whole library, so after a write
`search::refresh` lists them again and sends only what differs from what the
process sent last, removing what went away. It runs after album edits
(`store.rs`), a scan (`library::scan`), trash, restore and permanent delete
(`ops.rs`), and after the place names pass (`places::fill`, for every user
with geotagged photos). After a restart the first refresh sends everything
again, and a place that disappeared before that stays in the index until the
next full rebuild. The full list answers a rebuild. The window opens an
album or a place handed to it from the launcher (`takeHandOff` on mount, or
the `plugin:focus` listener in `wirePhotosEvents`).

## Files

| Path | Role |
|---|---|
| `src/paths.rs` | Home, cache, trash, default folders, removable drives |
| `src/media.rs` | Formats, ffmpeg/ffprobe, HEIF decoding |
| `src/meta.rs` | EXIF reading, dates, JPEG orientation rewrite |
| `src/library.rs` | Settings, folders, the incremental scan |
| `src/thumbs.rs` | Thumbnail cache |
| `src/store.rs` | Filters, listings, items, albums, places, cameras |
| `src/places.rs` | Nominatim reverse and forward geocoding |
| `src/ops.rs` | Trash, restore, rotate, export |
| `src/search.rs` | Albums and places for the desktop search |
| `src/stream.rs` | Range-aware file streaming (videos) |
| `src/routes.rs` | REST routes |
| `src/tools/mod.rs` | Agent tools |
| `web/plugin.js`, `web/model.js` | Window and its pure logic |

## Limits

- "Edit" opens the photo in the built-in editor ([editor.md](editor.md)),
  which reads files through `/api/files/raw`: it is offered only for photos
  inside the home.
- HEIC needs libheif's command line tools or an `ffmpeg` built with HEIF.
- Places are named only while online names are on; with them off, the map
  and the coordinates still work.
