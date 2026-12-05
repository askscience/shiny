# Feeds: routes

All routes are declared in [`src/plugin.rs`](../src/plugin.rs) and handled in
[`src/routes.rs`](../src/routes.rs). They need a signed-in user and answer
`{ success, data }` (except the file, image and OPML export responses).

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/api/feeds` | | Overview: `feeds` (with `unread`, `total`, `error`), `folders`, `counts` (`unread`, `starred`, `podcasts`, `queue`, `downloads`, `all`), `settings`, `search` (FTS5 available). |
| POST | `/api/feeds/subscribe` | `{ url, folder_id?, folder?, title?, pick_first? }` | `{ feed, existed }`, or `{ choices: [{url,title}] }` when a page offers several feeds. `url` may be a site (autodiscovery) or `feed://`. |
| GET | `/api/feeds/suggestions` | `?lang=it` | `{ suggestions: [{title,url,kind,lang,subscribed}] }`. |
| POST | `/api/feeds/refresh` | `{ feed_id? }` | `{ feeds, new_items, errors: [{feed_id,title,error}], overview }`. |
| GET | `/api/feeds/opml` | | The subscriptions as OPML 2.0 (`text/x-opml`, folders as outlines). |
| POST | `/api/feeds/opml` | `{ opml }` or the raw XML | `{ added, skipped, overview }`; the new feeds are fetched in the background. |
| GET / PUT | `/api/feeds/settings` | `{ refresh_minutes?, keep_days?, keep_items?, speed?, mark_on_scroll?, proxy_images? }` | The settings. |
| POST | `/api/feeds/folders` | `{ name }` | `{ folder_id, name }` (an existing folder of that name is reused). |
| PUT / DELETE | `/api/feeds/folders/:id` | `{ name }` | Rename / delete (its feeds move to the top level). |
| GET | `/api/feeds/subs/:id` | | One feed. |
| PUT | `/api/feeds/subs/:id` | `{ title?, folder_id?, notify?, full_text?, keep_days?, keep_items?, url? }` | The updated feed (`""` title = the feed's own, `""` folder = none, `0` keep = default). |
| DELETE | `/api/feeds/subs/:id` | | `{ deleted, removed_files }`; items and downloads go too. |
| GET | `/api/feeds/items` | `?view=unread\|all\|starred\|podcasts\|queue\|downloads\|history&feed_id=&folder_id=&q=&limit=&offset=&since=` | `{ items, count, offset, counts }`, newest first; `q` is an FTS5 search (prefix, accents ignored) or a `LIKE` fallback. |
| POST | `/api/feeds/items/mark` | `{ item_ids, read?, starred?, played? }` | `{ changed, counts }`. |
| POST | `/api/feeds/items/mark-all` | `{ feed_id?, folder_id?, before? }` | `{ changed, counts }`. |
| GET | `/api/feeds/items/:id` | | The item with `content_html` (sanitized, images proxied when the setting is on) and `media` for episodes. Remembers the item as the one open in the window (for `feeds_read` without an id). |
| POST | `/api/feeds/items/:id/extract` | | Fetches the article page, extracts the main text, stores it; returns the item. |
| PUT | `/api/feeds/items/:id/position` | `{ position, duration? }` | The item summary; near the end the episode becomes played and leaves the queue. |
| POST / DELETE | `/api/feeds/items/:id/download` | | Starts (background) / cancels or deletes a download; returns the item summary. |
| GET | `/api/feeds/items/:id/file` | `Range` | The downloaded episode, served in 2 MB ranges. |
| GET | `/api/feeds/queue` | | `{ queue }` (Up next, in order). |
| POST | `/api/feeds/queue` | `{ op: add\|next\|remove\|move\|clear, item_id?, index? }` | `{ queue }`. |
| GET | `/api/feeds/notifications` | | `{ items: [{item_id,feed_id,feed_title,title}] }`: new unread items of feeds with notifications on, marked delivered. Read by `web/hud.js` (when pushed, or polled on servers without push). |
| GET | `/api/feeds/img` | `?u=<url>` | Image proxy: http(s) only, no private hosts, `image/*` except SVG, 12 MB cap, cached a day, `nosniff`. |
