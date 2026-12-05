# photos: your photo and video library

> Part of the Shiny plugin set · [Plugins overview](../../../docs/plugins/README.md)

`photos` is LiteAura's photo library: it indexes the user's pictures and
videos, reads their EXIF data, and shows them as a timeline, on a map, in
albums and in a full-screen viewer.

| | |
|---|---|
| **Category** | `Media` |
| **Version** | `0.1.0` (unpublished: `publish = false`) |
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
| `src/stream.rs` | Range-aware file streaming (videos) |
| `src/routes.rs` | REST routes |
| `src/tools/mod.rs` | Agent tools |
| `web/plugin.js`, `web/model.js` | Window and its pure logic |

## Limits

- "Edit in Image" opens the photo in the Image plugin, which reads files
  through `/api/files/raw`: it is offered only for photos inside the home.
- HEIC needs libheif's command line tools or an `ffmpeg` built with HEIF.
- Places are named only while online names are on; with them off, the map
  and the coordinates still work.
