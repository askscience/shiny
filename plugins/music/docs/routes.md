# Music: REST routes

Every route is a `RouteSpec` in [`src/routes.rs`](../src/routes.rs) (the radio
ones are handled in [`src/radio_routes.rs`](../src/radio_routes.rs)), runs on
the plugin's runtime through `bridged_route`, needs a signed-in user and
answers `{ success, data }`. Data is per user; files are always addressed by
track id, never by path.

## Library

| Method | Path | Body or query | Answer |
|---|---|---|---|
| `GET` | `/api/music/library` | | `{ summary, scan, enriching, last_scan, library }`: counts (tracks, albums, artists, duration), the scan state, whether lookups run, the folders |
| `POST` | `/api/music/library/scan` | `{ full? }` | Starts a scan (incremental; `full` reads every file again), then fills in missing details online. `{ started, scan }` |
| `GET` | `/api/music/library/folders` | | `{ folders: [{ path, display, exists }], custom, online_lookup }` |
| `PUT` | `/api/music/library/folders` | `{ folders?, online_lookup? }` | Sets the folders (`~/...`, absolute paths in the home, `/media`, `/run/media`, `/mnt`) and starts a scan; tracks outside them leave the index |
| `GET` | `/api/music/artists` | `q?` | `{ artists: [{ name, albums, tracks, cover_url }] }` |
| `GET` | `/api/music/albums` | `q?, artist?, genre?, sort? (name, artist, year, added), limit?` | `{ albums: [{ name, artist, year, tracks, duration_ms, cover_url, genre }] }` |
| `GET` | `/api/music/album` | `name, artist?` | `{ name, artist, tracks }` in disc and track order |
| `GET` | `/api/music/tracks` | `q?, artist?, album?, album_artist?, genre?, folder?, favorites?, ids? (comma separated, order kept), sort? (album, title, artist, added, plays, recent), limit?, offset?` | `{ tracks, count }` |
| `GET` | `/api/music/tracks/:id` | | one track |
| `POST` | `/api/music/open` | `{ path }` or `{ paths: [] }` | Files handed over from the Files app: home-relative, `~/...` or absolute paths of audio files or folders (a folder stands for the audio under it, at most 500 files). A file already indexed comes back as it is; a new one is indexed on the spot (tags, duration, cover; no online lookup) and, when it lies outside the library folders, flagged `external` so it stays out of the library views. Paths outside the home, removable media and the library folders (symlinks followed) answer `400`; a single missing file `404`, a single non-audio file `400` (in a list both are skipped). `{ tracks, count, skipped }` |
| `GET` | `/api/music/genres` | | `{ genres: [{ name, tracks, albums, cover_url }] }` |
| `GET` | `/api/music/folders` | `path?` | Without `path` the library roots; with it, its sub-folders that hold music and its tracks |
| `GET` | `/api/music/search` | `q, limit?` | `{ tracks, albums, artists }` |

A track is `{ id, title, artist, album, album_artist, genre, year, track_no,
disc_no, duration_ms, bitrate, ext, cover_url, play_count, last_played,
favorite, path, folder, folder_display, stream_url, found }`. Display fields
prefer the file's tags and fall back to what the online lookup found; `found`
holds the lookup's own values (for "Save found tags").

## Audio and covers

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/music/stream/:id` | A streamed Discover track answers `302` to its source's URL. A file: the track's audio with its content type. `Range: bytes=a-b` answers `206` with `Content-Range` (at most 2 MB a response), an unsatisfiable range `416`; without a range a file up to 64 MB comes whole. `Accept-Ranges: bytes` always |
| `GET` | `/api/music/cover/:key` | A cover from the cache (`{home}/.cache/liteaura-music/covers`), by content hash; long cache lifetime |

## Favourites, history, playlists

| Method | Path | Body | Answer |
|---|---|---|---|
| `POST` | `/api/music/favorites` | `{ track_ids or track_id, on? }` | `{ changed, favorite }` |
| `GET` | `/api/music/recent` | | `{ tracks }` recently played, newest first |
| `POST` | `/api/music/played` | `{ track_id }` | Counts a play (the window sends it after 30 s or half the track) |
| `GET` | `/api/music/playlists` | | `{ playlists: [{ id, name, tracks, duration_ms, cover_url, updated_at }] }` |
| `POST` | `/api/music/playlists` | `{ name, track_ids? }` | `{ id }` |
| `GET` | `/api/music/playlists/:id` | | `{ id, name, tracks }` |
| `PUT` | `/api/music/playlists/:id` | `{ name?, track_ids? }` | Renames, or replaces the order |
| `DELETE` | `/api/music/playlists/:id` | | `{ deleted }` |
| `POST` | `/api/music/playlists/:id/tracks` | `{ track_ids, position? }` | `{ added }` |
| `POST` | `/api/music/playlists/:id/remove` | `{ positions? , track_ids? }` | `{ removed }` |

## Lookups and tags

| Method | Path | Body | Answer |
|---|---|---|---|
| `POST` | `/api/music/lookup` | `{ track_ids or track_id, album?, artist? }` | Looks the tracks up on MusicBrainz now (cached answers count). `{ report: { asked, found, covers, tracks, busy }, tracks }` |
| `POST` | `/api/music/tags` | `{ track_id, apply_found?, title?, artist?, album?, album_artist?, genre?, year?, track_no?, disc_no? }` | Writes the tags into the file. Only on the user's explicit request |

## Now playing

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/music/state` | What the window last reported, with the position advanced while it plays; `kind: "none"` after six hours without a report |
| `POST` | `/api/music/state` | `{ kind (track, station, none), playing, track_id, title, artist, album, station, stationuuid, cover_url, position_s, duration_s, volume, muted, shuffle, repeat, queue_length, queue_index }` |

