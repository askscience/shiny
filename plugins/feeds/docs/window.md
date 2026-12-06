# Feeds: the window

[`web/plugin.js`](../web/plugin.js) with pure helpers in
[`web/model.js`](../web/model.js) (tested by `model.test.mjs`) and the layout
in [`web/plugin.css`](../web/plugin.css). All controls come from `web/ui`;
icons from the catalogue; strings from `web/i18n/*.json`.

## Layout

Three panes in a `paneStack`:

| Pane | Content |
|---|---|
| `feeds` | Smart views (Unread, All, Starred, Podcasts, Up next, Downloads; the last three only when they have something) with counts, then **Subscriptions**: folders (fold with the chevron, click the name for the folder's items) and feeds with icon or initial, unread count and a warning mark when a feed keeps failing. Right-click: mark all read, refresh, feed settings, open website, unsubscribe; folders: mark read, rename, delete. |
| `items` | No title or count (the rail shows the view, feed or folder and its unread count); the rows: unread dot, feed, age, length or time left for episodes, star, title, excerpt, thumbnail, progress bar; episodes have Play and Download buttons (the download button shows progress, done, or retry). Pages of 50 load while scrolling; pull to refresh on touch. Right-click: read/unread, star, open original, mark older as read, and for episodes play next, Up next, played. |
| `article` | Bar: star, read/unread, open original (in the Browser via `openUrl`), load the full article (feeds with teasers only), and for episodes Up next and download. Then the feed name, title, author and date, an episode card (artwork, Play/Resume, time left) and the sanitized content. Links open in the Browser. |

Wide windows show the three side by side; at 760 px or less, or on a phone,
they stack (feeds, then items, then article) with the shared Back. On a phone
there is no bottom action bar: the window bar keeps its actions as icons.

The views and subscriptions are the window's sections and stay in the rail,
so the window bar (`.feeds-bar[data-window-bar]`) holds, in the shared order,
the search (`searchBar`, FTS5 on the server; searching while the list is
stacked away slides it in) and then the actions: **Add a feed** (the one
labelled action, kept when the bar folds), then Mark all as read, Refresh
and Settings as icons. In a window 520 px wide or less the search takes a
line of its own.

## Reading

Opening an article marks it read. With **Mark as read while scrolling**
(on by default) rows that leave the top of the list are marked read in
batches (an `IntersectionObserver` on the list; hidden panes are ignored).

Keys (outside text fields): `j` / `k` next / previous item, `s` star, `m`
read/unread, `o` or `v` open the original, `r` refresh, `Shift+A` mark all
read, `/` search, `Space` play/pause.

## Adding feeds

The add dialog takes a site or feed address and a folder (or a new one).
When the site offers several feeds they are listed to pick from. Below, the
starter suggestions for the interface language subscribe with one tap. An
empty window shows the same suggestions; nothing is subscribed by itself.

## Settings

Window settings: refresh interval, how long read articles stay, articles
per feed, playback speed, mark while scrolling, load images through
LiteAura (the proxy), OPML import (file picker) and export (Files or a
download). Per feed (right-click, Feed settings): name, address, folder,
notifications for new articles (off by default), full articles, retention
overrides, refresh, open website, unsubscribe.

## Player

A bar at the bottom of the window: artwork, title and podcast (click to
open the episode), back 15 s, play/pause, forward 30 s, the seek slider and
time, speed (cycles 0.75x to 3x, saved), Up next and close. Video episodes
show the picture above the bar. The position is saved every 10 seconds, on
pause, on close and on unload; an episode resumes where it stopped. When an
episode ends it is marked played and the next one in Up next starts.
Playback belongs to the window: closing the window stops it.

## Notifications

[`web/hud.js`](../web/hud.js) runs while the plugin is installed: 30 s after
load (and when the page becomes visible) it reads
`/api/feeds/notifications` and shows one notification per feed with a
**Read** action that opens the window on the newest item. On a server with
push (`plugin-notify`, see
[process-plugins.md](../../../docs/plugins/process-plugins.md#host-calls-push-notifications))
the background refresher pings each account after a refresh that brought
such items (`host::notify`, kind `info`), and the module reads the route at
once instead of polling; it also reads it when the push stream reconnects.
On an older server it polls every 3 minutes.
