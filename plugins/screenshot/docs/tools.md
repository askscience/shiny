# Screenshot agent tools

Registered by `src/tools/mod.rs`; the skill is `skills/screenshot.md`.
`shot_id` defaults to the newest shot everywhere except `screenshot_delete`.

| Tool | Params | Does |
|---|---|---|
| `screenshot_take` | `mode?` (`full`, `window`, `region`), `window?`, `delay?` (0, 3, 5, 10) | Only asks: returns `pending: true` with the request. `web/hud.js` shows a confirmation; the shot is taken (marked `by_assistant`) only when the user accepts. |
| `screenshot_list` | `limit?` (10) | The recent shots: `shot_id`, `mode`, `window`, `width`, `height`, `output_size`, `annotations` (one line each), `saved_path`, `created_at`. |
| `screenshot_annotate` | `shot_id?`, `add?: [item]`, `crop?` (`null` removes), `undo?: N`, `clear?` | Edits the annotation list (see routes.md for items). |
| `screenshot_save` | `shot_id?`, `folder?` (inside home), `name?` | Writes the annotated PNG; returns `path`, `home_path`. |
| `screenshot_copy` | `shot_id?` | The annotated PNG on the X clipboard. |
| `screenshot_open` | `shot_id?`, `in?` (`editor`, `image`) | `hud.js` opens the Screenshot editor or the Image app (saving first). |
| `screenshot_delete` | `shot_id`, `delete_file?` | Removes it from the history; the saved file only with `delete_file`. |

## Confirmation pattern

The same as Capture's recording: the tool cannot read the screen. Its
outcome reaches the page as an `agent:actions` event; `hud.js` (loaded
whenever the plugin is installed, so it works with the window closed) asks
"The assistant wants to take a screenshot of … Take it?" and runs the normal
capture flow on yes.

## Images

The model never sees the picture: tool results are text and the agent has no
image input. `screenshot_take` tells the model so, and the skill asks it to
place annotations from the user's directions and the shot's size.
