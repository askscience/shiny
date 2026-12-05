# Feeds: agent tools

Defined in [`src/tools/mod.rs`](../src/tools/mod.rs); the model reads
[`skills/feeds.md`](../skills/feeds.md). Every tool uses the same store as
the window. A `feed` parameter accepts the feed id, its exact title or URL,
a unique part of the title, or the site's host.

| Tool | Params | Does |
|---|---|---|
| `feeds_list` | `{}` | Subscriptions with unread counts, folders and totals. |
| `feeds_subscribe` | `{ url, folder?, title? }` | Subscribes to a feed or a site (autodiscovery); returns the feed, or `choices` when a site has several feeds. |
| `feeds_unsubscribe` | `{ feed }` | Removes a feed with its items and downloads. |
| `feeds_update` | `{ feed, title?, folder?, notify?, full_text?, keep_days?, keep_items? }` | Changes one subscription (notifications, full-text extraction, retention). |
| `feeds_folders` | `{ op: list\|create\|rename\|delete, name?, new_name? }` | Folders. |
| `feeds_items` | `{ filter?, feed?, folder?, query?, since_hours?, limit? }` | Items newest first (default unread, 20, max 100) with `item_id`, excerpt and episode state. |
| `feeds_read` | `{ item_id?, full?, max_chars?, mark_read? }` | The article's text (default 12000 chars); fetches the full page when the feed text is short or `full` is set; without `item_id` the article open in the window. Marks it read unless `mark_read: false`. |
| `feeds_mark` | `{ item_ids, read?, starred?, played? }` or `{ all: true, feed?, folder?, older_than_hours? }` | Read, star, played; mark all read. |
| `feeds_refresh` | `{ feed? }` | Fetches now; returns new item and error counts. |
| `feeds_suggest` | `{ lang? }` | Starter feeds for a language (default the conversation's); subscribes nothing. |
| `feeds_opml` | `{ op: import\|export, path? }` | OPML file in the home (default `feeds.opml`); paths stay inside the home. |
| `feeds_settings` | `{ refresh_minutes?, keep_days?, keep_items?, speed?, mark_on_scroll?, proxy_images? }` | Reads (no params) or changes the settings. |
| `podcasts_play` | `{ item_id?, podcast?, query?, from_start? }` | Plays an episode in the window (resume position; the head of Up next without params). Returns `play_url`, `start_at`. The model also calls `show_plugin`. |
| `podcasts_control` | `{ op: pause\|resume\|stop\|next\|seek\|skip\|speed, value? }` | Controls the window's player; `speed` is saved. |
| `podcasts_queue` | `{ op?: list\|add\|next\|remove\|move\|clear, item_id?, index? }` | Up next. |
| `podcasts_download` | `{ item_id, delete? }` | Background download to `~/Podcasts/<podcast>/`, or deletes it. |

Every tool has a translatable status line (`step_ui`, keys
`plugin.feeds.steps.*`).

The window listens to `agent:actions`: `podcasts_play` loads the episode in
the player (kept pending until the window is mounted when the window opens
in the same reply), `podcasts_control` drives the player, and any other
`feeds_*` outcome reloads the sidebar and the list (`feeds_subscribe`
selects the new feed, `feeds_read` opens the article it read).
