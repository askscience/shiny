# Photos editor: agent tools

Five tools, all registered as `bridged(...)` in `src/plugin.rs` and implemented
in `src/tools/mod.rs`. Every tool is scoped to the requesting user and writes
through the plugin's DB. Image ids accept either the **UUID** or the **exact
title** (case-insensitive).

Shared helpers:

- `resolve_or_latest(pool, user_id, id_or_title)`: `resolve_image_id`, or the most recently updated image when no id is given (get/edit/export, never delete).
- `resolve_image_id(pool, user_id, id_or_title)`: tries `id` then
  `lower(title) = lower(…) ORDER BY updated_at DESC LIMIT 1`.
- `operations_param(req)`: accepts `operations: [...]` or a single
  `operation: {...}`, else `BadRequest`.

All successes return an `ActionOutcome::ok(action, data)`; the JSON shown below
is the `data` payload.

| Tool | Aliases | Step label | Purpose |
|---|---|---|---|
| `image_list` | `list_images`, `images` | Listing images… | List the user's images. |
| `image_get` | `get_image`, `image_info` | Reading image… | Metadata for one image. |
| `image_edit` | `apply_effect`, `apply_filter`, `image_undo`, `image_crop`, `image_annotate` | Editing image… | Apply ordered operations as one undoable step. |
| `image_export` | `export_image`, `save_image_as`, `image_save_copy` | Saving a copy… | Save a PNG / JPEG / WebP copy to Pictures. |
| `image_delete` | `delete_image`, `remove_image` | Deleting image… | Delete an image (`confirm:true`). |

> Older aliases (`edit_image`, `transform_image`, `add_layer`, `merge_layer`,
> `flatten_image`, …) no longer resolve: the layer model and the stock-preset
> op behind them are gone.

---

## `image_list`

- **Params:** `{}`
- **Returns:** `{ "images": [ { "image_id", "title", "width", "height", "updated_at" } ], "count": N }` (limit 100, newest first).
- **Humanize:** `Found N images`.

## `image_get`

- **Params:** `{ "image_id"?: string, "fonts"?: bool }`: id or exact title; without it, the most recently updated image (`resolve_or_latest`).
- **Returns:** `{ "image_id", "title", "width", "height", "updated_at", "look", "adjust", "objects", "history", "fonts"? }` (`routes::meta_json` minus the look table). Strokes report `point_count` instead of their points; `fonts` is `{ "names": [...], "default" }`.
- **Errors:** `NotFound("Image not found")`.
- **Humanize:** `Read "<title>"`.

## `image_edit`

- **Params:**
  ```json
  {
    "image_id": "…",               // id or exact title; default: most recently updated
    "operations": [ { "op": "look", "name": "portra" }, { "op": "vibrance", "amount": 10 } ]
  }
  ```
  `operation: {…}` (singular) is accepted as a one-element shortcut. A lone
  `look` op **selects** a look (replaceable, not baked; no `name` clears it);
  object ops edit annotations; anything else edits the visible picture,
  baking the dials and the selected look in first. The whole call is one
  history entry.
- **Returns:**
  ```json
  { "image_id": "…", "title": "…", "width": 1600, "height": 900, "look": "portra"|null,
    "objects": [ { "id": "o1", "kind": "text", "bbox": [x, y, w, h], "text": "…" } ],
    "history": { "pos": 3, "length": 3, "can_undo": true, "can_redo": false },
    "operations_applied": 2 }
  ```
- **Behaviour:** `doc::apply_request` (gather on the plugin thread, compute
  in `spawn_blocking`, persist), the same path as the window's commit.
- **Errors** (returned as a non-fatal `ActionOutcome::error` so the model can
  correct itself): `operations required: pass an array like […]`;
  `unknown look …`; `nothing to undo` / `nothing to redo`; engine errors as
  `operation <n> ("<name>"): <message>`. `NotFound("Image not found")` stays
  an error.
- **Humanize:** `Applied N operations to "<title>"`.

### Operation reference

Operations are applied **in order** by `history::apply_entry`; pixel ops are
dispatched `adjust → filter → native match` (`src/ops.rs::apply_pixel_op`),
each engine returning `Ok(false)` for names it does not own. The complete,
agent-facing list with every parameter is `skills/image.md`.

**Tone & colour** (`src/adjust.rs`, natives in `src/ops.rs`):

| Op | Params |
|---|---|
| `brightness` | `amount` (-255..255) |
| `contrast` | `amount` (-255..255) |
| `exposure` | `exposure`, `offset`, `gamma` |
| `vibrance` | `amount` (-100..100) |
| `hue_saturation` \| `hue` | `hue` (-180..180), `saturation`, `lightness` (-100..100), `colorize` |
| `auto_tone` | `gamma` (optional) |
| `auto_contrast` | `clip` (optional) |
| `invert`, `grayscale` \| `greyscale`, `sepia` | none |

