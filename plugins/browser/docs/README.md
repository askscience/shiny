# Browser plugin

The `browser` plugin adds a **web browser window** to Shiny. The window chrome
(tab strip, toolbar, address bar, downloads/history/bookmarks popovers and the
home surface with a bookmark grid + related news) is HTML shipped by the
plugin; the **page itself is rendered by the shell** in a web view inside its
own scene at the page's real origin, so
anti-bot challenges (Cloudflare) pass and cookies/TLS belong to the page, not a
rewriting proxy. The plugin owns the window's sessions, browsing history and the
news recommender, and it runs the **server half** of the shared ad-block engine
(fetch + compile the lists into a cache the shell reads).

> Read [`../../../docs/plugins/README.md`](../../../docs/plugins/README.md) for
> the plugin model and [`architecture.md`](architecture.md) for this plugin's
> internal data flows.

## Overview

| Field | Value |
|---|---|
| Plugin name | `browser` |
| Category | `Web` |
| Capabilities | `open-urls` — the default link handler for the whole app |
| Version | `0.2.8` (`min_host = "0.3.6"`) |
| `api_level` | `1` |
| `entry_symbol` | `shiny_plugin_entry` |
| Author | `shiny` |
| Migrations dir | `migrations/` |
| Skills dir | `skills/` |
| Web dir | `web/` |
| Crate | `shiny-browser-plugin` (lib `shiny_browser_plugin`, `cdylib` + `rlib`) |

## Manifest

`plugin.toml`:

```toml
name = "browser"
version = "0.2.8"
# Page fullscreen needs the 0.3.6 shell.
min_host = "0.3.6"
api_level = 1
runtime = "process"
entry_symbol = "shiny_plugin_entry"
description = "Browse the web inside Shiny — an adblocked window with a bookmark start page, downloads, incognito and news"
summary = "Browser: adblock-filtered web browsing with a bookmark start page, download manager, incognito tabs and related-news cards"
author = "shiny"
migrations_dir = "migrations"
skills_dir = "skills"
web_dir = "web"
category = "Web"
capabilities = ["open-urls"]
```

`BrowserPlugin::manifest()` returns the same fields in Rust
(`plugins/browser/src/plugin.rs`), with `entry_symbol` = `PLUGIN_ENTRY_SYMBOL`
and `target_triple`/`signature` = `None`.

## What it adds to core

