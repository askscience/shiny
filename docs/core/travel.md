# Travel domain (core)

The travel domain covers **trips**, **GPS tracking**, **OpenStreetMap**
geocoding/routing/POIs, **turn-by-turn navigation**, **diaries** and
**destination insight cards**. It is split between **core** and the
[`traveler` plugin](../../plugins/traveler/docs/README.md): the REST API, the
third-party clients, the GPSD bridge and every frontend surface live in core;
the agent tools, the planner and the narrative pipeline live in the plugin.
Both write the same SQLite tables, so a user sees one coherent domain.

Core services: [`gpsd.rs`](../../src/services/gpsd.rs),
[`osm.rs`](../../src/services/osm.rs) (a thin re-export of the
[`shiny-osm`](../../crates/shiny-osm) crate shared with the traveler plugin),
[`navigation.rs`](../../src/services/navigation.rs),
[`diary_gen.rs`](../../src/services/diary_gen.rs),
[`insights/`](../../src/services/insights).
Core API: [`trips.rs`](../../src/api/trips.rs),
[`locations.rs`](../../src/api/locations.rs),
[`diary.rs`](../../src/api/diary.rs),
[`insights.rs`](../../src/api/insights.rs).
Models: [`src/models/`](../../src/models). Tables: `trips`, `locations`,
`diary_entries` (migration
[`001_init.sql`](../../migrations/001_init.sql)).

---

## Trips

A trip has a name, an optional description, `start_time`/`end_time`, and a
`status` (`planned` / `active` / `ended`). The lifecycle is
create → start → (GPS points accrue) → end. `trip_stats` aggregates distance and
duration from the trip's locations; `trip_route` returns the ordered points.

| Method | Path | Purpose |
|---|---|---|
| `GET` / `POST` | `/api/trips` | List / create trips. |
| `GET` | `/api/trips/active` | The currently active trip. |
| `GET` / `PUT` | `/api/trips/:id` | Get / update a trip. |
| `POST` | `/api/trips/:id/start` · `/end` | Start / end a trip. |
| `GET` | `/api/trips/:id/stats` | Distance/duration statistics. |
| `GET` | `/api/trips/:id/route` | Ordered GPS points. |

## Locations & GPS

Positions come from three sources, chosen in Traveler's settings
(`web/js/gps.js`, preference `gps.source`):

- **This device**: the browser's geolocation, which on a phone is the
  phone's own GPS.