**Filters** (`src/filter.rs`):

| Op | Params |
|---|---|
| `blur` \| `gaussian_blur` \| `gaussian` | `radius` (1..100, default 2) |
| `sharpen` \| `unsharp_mask` | `radius`, `amount` (default 1.0), `threshold` |
| `vignette` | `amount` (default 50), `size` (default 30), `roundness` |

**Looks** (`src/looks.rs`): `look {name}`, one of `portra`, `faded`, `noir`,
`silver`, `sepia`, `kodachrome`, `cinestill`, `golden`, `blue_hour`, `neon`,
`rose`, `dream`, `oil`, `halftone`, `pixel`, `violette`. Prefer a single look
when the user asks for a style, filter, mood or "make it look like…". A look is
a **live selection, not a baked effect**: a lone `look` op swaps the rendering
(there is no stacking: sending another name replaces the previous look, and no
`name` clears it); any other operation bakes the selection into the pixels
first, so edits accumulate on what the user sees. To combine, send both in one
call in order. See the docs README for what each look does.

The **live dial settings** (driven by the window's dials, op `settings
{values}`) behave identically: they render over the pixels non-destructively,
and any destructive op bakes them in alongside the look before applying. The
rendered picture is always `objects(look(settings(pixels)))`.

**Geometry** (`src/geometry.rs`):

| Op | Params |
|---|---|
| `crop` | `x`, `y`, `width`, `height` (pixels or `"NN%"`), or `ratio` (`"16:9"`, `"original"`, a number); `angle` (-45..45) straightens first |
| `straighten` | `angle`, `ratio` (optional) |
| `resize` | `percent` \| `scale`, or `width` and/or `height`, `keep_ratio` (default true) |
| `rotate` | `angle` (quarter turns exact) |
| `flip_h` \| `fliph`, `flip_v` \| `flipv` | none |
| `reset` | none: back to the original upload (undoable) |

**Annotations** (`src/overlay.rs`), kept as objects until `flatten`:

| Op | Params |
|---|---|
| `text` | `text`, `x`, `y` (top left) or `position`, `size`, `font`, `color`, `align`, `shadow`, `outline`, `outline_color` |
| `draw` \| `stroke` | `points` `[[x,y],…]`, `tool` (`brush`, `marker`, `highlighter`), `color`, `size` |
| `arrow`, `rectangle` \| `rect`, `ellipse` \| `circle`, `line`, `shape {shape}` | `x1`, `y1`, `x2`, `y2`, `color`, `size`, `fill` |
| `update` \| `edit` \| `move` | `id`, `dx`/`dy`, any property of the object |
| `delete` \| `erase` \| `remove` | `id`, `ids`, or `all:true` |
| `flatten` | none: bake every object into the pixels |

**History:** `undo` / `redo` with optional `steps` (alone in the call).

## `image_export`

- **Params:** `{ "image_id"?: string, "format"?: "png"|"jpeg"|"webp", "quality"?: 1..100, "name"?: string }`.
- **Behaviour:** renders the visible picture (`doc::visible`), encodes it
  (`src/export.rs`) and writes it to `<home>/Pictures/<name>.<ext>` (the OS
  home when the user has one, else `~/.shiny/home/<user>`), picking a free
  name. The document is unchanged.
- **Returns:** `{ "image_id", "title", "path": "Pictures/…", "format", "width", "height", "bytes" }`.
- **Errors:** unknown format as a non-fatal `ActionOutcome::error`;
  `NotFound("Image not found")`.
- **Humanize:** `Saved Pictures/<name>`.

## `image_delete`

- **Params:** `{ "image_id": string, "confirm": true }`
- **Returns:** `{ "image_id", "title" }`.
- **Errors:** without `confirm:true` returns a **non-fatal**
  `ActionOutcome::error` ("refusing: deleting an image is permanent…");
  `NotFound("Image not found")`.
- **Humanize:** `Deleted "<title>"`.

---

The agent-facing reference is `plugins/photos/skills/editor.md`; each tool's
`doc_fragment()` contributes a compact line to the system prompt. Keep the
skills document, the `doc_fragment`s and this page in sync with the
dispatchers in `src/editor/history.rs`, `src/editor/geometry.rs`,
`src/editor/overlay.rs`, `src/editor/adjust.rs`, `src/editor/filter.rs`,
`src/editor/looks.rs` and `src/editor/ops.rs`.