| Contribution | Detail |
|---|---|
| Persona fragment | `"a web navigator; open pages and search the web in the browser window"` |
| Skill markdown | `skills/browser.md`, embedded via `include_str!` and advertised to the LLM |
| Context line | Enables `browser_open` / `browser_search` / `browser_read` and mentions the bookmark + news home surface |
| Agent tools | `browser_open`, `browser_search`, `browser_read`, `browser_find`, `browser_zoom`, `browser_print` (bridged via `tools::bridged`) |
| REST routes | 37 routes under `/api/browser/*`, all `auth` |
| Migrations | `002` to `009` creating `liteaura_history`, `browser_settings`, `browser_downloads`, `browser_bookmarks`, `browser_vault`, `browser_passwords`, `browser_site_zoom` |
| Window surface | `web/plugin.js` + `web/plugin.css` + `web/icon.svg`, served at `/plugins/browser/` |
| Desktop widget | `web/widgets.json` + `web/widget.js` + `web/widget.css`: "Bookmarks", the bookmarks as favicon tiles with a web search at 4x sizes (see [`window.md`](window.md#bookmarks-widget)) |
| Link handler | `capabilities = ["open-urls"]` — the default target of core's `web/js/linkRouter.js`; links clicked anywhere in the app open here as new tabs (see [`window.md`](window.md)) |
| `on_load` work | Idempotent schema repairs (`history`, `settings`, `downloads`, `bookmarks`, `vault`) and a background ad-filter load |
| Persona/window identity | `data-plugin="browser"`, route namespace `browser`, artifact owner `browser` |

`on_load` runs on the plugin's own runtime for the async half
(`shiny_plugin_sdk::rt::spawn`); the schema repairs are synchronous so no bridge
is needed. See [`architecture.md`](architecture.md) for why.

## Dependencies

| Dependency | Why |
|---|---|
| `shiny-plugin-sdk` | Plugin trait, routes, tools, DB, `rt`, ODT/ODS/ODP codecs for other plugins |
| `shiny-filter` | The shared ad-block engine: fetch/compile lists, impersonating HTTP client, request classification |
| `shiny-filter-core` (transitively) | The light engine the shell links; this plugin uses the `shiny-filter` side |
| `axum` | `Request`/`Response` types for bridged route handlers |
| `tokio` (`rt-multi-thread`, `net`, `sync`, `time`) | Plugin runtime for routes/tools and `tokio::fs` |
| `serde` / `serde_json` / `semver` / `uuid` / `url` | Serialization, version, ids, URL parsing |
| `futures` | `join_all` over concurrent per-topic news fetches |
| `chrono` | Interest-profile decay and related-news recency |
| `parking_lot` | The compiled-filter slot and the per-topic news cache (RwLock/Mutex) |
| `tracing` | Best-effort failure logging |
| `argon2` / `aes-gcm` / `getrandom` / `zeroize` / `base64` | The password vault: Argon2id key stretching, AES-256-GCM sealing, key hygiene |
| `reqwest` | Confirms the login password with core's `POST /api/auth/verify-password` over loopback |

### Runtime environment variables

| Variable | Effect |
|---|---|
| `SEARXNG_URL` | A self-hosted SearXNG instance overrides any named search engine for searches **and** the news shelf |
| `ADFILTER_DIR` | Overrides the compiled-filter cache directory |
| `XDG_DATA_HOME` / `HOME` | Fallback cache dir: `$XDG_DATA_HOME/shiny/adfilter` or `~/.local/share/shiny/adfilter` |
| `LITEAURA_ADFILTER_DIR` (shell side) | Where the shell looks for the compiled cache the plugin writes |

## Database tables

The first four tables are **best-effort**: every read/write swallows DB errors
and logs at `debug`/`warn`, so a broken plugin-owned database never stops
browsing. The vault's two tables are not: a login that silently failed to save
is worse than an error, so their failures reach the window.
There is no foreign key; `traveler_id` is the core account id.

| Table | Migration | Purpose | Key columns |
|---|---|---|---|
| `liteaura_history` | `002` | Navigation log and interest-profile raw material | `id`, `traveler_id`, `url`, `mode`, `query`, `created_at` |
| `browser_settings` | `003` (+`005`) | Per-user shield, incognito echo, search engine | `traveler_id` PK, `adblock`, `incognito`, `search_engine`, `updated_at` |
| `browser_downloads` | `004` | Persisted download lifecycle rows | PK (`traveler_id`,`id`), `url`, `host`, `file_name`, `file_path`, `mime`, `total`, `received`, `state`, `error`, `incognito`, timestamps |
| `browser_bookmarks` | `006` | Per-user saved pages | `id` PK, `traveler_id`, `url`, `title`, `created_at` |
| `browser_vault` | `007` | One per account: Argon2id salt/cost and the data key sealed under the login password | `traveler_id` PK, `salt`, `m_cost`, `t_cost`, `p_cost`, `wrapped_key`, timestamps |
| `browser_passwords` | `007` | Saved logins, each one sealed JSON document (site, username, password, note) | `id` PK, `traveler_id`, `sealed`, timestamps |

`mode` is one of `page` (address-bar navigate), `text`, `visit` (an in-page
click) or `news_click` (a click on a recommended card). `query` stores the raw
typed search phrase. The history table is deliberately named `liteaura_history`
(not `browser_history`) to avoid stranding existing installs; migration `002`
drops the stale `browser_history` table.

## Source layout

| File | Responsibility |
|---|---|
| `src/lib.rs` | Module list and `pub use plugin::BrowserPlugin` |
| `src/plugin.rs` | `BrowserPlugin`, manifest, route/tool registration, `on_load` repairs, entry symbol |
| `src/routes.rs` | All 22 handlers, `normalize_input`/`Target`, query helpers, download-dir resolution |
| `src/tools/mod.rs` | `browser_open`, `browser_search`, `browser_read`, `page_artifact`, `resolve_target` |
| `src/fetch.rs` | Page → readable text (`text`, `html_to_text`, `ACCEPT_HTML`) |
| `src/filter.rs` | Server half of the ad-filter engine (`get`, `rules`, `extra_filters`, `ensure_loaded`, `reload`, `document_blocked`) |
| `src/history.rs` | History read/write, schema repair, `HistoryRow`, migration tests |
| `src/settings.rs` | Per-user settings, `SEARCH_ENGINES`, `search_url` |
| `src/downloads.rs` | Download upsert/list/remove/clear |
| `src/bookmarks.rs` | Bookmark add/list/remove with URL dedupe |
| `src/suggest.rs` | Address-bar inline completion and suggestions from bookmarks, history and past searches |
| `src/preview.rs` | Link preview fetch/parse with SSRF guard + TTL cache |
| `src/sessions.rs` | In-memory tab sessions (bounded to 64) |
| `src/news.rs` | Interest profile, topic selection, engine HTML parsing, ranking, home shelf |
| `src/sites.rs` | Most visited sites, RSS/Atom feed discovery + parsing, site cards for the shelf |
| `src/vault.rs` | Password vault: key wrapping, unlock/idle lock/throttle, sealed entries, bulk import, origin matching |
| `src/import.rs` | Import from other browsers: installed profiles' history and bookmarks, password CSV and bookmarks HTML |
| `src/widevine.rs` | Protected content: downloads the Widevine module (Mozilla's list, Google's file, SHA-512 checked) for the shell |
| `web/plugin.js` | The window surface (chrome + native-view IPC + core occluder holes + home shelf + tab switcher) |
| `web/passwords.js` | The password manager popover and the page scripts that fill/read login forms |
| `web/passwords.test.mjs` | Page-script checks: origin guard, field choice, events, escaping, watching a form, strong passwords |
| `web/login-assist.js` | Saving a submitted login, filling the saved one, suggesting a strong password, on the tab's load events |
| `web/login-assist.test.mjs` | When a login is offered, updated, filled or left alone |
| `web/import-panel.js` | "Import from another browser" (main menu) |
| `web/address-suggest.js` | The address bar's inline completion and suggestion list |
| `web/address-suggest.test.mjs` | Inline tail, deleting, stale replies, arrows/Enter/Escape |
| `web/import-panel.test.mjs` | Profiles imported by id, files, the locked-vault resume |
| `web/plugin.css` | Layout-only styles, scoped under `.browser-tile` |
| `web/icon.svg` | Theme-aware flame glyph (`ui/launcher`) |
| `web/plugin.smoke.mjs` | Node DOM-shim smoke test of the window surface |

## Build, packaging, install

```bash
# Build the plugin cdylib (debug or release).
cargo build -p shiny-browser-plugin
cargo build --release -p shiny-browser-plugin
```

A plugin archive is a directory (or `.zip`/`.tar.gz`) containing at minimum
`plugin.toml` and the cdylib. For the browser plugin that is:

```
browser/
├── plugin.toml
├── libshiny_browser_plugin.so      # target/<profile>/libshiny_browser_plugin.so
├── migrations/*.sql
├── skills/browser.md
└── web/{plugin.js,plugin.css,icon.svg}
```

Install on a running server:

```bash
curl -X POST https://<host>/api/plugins/install \
  -H "Authorization: Bearer <token>" \
  -F file=@browser.zip
```

### Development notes

- The loader unpacks installed plugins under `PLUGINS_DIR` (default
  `data/plugins/<name>/`). Core serves each installed plugin's `web_dir`
  verbatim at `/plugins/<name>/` (`src/api/mod.rs` → `ServeDir`), registered for
  every manifest at startup but **read from disk per request**, so editing
  `data/plugins/browser/web/plugin.js` on an installed copy is picked up without
  a restart. To iterate against a live tree, copy `plugins/browser/web/` into
  `data/plugins/browser/web/` after each change.
- The window is registered by core; the plugin's `web/plugin.js` default export
  is `{ name, icon, mount, unmount, getElement, wireEvents, contextMenu }`.
- The smoke test needs no browser:

  ```bash
  node --experimental-vm-modules plugins/browser/web/plugin.smoke.mjs
  ```

- Rust tests cover the pure logic (URL normalization, engine URL building,
  HTML→text, preview parsing/SSRF, news tokenizer/ranking, schema/migration
  consistency):

  ```bash
  cargo test -p shiny-browser-plugin
  ```

- The ad filter is fetched and compiled in the background on load; the compiled
  `engine.dat` + `engine.json` are written to `ADFILTER_DIR` (or the per-user
  data dir) for the shell to restore. `POST /api/browser/filter/refresh`
  re-downloads and recompiles live.

## Tools (summary)

| Tool | Params | Returns | Code |
|---|---|---|---|
| `browser_open` | `url` (or `query`/`q`) | `{ url }` + `browser_page` artifact | `src/tools/mod.rs` |
| `browser_search` | `query` (or `q`) | `{ query, url }` + `browser_page` artifact | `src/tools/mod.rs` |
| `browser_read` | `url` (or `query`), `max_chars?` | `{ url, text, chars, truncated }` | `src/tools/mod.rs` |

Full detail in [`tools.md`](tools.md).

## Routes (summary)

| Method | Path | Tag |
|---|---|---|
| GET | `/api/browser/state` | `browser_state` |
| GET | `/api/browser/sessions` | `browser_sessions` |
| POST | `/api/browser/session` | `browser_session_create` |
| POST | `/api/browser/session/close` | `browser_session_close` |
| POST | `/api/browser/navigate` | `browser_navigate` |
| GET | `/api/browser/history` | `browser_history` |
| POST | `/api/browser/history/clear` | `browser_history_clear` |
| POST | `/api/browser/history/record` | `browser_history_record` |
| GET | `/api/browser/bookmarks` | `browser_bookmarks` |
| POST | `/api/browser/bookmarks/add` | `browser_bookmark_add` |
| POST | `/api/browser/bookmarks/remove` | `browser_bookmark_remove` |
| GET | `/api/browser/news` | `browser_news` |
| POST | `/api/browser/news/click` | `browser_news_click` |
| POST | `/api/browser/preview` | `browser_preview` |
| GET | `/api/browser/settings` | `browser_settings` |
| POST | `/api/browser/settings` | `browser_settings_set` |
| GET | `/api/browser/filter` | `browser_filter` |
| POST | `/api/browser/filter/refresh` | `browser_filter_refresh` |
| GET | `/api/browser/downloads` | `browser_downloads` |
| POST | `/api/browser/downloads/event` | `browser_download_event` |
| POST | `/api/browser/downloads/remove` | `browser_download_remove` |
| POST | `/api/browser/downloads/clear` | `browser_downloads_clear` |
| GET | `/api/browser/vault` | `browser_vault` |
| POST | `/api/browser/vault/unlock` | `browser_vault_unlock` |
| POST | `/api/browser/vault/lock` | `browser_vault_lock` |
| POST | `/api/browser/vault/reset` | `browser_vault_reset` |
| GET | `/api/browser/passwords` | `browser_passwords` |
| POST | `/api/browser/passwords/check` | `browser_password_check` |
| POST | `/api/browser/passwords/reveal` | `browser_password_reveal` |
| POST | `/api/browser/passwords/save` | `browser_password_save` |
| POST | `/api/browser/passwords/remove` | `browser_password_remove` |
| GET | `/api/browser/import/sources` | `browser_import_sources` |
| POST | `/api/browser/import/profile` | `browser_import_profile` |
| POST | `/api/browser/import/file` | `browser_import_file` |

Full detail in [`routes.md`](routes.md).

## Desktop search

The Browser takes part in the launcher's search (`search = "titles"` in
`plugin.toml`, see [desktop-search.md](../../../docs/core/desktop-search.md))
with bookmarks only. History, downloads, the password vault and passwords are
never offered. `src/search.rs` turns a bookmark into an item: its title (or
its address), the host as the subtitle, the full address as the body and
`{ "url": address }` to open it. `src/bookmarks.rs` sends each change as it is
written (`add`, `remove`); an import saves its rows with `bookmarks::save` and
sends them in one update. The full list answers a rebuild. The window opens a
picked bookmark in a new tab (`onPluginFocus` and `takeSearchHandOff` in
`web/plugin.js`, which reuse `openCoreUrl`); only `http` and `https` addresses
are accepted from the hand-off.

## Cross-references

- [`architecture.md`](architecture.md) — module map and data flows.
- [`tools.md`](tools.md), [`routes.md`](routes.md), [`window.md`](window.md).
- [`../../../docs/plugins/README.md`](../../../docs/plugins/README.md),
  [`../../../docs/plugins/architecture.md`](../../../docs/plugins/architecture.md).
- [`../../../crates/shiny-filter/src/lib.rs`](../../../crates/shiny-filter/src/lib.rs),
  [`../../../crates/shiny-filter-core/src/lib.rs`](../../../crates/shiny-filter-core/src/lib.rs),
  [`../../../crates/liteaura/src/browse.rs`](../../../crates/liteaura/src/browse.rs).
- [`../../../web/js/nativeOccluders.js`](../../../web/js/nativeOccluders.js) —
  core HTML that must punch through a native page's mask.
- [`../../../docs/core/desktop.md`](../../../docs/core/desktop.md) for the
  scene host for the page items.

## Find in page, zoom and print

- **Find in page** (Ctrl+F, the menu, the right-click menu, or `browser_find`):
  a small bar under the toolbar with the match counter, previous/next
  (Shift+Enter / Enter, or Shift+Ctrl+G / Ctrl+G) and close (Escape).
- **Zoom** (Ctrl + `=` / `-` / `0`, the menu's zoom row, or `browser_zoom`):
  the ladder 25% to 300% (any 25% to 500% through the tool), remembered per
  site in `browser_site_zoom` (`GET`/`POST /api/browser/zoom`).
- **Print** (Ctrl+P, the menu, or `browser_print`): Chromium renders the page
  into a spool PDF (`POST /api/print/spool`) and the shell's print dialog
  (core `printDialog.js`, [api/print.md](../../../docs/api/print.md)) opens on
  it: a printer, or *Save as PDF*, which keeps the old copy in Files →
  Downloads. A host without the print service saves to Downloads directly.

The page is a native view, so each feature has two paths (see
[`window.md`](window.md#find-zoom-and-print)): native shell ops when the shell
lists them in `window.__liteauraCaps` (`viewFind`, `viewZoom`, `viewPrint`), and
page scripts through the existing `runJs` op otherwise (`window.find` plus a
text walk for the count, CSS `zoom` for the size). Printing has no script path
and says so until the shell supports it. Keys typed while the page itself has
focus reach the shell, not the window: the shell's key filter forwards Ctrl+F,
Ctrl+G, Escape while finding, the zoom keys, Ctrl+P and Print Screen as a
`shortcut` view event, which runs the same handler as a key typed in the window
(on an older shell the shortcuts work while the window's own chrome has focus,
and the menu always works).

## Protected content (DRM)

Streaming sites (Netflix, Disney+, Prime Video, Spotify's web player) need
the Widevine module. Google does not allow anyone to ship it, so LiteAura
fetches it the way Firefox does, and it is **on by default**:

- `src/widevine.rs` starts with the plugin (`on_load`). It reads Mozilla's
  `widevinecdm.json` (the list Firefox uses) for the current Linux x86_64
  build, downloads the CRX3 file from Google's hosts only, checks its
  SHA-512, and unpacks the library, manifest and licence in Chrome's layout
  into `$XDG_DATA_HOME/shiny/widevine/<version>/` (default
  `~/.local/share/shiny/widevine`, `WIDEVINE_DIR` overrides it). A version
  counts once its `.complete` marker is written; older versions are removed.
  When the list cannot be read and nothing is installed, a pinned build is
  tried instead.
- While offline it retries every ten minutes; once installed it checks the
  list once a day and installs a newer version.
- The shell (`crates/liteaura/src/widevine.rs`) looks in the same directory
  before Qt starts and passes the newest complete library to Chromium with
  `--widevine-path`. Chromium reads its switches once, so a fresh download
  works from the next start of the shell.
- The browser menu's **Protected content (DRM)** switch (`drm` in
  `/api/browser/settings`) turns it off by writing an `off` file there; the
  module stays on disk so turning it back on needs no download. Both
  processes run as the same user, as with the ad-filter cache.

Widevine on Linux is level L3 (software), so Netflix streams at up to 720p,
as in Chrome and Firefox on Linux.