- **Computer GPS**: [`GpsdService`](../../src/services/gpsd.rs) reads **gpsd**
  on `GPSD_HOST:GPSD_PORT` (default `127.0.0.1:2947`) and keeps the latest
  2D/3D fix; `GET /api/gps` returns it (`available` only for a fix younger than
  30 s, with accuracy from gpsd's `eph`). It reconnects every 5 to 60 s, so a
  receiver plugged in later is found. There is no invented position: without
  gpsd the route answers `available: false`. `SHINY_GPS_MOCK=1` reports a
  moving test position, for development only.
- **Set by hand**: a place the user picked ("I am here"), used when no live
  source answers.

`Automatic` (the default) prefers the device on a phone and the computer's
GPS elsewhere, and falls back to the other.

Raw positions wander by a few metres from report to report, even standing
still. The Traveler window never draws them as they come: every report goes
to the server, which keeps one
[`shiny_osm::smooth::Smoother`](../../crates/shiny-osm/src/smooth.rs) per
traveller ([`services::position`](../../src/services/position.rs)):

- a constant-velocity Kalman filter in local metres, each report weighted by
  the error it declares; its motion noise is low slow (a steady puck) and
  grows with speed (a car's turn is not lagged);
- outliers dropped: a report over 100 m of error, one three times worse
  than the recent ones, or one that would need over 75 m/s; three in a row
  are believed (a tunnel exit) and the filter starts again there, as after
  a minute without reports;
- standing still (under 0.6 m/s over the last 8 s, until 1 m/s) holds the
  position while new reports stay inside its error circle, and holds the
  heading, which otherwise comes from the receiver's course at speed or the
  way made over the last seconds.

Outside navigation the window posts each report to `POST /api/gps/smooth`;
during it `POST /api/navigate/progress` does the same and the guide follows
the steady position. The puck then glides to each answer over the camera's
follow time instead of jumping. While a trip is active the
window posts a point every 30 s.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/gps` | Latest gpsd fix (`{ available, connected, mock, fix }`). |
| `POST` | `/api/gps/smooth` | One raw report `{ lat, lon, accuracy?, speed?, heading? }`; the steady position `{ lat, lon, accuracy, speed, heading, still, rejected }`. |
| `POST` / `GET` | `/api/locations` | Submit / query GPS points (`trip_id`, `limit`). |
| `GET` | `/api/trips/:id/route` | Trip route. |

## Maps (OpenStreetMap)

[`OsmService`](../../src/services/osm.rs), the shared `shiny-osm` client,
fronts the public OSM services:

- **Nominatim**: geocoding (`/api/map/search?q=`) and reverse geocoding
  (`/api/map/reverse?lat=&lon=`).
- **Valhalla** (FOSSGIS, `valhalla1.openstreetmap.de`): directions for
  `car`, `bike` and `foot`, up to two alternatives, roads to avoid (tolls,
  motorways, ferries) and turn-by-turn instructions written by Valhalla in
  the interface language (`/api/map/directions`). Routes come fastest first.
  For cars, OSRM answers when Valhalla is down (its steps carry no text).
- **Overpass**: named places near a point, nearest first
  (`/api/map/poi?amenity=&radius=&lat=&lon=`). `amenity` is an OSM amenity
  value or a `key=value` tag among amenity, tourism, shop, leisure and
  historic; anything else is refused, so it can never change the query.
- **OpenFreeMap**: the vector map (styles, tiles, fonts, sprites), served
  through `/api/map/vector/*` ([`map_vector.rs`](../../src/api/map_vector.rs)):
  the page may only talk to its own origin. Only known path shapes are
  forwarded; tiles and styles are cached in `~/.cache/shiny/map-vector`, and
  a stale copy is served when OpenFreeMap cannot be reached.

These are public, rate-limited services: if one is unreachable its endpoints
error rather than returning junk.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/map/search` | Geocode a place name. |
| `GET` | `/api/map/reverse` | Reverse-geocode coordinates. |
| `GET` | `/api/map/directions` | Directions with steps (`from_lat`, `from_lon`, `to_lat`, `to_lon`, `profile`, `lang`, `alternatives`, `avoid`, `via`, `units`). |
| `GET` | `/api/map/route` | One route in the older shape (the agent's tools). |
| `GET` | `/api/map/poi` | Nearby places. |
| `GET` | `/api/map/vector/*` | OpenFreeMap assets, cached. |
| `GET` | `/api/map/tiles/:z/:x/:y` | Raster OSM tile (the map without WebGL), cached in `~/.cache/shiny/map-tiles`. |

## The map window

The map is the Traveler plugin's own window (`plugins/traveler/web/plugin.js`,
see [its docs](../../plugins/traveler/docs/window.md)): Explore, Directions,
Trips and Saved, drawn with MapLibre (`web/vendor/maplibre`) in a Light,
Dark or Colour style. Core keeps no map code; the rest of the desktop hands
places to it through [`web/js/travelerLink.js`](../../web/js/travelerLink.js)
(`showPlaceInTraveler`, `directionsInTraveler`, `navigateInTraveler`), and a
card shown in the chat marks its place in an open Traveler window
(`traveler:preview`).

## Navigation

Turn-by-turn guidance runs on the server.
[`shiny_osm::guidance`](../../crates/shiny-osm/src/guidance.rs) snaps each
reported position onto the route, finds the next maneuver and the distance
to it, the distance and time left, notices a detour (two reports in a row
off the line, beyond 45 m plus the fix's error) and picks the line to say:
the first instruction, then for each maneuver one early cue, one close cue
and one at the turn, each once, at distances that grow with the speed.
[`services::guidance`](../../src/services/guidance.rs) keeps one session per
traveller and asks for a new route from where they are after a detour (at
most every 8 s). The window only draws and speaks what comes back.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/navigate/guide` | Start: `{ route_index }` (a route of the last `/api/map/directions` answer) or `{ from, to, profile }`; with `lang`, `avoid`. |
| `POST` | `/api/navigate/progress` | One raw position `{ lat, lon, speed?, accuracy?, heading? }`, steadied first; answers the progress, `position` (where to draw the traveller: on the route, turned with it, until a detour), `speak`, and `route` after a detour. |
| `GET` | `/api/navigate/guide` | The session in progress (a reloaded window resumes it). |
| `POST` | `/api/navigate/stop` | End it. |
| `GET` | `/api/navigate/start` | The assistant's `navigate_to`: a `NavigationSession` the window turns into guidance. |

## Diaries

[`DiaryGenerator`](../../src/services/diary_gen.rs) writes Markdown diary
entries for a day from the day's trip, GPS points, weather and (via Ollama) a
narrative. The daily cron is configured by `DIARY_AUTO_GENERATE` and
`DIARY_GENERATE_TIME` (see [`main.rs`](../../src/main.rs) `spawn_diary_cron`);
the plugin's `generate_diary`/`generate` tools can produce one on demand.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/diary` | List entries. |
| `GET` | `/api/diary/:date` | Read one date. |
| `GET` | `/api/diary/search?q=` | Search entries. |
| `POST` | `/api/diary/generate` | Generate an entry (Ollama). |

## Insights & artifacts

[`src/services/insights/`](../../src/services/insights) builds **destination
insight cards** (weather via Open-Meteo, local events, trip context) returned by
`GET /api/insights/context`. The `traveler` plugin emits richer **artifact
cards** (`travel_plan`, `site_info`, `poi_list`, `route_preview`,
`monument_info`, `tour_plan`) that render inside the plugin's window/dock. See
[artifacts](../api/chat-agent.md#artifacts) and the
[traveler docs](../../plugins/traveler/docs/README.md).

## Plugin relationship

Core keeps the **REST API, third-party clients, the GPS bridge and the
guidance**; the window is the plugin's. The `traveler` plugin adds the 22 agent tools, the trip planner
(`plan_trip`) and the diary/story pipeline that the model calls. The plugin
registers **no routes of its own** — core serves the domain REST. See
[traveller plugin docs](../../plugins/traveler/docs/README.md) and
[PLUGINS.md §20 item 6](../../PLUGINS.md).

## Graceful degradation

| Missing | Effect |
|---|---|
| GPSD | No computer position; the device or a hand-set place is used. |
| Nominatim / Valhalla / Overpass / OpenFreeMap | Their endpoints error; cached map tiles still draw. |
| Ollama | Diary generation fails; tracking still works. |
| `traveler` plugin | No AI travel tools; the map/dock/REST still work. |
