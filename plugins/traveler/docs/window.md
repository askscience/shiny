# Traveler — window surface

The traveler plugin ships **no `web/plugin.js`**. Its visual surfaces are
**core-hosted**, because the map, dock and HUD predate/extend the plugin and are
shared with the core travel services:

| Surface | Owner | Notes |
|---|---|---|
| Leaflet map window | core | `web/js/map.js`; core supplies a context-menu entry *Center on my position*. |
| Navigator HUD | core | `web/js/navigator.js` + `navigationApi.js`; consumes `NavigationSession` from either side. |
| Saved-places HUD menu | core | Top HUD. |
| Destination insight cards | core | `web/js/insights/*` + `src/services/insights`. |
| **Artifact cards** | plugin | The `show_artifact`/`update_artifact` tools emit cards rendered by the artifact panel/dock. |

The plugin does emit `web/icon.svg` for its identity icon (tray/launcher),
and a desktop widget (see [Widget](#widget)). The
map window is the "core-hosted window" case described in
[plugin UI conventions](../../../PLUGINS.md) — a plugin can be chrome/window-
integrated rather than owning a tile.

## Widget

`web/widgets.json` offers one desktop widget, `trip` ("Trip"), drawn by
`web/widget.js` with `web/widget.css` (prefix `traveler-w-`); its strings
are in `web/i18n/<lang>.json` (26 languages, widget keys only). Sizes:

| Size | Shows |
|---|---|
| 2x2 | The active trip's name in the head (or "Traveler"), with the speed as an accent pill while moving; the place name (two lines), its area, and the distance covered today. |
| 4x2 (default) | The place on the left; today's distance, large, on the right with the speed under it while moving. |
| 4x4 | The same on top; under it the last diary entry: its date, title and text (markdown marks dropped), or "No diary entries yet". |

Data, all core routes (the plugin has no HTTP routes of its own):

- `GET /api/trips/active`: the trip's name.
- `GET /api/locations?since=<local midnight, UTC>&limit=2000`: today's
  points; the newest is the position, and the distance is the sum of the
  steps between them (steps under 3 m or over 30 km are GPS noise and left
  out). With no point today, `GET /api/locations?limit=1` gives the last
  one ever, shown with "Last seen 2 hours ago" once older than ten minutes.
- `GET /api/map/reverse`: the place name, cached per ~100 m in memory and
  in `localStorage["traveler.widget.places"]` (40 places), so Nominatim is
  asked only after a real move.
- `GET /api/diary?limit=1`: the last entry, only at 4x4.
- The `gps:update` window events of `web/js/gps.js` (the map window's
  browser geolocation): the position and the speed between reloads.

Where the positions come from: `web/js/gps.js` watches the browser's
geolocation while the map window is open and stores a point every 30 s
while a trip is active. The server's gpsd reader (`src/services/gpsd.rs`,
with a mock walk round Paris when no gpsd answers) is not exposed over
HTTP, so its positions do not reach the widget. The speed shows when the
newest fix is under three minutes old and faster than about 3 km/h.
Units are formatted by `Intl.NumberFormat` in the user's language.

It reloads every minute while the desktop is visible. A tap anywhere opens
Traveler (the map window). Empty: "No position yet", with a button that
opens it. No settings.

## Map tiles

The map draws OpenStreetMap's own tiles (`tile.openstreetmap.org`), which need
no API key. The page loads them from the server, `GET /api/map/tiles/:z/:x/:y`
(`src/api/map_tiles.rs`): pages send no `Referer`, and OSM's tile usage
policy blocks anonymous browser requests. The server identifies itself with
a `Shiny/<version>` User-Agent, uses at most two downloads at a time and
caches tiles for 14 days in `$MAP_TILES_CACHE_DIR` (default
`~/.cache/shiny/map-tiles`), serving an old tile when OSM can't be reached. OSM has a single light style: the dark theme inverts its lightness
in CSS (`.map-tiles-dark` in `web/css/app.css`), and the window's ambient rim
samples the centre tile and inverts it the same way (`sampleMapGlow` in
`web/js/tiles.js`). CARTO basemaps were used before, but they now answer
every tile with an "API KEY REQUIRED" image.

## Artifact cards

A card is an [`Artifact`](../../../crates/shiny-plugin-sdk/src/artifacts.rs)
rendered inside its owning context and saved to the user's artifact store with
the `plugin: "traveler"` tag. Types: `travel_plan`, `site_info`, `poi_list`,
`route_preview`, `monument_info`, `tour_plan`; optional `days[]`, `route`,
`coordinates`, `geometry`, `narrative` and `theme`.

## See also

- [Plugin UI & theming](../../../PLUGINS.md)
- [Travel domain](../../../docs/core/travel.md)
- [Themes & icons](../../../docs/core/themes-icons.md)
