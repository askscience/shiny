# Videos: agent tools

Seven tools, registered in `src/tools/mod.rs`. Playback happens in the
window: the tools that play or control return what to do and the window acts
on the `agent:actions` event (see [window.md](./window.md)).

| Tool | What it does | Params |
|---|---|---|
| `videos_play` | Plays videos in the Videos window, resuming where the user left off. | one of `video_ids`, `discover_ids`, `path`/`paths` (files or folders in the home), `show` (+ `season?`, `episode?`; alone: the next episode to watch), `list`, `folder`, `view` (`continue`, `recent`, `favorites`, `unwatched`, `films`), `query`; plus `start_at_s?`, `fullscreen?` |
| `videos_control` | Controls the player. | `command`: `play`, `pause`, `toggle`, `stop`, `next`, `previous`, `seek` (`value` seconds), `forward`/`back` (`value` seconds, default 10), `volume` (`value` 0 to 100), `mute`, `unmute`, `fullscreen`, `exit_fullscreen`, `speed` (`value` 0.25 to 3), `subtitles` (`value` `off` or a language) |
| `videos_now_playing` | What is playing: title, show, position, length, volume, speed, fullscreen, subtitles. | none |
| `videos_search` | Searches the user's videos or lists a view; returns videos with ids and matching shows. | `query?`, `view?` (also `added`), `show?`, `limit?` |
| `videos_discover` | Finds free, legal videos to stream. | `source?` (`archive` default, `peertube`, `commons`, `nasa`), `query?`, `view?` (the source's categories), `limit?` |
| `videos_lists` | Watch later and the user's lists. | `action` (`list`, `show`, `add`, `remove`, `create`, `delete`), `list?`, `name?`, `video_ids?`/`discover_ids?` |
| `videos_library` | The folders, the library's size, scans. | `action` (`status`, `scan`, `set_folders` with `folders`), `full?` |

`videos_play` answers `{ label, count, video_ids, start, fullscreen,
videos, start_at_s? }`; `discover_ids` are resolved into rows first, so the
window always plays row ids. `videos_control` answers `{ command, value }`.

The skill text the assistant reads is `skills/videos.md`.
