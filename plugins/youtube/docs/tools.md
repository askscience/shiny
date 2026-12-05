# YouTube — agent tools

| Tool | Params | Returns / behaviour |
|---|---|---|
| `youtube_search` | `{ query, limit? }` (default 8) | Videos with title, channel, duration, thumbnail, `video_id`; each also becomes a tappable card. |
| `youtube_play` | `{ video_id, title?, channel?, thumbnail? }` or `{ query }` | Starts playback in the YouTube window. With a query it plays the first search hit. |
| `youtube_suggest` | `{ video_id?, title?, channel?, query?, limit? }` | Recommendations ranked by keyword overlap, same-channel affinity and watch history. |
| `youtube_history` | `{ action?: list\|remove\|clear, limit?, video_id? }` | The local watch history. `youtube_play` records into it too. |
| `youtube_queue` | `{ action?: list\|add\|next\|remove\|clear, video_id?, title?, query?, play_next? }` | The play queue. `next` returns `play`, which the window starts. |
| `youtube_playlists` | `{ action?: list\|create\|rename\|delete\|items\|add\|remove\|play, playlist?, name?, video_id?, query? }` | Local playlists; `add` creates a missing playlist; `play` fills the queue and returns `play`. |

The window follows these through the `agent:actions` event: a returned `play`
starts the video, a returned `queue` updates the Next button, and an open
library view reloads.

## Guidance (from [`skills/youtube.md`](../skills/youtube.md))

- Prefer `youtube_play` when the user clearly wants to hear/watch something
  specific; use `youtube_search` when they want to browse or pick.
- Use `youtube_suggest` for "what should I watch", "more like this",
  "something similar" — or after playing, when the user wants more of the same.
- The YouTube window opens automatically when playback starts — no need to call
  `show_plugin`.
- Every search and watch feeds the window home; the AI does not need to
  describe that.

## Registration

Wrapped with `bridged(..)` in [`src/plugin.rs`](../src/plugin.rs).
