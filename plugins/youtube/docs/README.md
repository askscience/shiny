# YouTube plugin

Watch YouTube videos inside the app. The AI can search YouTube and start
playback; the YouTube window embeds the player and suggests what to watch next.

> Replaced by [Videos](../../videos/docs/README.md) since LiteAura 0.4.5
> (`replaces = ["youtube"]` there): a server that installs Videos removes
> this plugin and Videos reads its history once. Kept for older servers.

| | |
|---|---|
| Plugin name | `youtube` |
| Category | `Media` |
| Version / API level | `0.1.2` / `1` |
| Runtime | `process` |
| Crate | `shiny-youtube-plugin` |
| Database | `migrations/001_youtube_library.sql`: `youtube_history`, `youtube_queue`, `youtube_playlists`, `youtube_playlist_items` |
| Web surface | `plugins/youtube/web/plugin.js` (prefix `youtube-*`) |

## What it adds

- The `youtube_search` / `youtube_play` / `youtube_suggest` tools, plus
  `youtube_history` / `youtube_queue` / `youtube_playlists` for the library
  ([tools.md](tools.md)).
- `/api/youtube/{search,suggest,categories,home}` routes and the library
  routes under `/api/youtube/{history,queue,playlists}` ([routes.md](routes.md)).
- A local library: watch history (every play, last 500, removable or
  cleared), a play queue that advances when a video ends, and playlists.
- The YouTube window: an embedded player plus a homepage with topic chips and
  "For you" shelves ([window.md](window.md)).

## No API key

Search scrapes YouTube's public `ytInitialData` JSON (see
[architecture.md](architecture.md)); playback loads
`youtube.com/embed/<id>`. No API key or quota is needed.

## Source layout

```
plugins/youtube/
├── plugin.toml
├── skills/youtube.md
├── migrations/001_youtube_library.sql
├── src/{lib,plugin,routes,tools/mod,youtube_client,suggest,library}.rs
└── web/{plugin.js,plugin.css,icon.svg,i18n/}
```

## Related

[architecture](architecture.md) · [tools](tools.md) · [routes](routes.md) ·
[window](window.md) · [plugin system](../../../docs/plugins/README.md).
