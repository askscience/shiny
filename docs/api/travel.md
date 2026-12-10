# API — travel

All routes require auth. These routes are served by **core** (not the traveler
plugin) so the map/dock/REST work even before the plugin is activated. See
[travel domain](../core/travel.md) and the
[traveler plugin docs](../../plugins/traveler/docs/README.md).

---

## Trips

| Method | Path | Body / query | Purpose |
|---|---|---|---|
| `GET` | `/api/trips` | — | List the user's trips. |
| `POST` | `/api/trips` | `{ name, description? }` | Create a trip. |
| `GET` | `/api/trips/active` | — | The active trip (or null). |
| `GET` | `/api/trips/:id` | — | Get one trip. |
| `PUT` | `/api/trips/:id` | `{ name?, description? }` | Update a trip. |
| `POST` | `/api/trips/:id/start` | — | Start the trip (status `active`). |
| `POST` | `/api/trips/:id/end` | — | End the trip (status `ended`). |
| `GET` | `/api/trips/:id/stats` | — | Distance/duration statistics. |
| `GET` | `/api/trips/:id/route` | — | Ordered GPS points. |

## Locations & GPS

| Method | Path | Body / query | Purpose |
|---|---|---|---|
| `POST` | `/api/locations` | `{ latitude, longitude, altitude?, speed?, heading?, accuracy?, trip_id? }` | Submit a GPS point (attaches to the active trip when omitted). |
| `GET` | `/api/locations` | `?trip_id=&limit=` | Query points. |

`GET /api/gps` returns the computer's gpsd fix (`{ available, connected, mock, fix: { lat, lon, alt, speed, heading, accuracy, time, age_ms } }`); without gpsd `available` is false. There is no invented position (`SHINY_GPS_MOCK=1` is for development).

`POST /api/gps/smooth` takes one raw report `{ lat, lon, accuracy?, speed?, heading? }` (any source) and answers the steady position to draw, `{ lat, lon, accuracy, speed, heading, still, rejected }`: Kalman-filtered, outliers dropped, held while standing still. One filter per traveller, shared with `POST /api/navigate/progress` (which also takes `heading` and answers `position`, the puck on the route). See [core/travel.md](../core/travel.md).

## Maps (OpenStreetMap)

| Method | Path | Query | Purpose |
|---|---|---|---|
| `GET` | `/api/map/search` | `?q=&limit=` | Geocode (Nominatim). |
| `GET` | `/api/map/reverse` | `?lat=&lon=` | Reverse geocode. |
| `GET` | `/api/map/directions` | `?from_lat=&from_lon=&to_lat=&to_lon=&profile=&lang=&alternatives=&avoid=&via=&units=` | Directions (Valhalla, OSRM fallback for cars): `{ provider, profile, instructions_lang, routes: [{ distance_m, duration_s, summary, geometry, bbox, steps }] }`, fastest first. |
| `GET` | `/api/map/route` | `?from_lat=&from_lon=&to_lat=&to_lon=&profile=&lang=` | One route in the older shape (agent tools). |
| `GET` | `/api/map/poi` | `?lat=&lon=&amenity=&radius=` | Named places nearby, nearest first (Overpass); `amenity` is a value or an allowed `key=value` tag. |
| `GET` | `/api/map/vector/*` | — | OpenFreeMap styles, tiles, fonts and sprites, cached on disk. |
| `GET` | `/api/map/tiles/:z/:x/:y` | — | OpenStreetMap tile (PNG), fetched by the server and cached on disk. |

## Navigation

| Method | Path | Query | Purpose |
|---|---|---|---|
| `GET` | `/api/navigate/start` | destination / coordinates | Start turn-by-turn navigation; returns a `NavigationSession` (polyline + steps + remaining distance/time). |

## Diary

| Method | Path | Body / query | Purpose |
|---|---|---|---|
| `GET` | `/api/diary` | — | List entries. |
| `GET` | `/api/diary/:date` | — | Read one date (`YYYY-MM-DD`). |
| `GET` | `/api/diary/search` | `?q=` | Search entries. |
| `POST` | `/api/diary/generate` | `{ date? }` | Generate an entry (Ollama). |

## Insights

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/insights/context` | Destination insight cards (weather, events, trip context). |

---

## Agent tools (traveler plugin)

The AI-facing tools (`create_trip`, `list_trips`, `get_trip`, `get_active_trip`,
`start_trip`, `end_trip`, `trip_stats`, `submit_location`, `list_locations`,
`trip_route`, `navigate_to`, `map_search`, `map_reverse`, `map_route`,
`map_poi`, `plan_trip`, `list_diary`, `get_diary`, `search_diary`,
`generate_diary`, `show_artifact`, `update_artifact`) are registered by the
`traveler` plugin, and documented in
[plugins/traveler/docs/tools.md](../../plugins/traveler/docs/tools.md).

## Graceful degradation

| Missing | Effect |
|---|---|
| GPSD | Mock GPS. |
| Nominatim / OSRM / Overpass | Map/geo endpoints error. |
| Ollama | `/api/diary/generate` fails. |
| `traveler` plugin | No AI travel tools; REST/map/dock still work. |
