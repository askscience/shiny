# Feeds plugin

News and podcasts for LiteAura: RSS 2.0, RSS 1.0 (RDF), Atom and JSON Feed
subscriptions, fetched and parsed in the plugin process (pure Rust), stored
in SQLite with FTS5 search, read in a three-pane window (feeds, items,
article) that stacks on a phone, and podcasts played in the same window
with resume, speed, an Up next queue and offline downloads. `feeds_*` and
`podcasts_*` tools give the assistant the same powers.

| | |
|---|---|
| Plugin name | `feeds` |
| Runtime | `process` (`bin/shiny-plugin-feeds`), never idle-stopped (background refresh and downloads) |
| Category | `Media` |
| Crate | `shiny-feeds-plugin` |
| Tables | `feeds_folders`, `feeds_feeds`, `feeds_items`, `feeds_gone`, `feeds_settings`, `feeds_items_fts` (FTS5) |
| Web surface | `web/plugin.js` + `web/model.js` + `web/plugin.css` (prefix `feeds-*`), `web/hud.js` (notifications) |
| Status | in the plugin catalogue |

## What it adds

- The tools ([tools.md](tools.md)) and the skill `skills/feeds.md` ("what's
  new in my news?", "summarise this article", "play the latest episode of…").
- The `/api/feeds` routes ([routes.md](routes.md)).
- The Feeds window ([window.md](window.md)) and `web/hud.js`, which turns new
  items of feeds with notifications on into desktop notifications.
- **Desktop widget** "Headlines": the latest titles of all feeds or one,
  with source and age; a tap opens the article ([window.md](window.md#widget)).

## Modules

| File | Role |
|---|---|
| `src/parse.rs` | Feed parser on `roxmltree` (RSS 2/RDF/Atom, iTunes, Media RSS, Dublin Core, `content:encoded`) and `serde_json` (JSON Feed 1.x). Charset detection (BOM, header, XML declaration via `encoding_rs`), HTML entities in XML fixed up, lenient dates (RFC 3339, RFC 2822 with zone names or a wrong weekday, common naive formats), durations, stable GUIDs (guid, link, enclosure, else a hash). |
| `src/html.rs` | Tolerant HTML tokenizer and tree, text conversion and the allow-list sanitizer: only safe tags and attributes survive, links get `target=_blank rel=noopener noreferrer`, images become lazy and go through the image proxy, scripts, styles, forms and event handlers are dropped with their content. |
| `src/extract.rs` | Full-text extraction (Readability-like) for feeds that only carry a teaser. |
| `src/discover.rs` | Feed autodiscovery (`<link rel=alternate>`, then common paths) and OPML read/write. |
| `src/fetch.rs` | HTTP: conditional fetches (`ETag`, `Last-Modified`), size caps, the image proxy fetch (no private addresses, no SVG). |
| `src/store.rs` | SQLite: feeds, folders, items, retention, read/star/played state, queue, downloads, FTS5 queries. |
| `src/service.rs` | Subscribe flow, OPML import/export, the refresher loop, downloads to `~/Podcasts`. |
| `src/suggest.rs` | Starter feeds per language (it, en, de, fr, es; English as fallback). Never auto-subscribed. |
| `src/routes.rs`, `src/tools/mod.rs` | HTTP routes and agent tools over the same store. |

## Refresh

A background loop (started in `on_load`) fetches the feeds that are due,
four at a time, then sleeps until the next one is due (at most a minute, or
until woken by a subscribe/import/settings change). Each feed is fetched
every `refresh_minutes` (default 30) with its validators; a `304` only
reschedules. Errors back off (doubling, capped at a day; `Retry-After` is
respected) and are shown on the feed. Items dated before the retention
window arrive already read, so a podcast with years of episodes does not
start with hundreds of unread items.

Retention: read, unstarred items older than `keep_days` (default 30) are
removed, and each feed keeps at most `keep_items` (default 300); starred,
queued, downloaded or partly played items are kept. Both have per-feed
overrides. Removed GUIDs are remembered (`feeds_gone`) so they do not come
back on the next fetch.

## Podcasts

An item with an audio or video enclosure is an episode. The window plays it
with the shared controls and saves the position every 10 seconds, on pause
and when closing; near the end it counts as played and leaves the queue.
Downloads run in the plugin process to `~/Podcasts/<podcast>/<date> <title>.<ext>`
(the OS home of the account, else the virtual home), via a `.part` file,
with progress; a downloaded episode plays from `/api/feeds/items/:id/file`
(range requests). Unsubscribing deletes its downloads.

## Privacy

Images in articles load through `/api/feeds/img` (setting
`proxy_images`, on by default), so sites do not see the reader. The image
proxy and the fetcher refuse loopback and private addresses typed by hand.
The HTTP client sends a generic user agent.

## Tests

`cargo test -p shiny-feeds-plugin` (parser, sanitizer, extraction, OPML,
store, routes and tools); `cargo test -p shiny-feeds-plugin -- --ignored`
fetches every starter feed and an article from the network.
`node plugins/feeds/web/model.test.mjs` covers the window's pure helpers;
`node plugins/feeds/web/widget.test.mjs` the Headlines widget (sizes,
empty and unavailable, opening an article, the feed setting, reloads).