## Radio

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/music/radio/search?q=&tag=&country=&limit=&offset=` | Stations from Radio Browser (votes ranking, broken streams hidden), each with `favorite` and `countrycode`. An empty `q` lists the most voted; `tag` a genre, `country` an ISO 3166-1 code (exact), `offset` the next page |
| `GET` | `/api/music/radio/nowplaying?url=` | The ICY title of a stream. `url` is guarded: public `http(s)` hosts only, every resolved address globally routable and pinned on the client |
| `GET` | `/api/music/radio/artwork?title=` | `{ artist, title, artwork }`: the ICY title split and the cover from MusicBrainz and the Cover Art Archive |
| `GET` | `/api/music/radio/stations?list=favorites\|recent` | The user's favourite or recently played stations |
| `POST` | `/api/music/radio/played` | `{ stationuuid, name, stream_url, favicon, tags, country, codec, bitrate }`: joins the recent list |
| `POST` | `/api/music/radio/favorite` | `{ station, on? }` |

## Discover

| Method | Path | Body or query | Answer |
|---|---|---|---|
| `GET` | `/api/music/discover/sources` | | `{ sources: [{ id, name }], genres, moods, collections }`; Jamendo only with the user's key |
| `GET` | `/api/music/discover/browse` | `source (audius, archive, jamendo), view? (trending, playlists, featured), q?, genre?, mood?, collection? (live, 78rpm, netlabels, audio), lang? (the desktop language), limit?, offset?` (the next page; the Archive turns it into a page of `limit`) | `{ source, tracks, collections }`. A track is `{ id, source, source_id, title, artist, album, genre, track_no, duration_s, artwork, license, license_url, page_url, stream_url, downloadable, favorite, artist_id }` (`artist_id` is the artist's page as a collection id, empty for the Archive); a collection `{ id, source, title, artist, year, artwork, tracks, license, license_url, page_url }`. Jamendo without a key: `400` |
| `GET` | `/api/music/discover/collection` | `id` (`archive:i:...`, `audius:p:...`, `jamendo:a:...`, or an artist: `audius:u:...`, `jamendo:r:...`) | `{ collection, tracks }`; an artist is a collection with their name as the title, their picture, their page and their tracks, most played first (up to 100) |
| `POST` | `/api/music/discover/resolve` | `{ ids }` (track or collection ids) | Stores them as playable rows and answers `{ tracks, count }` as library tracks (with `source`, `discover_id`, `license`, `license_url`, `page_url`, `downloadable`, and the source's `stream_url`) |
| `POST` | `/api/music/discover/download` | `{ id }` (discover track id) or `{ track_id }` (a stored row) | Asks the source again; when the licence allows it, saves `~/Music/<Artist>/<Album or Discover>/<Title>.mp3`, writes the tags and the licence, indexes it. `{ track, path, tagged }`; otherwise `400` with the reason |
| `GET` | `/api/music/discover/settings` | | `{ jamendo: { configured, masked, developer_url } }`; the key itself never comes back |
| `PUT` | `/api/music/discover/settings` | `{ jamendo_client_id }` (empty to remove) | Stores the user's own Jamendo client ID (6 to 64 letters and digits) |
| `POST` | `/api/music/discover/jamendo/test` | `{ client_id? }` (or the saved one) | `{ ok, error? }` from one tiny Jamendo request |

The window calls no external service itself for data: Radio Browser, MusicBrainz and
the Cover Art Archive are reached by the plugin, which sends the User-Agent
MusicBrainz asks for. Station streams play straight from the station, which is
why the shell's `media-src` admits `http:` and `https:`
(`web/js/tests/cspRadioHosts.test.mjs`). Discover tracks play the same way
from Audius, archive.org and Jamendo's storage host, and their artwork loads
straight into `<img>` (`img-src` admits `https:`); no core change was
needed.
