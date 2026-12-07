# YouTube — window surface

[`web/plugin.js`](../web/plugin.js), class prefix `yt-*`.

```js
export default {
  name: 'youtube',
  mount: mountYoutubeTile,
  unmount: unmountYoutubeTile,
  getElement: getYoutubeTileElement,
  wireEvents: wireYoutubeEvents,
  contextMenu: youtubeContextMenu,
};
```

## Layout

Editorial (the Dusk/Ink skin; styles in the `YouTube plugin window` block of
`web/css/tiles.css`):

- **Window bar** (`data-window-bar`, merged with the window controls), laid
  out like every window (`docs/core/ui-components.md`, Window layout): the
  sections **Home**, **History**, **Queue** and **Playlists** (`segmented`,
  icons `ui/home`, `ui/history`, `ui/list`, `ui/list-ordered`, `data-keep`;
  icons alone on a phone), the shared search pill, then **Refresh results**
  (`ui/refresh`, a `toolButton`). Home while a video plays stops it.
- **Hero** (only while a video plays) — the 16:9 embed (true black, small
  radius, no shadow; capped at ~60 % of the window height), a large display
  title and a mono `CHANNEL · DURATION` meta line, and an `ui/arrow-left`
  icon that returns to the previous grid. Wide, the hero arrives with
  `cardEnter` each time a video starts.
- **Panes** — the hero and the browse surface (chips + grid) are a
  `paneStack`: wide, the hero sits above the grid; in a window up to 700px or
  on a phone, playing a video slides the player in over the grid, its info
  row is the pane bar (the shared Back leads it; the hero's own arrow hides)
  and the "Up next" label and grid move in under the player. Back — the
  pane's button, Escape, the phone's Back, the edge swipe — stops the video
  and restores the previous grid, as the Back pill did.
- **Chips** — the idle homepage adds the user's top categories as shared
  `chip()`s under the bar.
- **Grid label**: no page title for a section (the switch names it). It
  shows content only: an open playlist's name, a category, "UP NEXT ·
  BECAUSE YOU WATCHED …" while a video plays (mono uppercase, a changed
  label decodes in), and the view's actions on its right.
- **Cells** — a rounded 16:9 thumbnail box with the duration as a dark media
  badge, then the title (body) and a mono meta line (number · channel) below,
  as in Files. The video playing gets an ink outline. Grids and homepage
  shelves cascade in with `listReveal`; shelf titles are mono uppercase with a
  muted count and open the whole category.

## Behaviour

- An embedded player loads `https://www.youtube.com/embed/<id>` when a video
  plays.
- The **home** surface (shown when idle) lists topic chips and a shelf of
  12 videos per category, loaded from `/api/youtube/home` and
  `/api/youtube/categories`; it refreshes after each search/watch.
- `wireYoutubeEvents` listens for agent playback so an AI play starts the
  embed, follows the library tools (`youtube_history`, `youtube_queue`,
  `youtube_playlists`) and listens for the embed's state messages; `unmountYoutubeTile` tears down the player.

## Library: history, queue, playlists

- Three of the bar's sections open library views in the browse grid:
  **History**, **Queue** and **Playlists** (an open playlist keeps
  Playlists selected). The grid label gets the view's icon actions on its right: clear history;
  play or clear the queue; new playlist; and inside a playlist play, rename,
  delete and back to all playlists. Empty views show an `emptyState`.
- Every video card has a menu, from its `ui/more` corner button (always
  visible on touch) or a right-click: Play, Play next, Add to queue, Add to
  playlist (a submenu with every playlist and New playlist…), and in a library
  view Remove from history / queue / playlist.
- Each play is posted to `/api/youtube/history`.
- The embed loads with `enablejsapi=1`; after it loads the window posts the
  IFrame API `listening` message, and when the player reports state 0 (ended)
  the next queued video plays (`/api/youtube/queue/next`). The player row
  shows `+` (add the playing video to a playlist or the queue) and, while the
  queue is not empty, a Next button.
- Back from the player returns to the library view it was opened from.
- Layout additions live in `web/plugin.css` (loaded by the window).

## Notes

- The window opens automatically on playback, so the AI does not call
  `show_plugin`.
- No API key or quota: search scrapes `ytInitialData` server-side.

## Development

The app serves the installed copy at `data/plugins/youtube/web/`; copy or
reinstall after editing.
