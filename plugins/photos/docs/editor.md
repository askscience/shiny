# Photos editor

The photo editor inside the Photos plugin (until Photos 0.2.0 it was a
separate plugin, Image). It opens as a layer over the Photos window, a
borderless canvas with a bottom dock, and it has five agent tools backed by
one Rust engine. The dock switches between **Adjust** (a filmstrip of looks,
each previewed on the open picture, and a bank of adjustment **dials**),
**Crop** (ratios, handles, straighten, resize), **Text** and **Draw**. A look
is a *live, swappable selection* (not baked); text, strokes and shapes are
*objects* that stay editable until flattened. Every edit is a step in a
non-destructive **history** with undo and redo. The same engine renders the
editor, the exports and the AI's `image_edit`, so they produce the same
pixels.

See the [Photos docs](README.md) for the plugin itself.

---

## In the Photos plugin

The editor has no manifest of its own: it ships in `plugins/photos`
(`plugin.toml`, version 0.2.0 and later), which lists `replaces = ["image"]`.
On the first maintenance after the update the host installs Photos 0.2.0,
carries the Image activation over and uninstalls Image. The `images` table
stays, so documents made in Image open in the editor unchanged.

- **Migration**: `migrations/002_editor.sql` creates `images` with its final
  schema only when it does not exist (`CREATE TABLE IF NOT EXISTS`), so a
  database that already has Image's table keeps it as it is. Image's own
  history of migrations is kept in `src/editor/legacy_migrations/` for the
  schema tests in `src/editor/doc.rs`.
- **Skills**: `skills/editor.md` is appended to `skills/photos.md`.
- **Context line**: the Photos line says the editor edits pictures
  non-destructively (adjustments, looks, crop, resize, text and drawings, with
  undo and redo).
- **5 tools**: `image_list`, `image_get`, `image_edit`, `image_export`,
  `image_delete` (see [editor-tools.md](editor-tools.md)). The names did not
  change with the merge.
- **9 REST routes** under `/api/images` (see
  [editor-routes.md](editor-routes.md)), including the look-preview strip and
  the export; `src/routes.rs` hands every tag it does not own to
  `src/editor/routes.rs`.
- **The layer**: `web/editor/editor.js` (DOM and state), `web/editor/tools.js`
  (crop, text and draw gesture maths and the overlay drawing),
  `web/editor/api.js` (route client), `web/editor/editor.css` (tool panels
  and overlay). The base styling lives in the core `web/css/tiles.css` under
  the `image-*` prefix (see [editor-window.md](editor-window.md)).
- **1 table**: `images` (the base picture, the cached head, the history and
  the untouched upload).
- **One engine**: `src/editor/history.rs` applies every edit for both
  `image_edit` (agent) and `POST /api/images/:id/apply` (editor). The live
  path swaps `commit=0&raw=1` for no database write and no codec work.

---

## Schema

`images`: a document (one picture):

| Column | Notes |
|---|---|
| `id` | UUID; the tools also accept the exact title. |
| `user_id` | Owner (every query is scoped). |
| `title` | From the uploaded file name. |
| `width`, `height` | Pixel dimensions at the undo position (the size of `head`). |
| `history` | JSON edit history (see below); NULL on rows not edited since 010. |
| `base_width`, `base_height` | Size of `bytes`. |
| `head` | Cached pixels at the undo position (NULL = `bytes` itself). Read by every render, so it is the first blob column. |
| `bytes` | The base pixels the history replays over (raw RGBA once touched). |
| `original` | The untouched upload, the target of the `reset` op. |
| `look` | Mirror of the live look at the undo position (or NULL). |
| `adjust` | Mirror of the live dial settings at the undo position. |
| `format` | `rgba` once the pixels are raw; legacy rows are decoded lazily. |
| `orig_width`, `orig_height` | Upload dimensions. |

Migrations: `001_init` (images), `002_raw_pixels` (`format`/`orig_*`),
`003_image_layers` to `005_minimal_layers` (the historical layer model, reduced
step by step), `006_drop_layers` (the stack is gone; `images.bytes` already
held the flattened composite), `007_look` (the live look selection),
`008_adjust` (the live dial settings), `009_blobs_last` (blob columns last) and
`010_history` (the history, `head` and the base size; the table is rebuilt so
`head` is the first blob).

### History

`src/history.rs`. A document is a **base** (`bytes` plus a base live state)
and an ordered list of **entries**, each one undo step: the normalised ops of
one request, a label and a commit time. `pos` is the undo position; `head` is
the live state there and the `head` column caches its pixels.

- **Live state** = dial `settings`, the selected `look` and the `objects`
  (text, stroke and shape annotations). The visible picture is
  `objects(look(settings(pixels)))` (`render_visible`).
- **Normalised ops**: object ops become `add` / `set` / `delete` with ids and
  pixel coordinates, dial changes become `settings` with the full map, so a
  replay is exact and deterministic.
- **Undo / redo** move `pos` and rebuild the state from the base (or from a
  cached snapshot: an in-process cache of the last 4 states, keyed by a
  fingerprint, so stepping back is usually one replay of one entry).
- **Coalescing**: changes to the same single dial, or edits of the same
  object, within 2 s merge into one entry, so a drag is one undo step.
- **Folding**: beyond 50 entries the oldest fold into the base.
- Destructive ops (pixel ops, crop, resize, rotate, flip) bake the settings
  and look first; the objects follow the geometry through an affine map
  (`src/geometry.rs`), text staying upright. `flatten` bakes the objects.
- Legacy rows (history NULL) start a fresh history from their `adjust` and
  `look`; PNG rows are decoded to RGBA on their first edit.

Why objects and not layers: migrations 003 to 006 tried pixel layers and
dropped them (a full RGBA buffer per layer multiplied storage and code). An
annotation is a few bytes of JSON in the history and renders on the fly.

---

## Operations

`history::apply_entry` handles `reset`, dial `settings`, `look`, the object
ops, `flatten` and the geometry ops (`src/geometry.rs`); everything else goes
to `ops::apply_pixel_op`, which dispatches `src/adjust.rs`, then
`src/filter.rs`, then the native match in `src/ops.rs`. All of it works on raw
RGBA in memory, with no codec round trip.

**Tone & colour** (`src/adjust.rs`, natives in `src/ops.rs`):

| Op | Params |
|---|---|
| `brightness`, `contrast` | `amount` |
| `exposure` | `exposure`, `offset`, `gamma` |
| `vibrance` | `amount` |
| `hue_saturation` | `hue`, `saturation`, `lightness` |
| `auto_tone`, `auto_contrast` | none |
| `invert`, `grayscale`, `sepia` | none |

**Filters** (`src/filter.rs`):

| Op | Params |
|---|---|
| `blur` (aliases `gaussian_blur`, `gaussian`) | `radius` |
| `sharpen`, `unsharp_mask` | `radius`, `amount`, `threshold` |
| `vignette` | `amount`, `size`, `roundness` |

**Looks** (`src/looks.rs`): `look {name}`: 16 curated recipes, each a short
sequence built from the shared primitives plus photon-rs building blocks
(duotone, halftone, oil, pixelize), so they read intentional rather than stock.
A look is a **selection, not a baked effect**: the picture renders as
`look(settings(bytes))`; picking another look replaces it (omit `name` to
clear). Any other operation (adjustment, one-click, geometry, AI) bakes the
selected look into the pixels first and then applies, so edits accumulate on what
the user sees. The window's filmstrip fetches every look applied to a `96px`
square crop of the current picture (`GET /api/images/:id/looks`).

**Dial settings** render the same way: the eight dials are a non-destructive
batch (`DIAL_ORDER` in `src/doc.rs`, keyed by `images.adjust`) applied before
the look, so values stay put and fine-tuning replaces them. Destructive edits
bake settings + look into `bytes` and clear both columns.

| Key | Name | Character |
|---|---|---|
| `portra` | Portra | warm portrait film, soft contrast, grain |
| `faded` | Faded | lifted blacks, muted colour, matte |
| `noir` | Noir | high-contrast B&W with vignette |
| `silver` | Silver | gentle monochrome, cool shadows |
| `sepia` | Sepia | classic toned print |
| `kodachrome` | Kodachrome | saturated slide film |
| `cinestill` | Cinestill | teal shadows, warm highlights, glow |
| `golden` | Golden hour | warm low sun, soft bloom |
| `blue_hour` | Blue hour | cool tones, lifted shadows |
| `neon` | Neon | magenta→cyan duotone |
| `rose` | Rosé | pastel rose tint |
| `dream` | Dream | soft glow, low contrast |
| `oil` | Oil paint | painterly (photon `oil`) |
| `halftone` | Halftone | print dots (photon `halftone`) |
| `pixel` | Pixel | mosaic (photon `pixelize`) |
| `violette` | Violette | blue/violet duotone |

**Geometry** (`src/geometry.rs`): `crop {x,y,width,height | ratio, angle}`
(a straighten angle up to 45 degrees, bilinear sampling, the box kept inside
the turned picture), `straighten {angle, ratio?}`, `resize {percent | width,
height, keep_ratio}` (Lanczos3, at most 8192 px a side and 40 MP),
`rotate {angle}` (quarter turns exact, other angles grow the canvas),
`flip_h`, `flip_v`, and `reset`.

**Annotations** (`src/overlay.rs`): `text` (font from `src/fonts.rs`, size,
colour, alignment, shadow, outline), `draw` (brush, marker, highlighter
strokes), `arrow` / `rectangle` / `ellipse` / `line`, `update` / `move`,
`delete`, `flatten`. Fonts are scanned from the system and user font
directories (`SHINY_IMAGE_FONT_DIR` overrides), named with ttf-parser and
rasterised with rusttype. At most 500 objects, 5000 points per stroke and
2000 characters per text.

**Export** (`src/export.rs`): PNG, JPEG (quality, composited on white) or
lossless WebP of the visible picture.

`GET /api/images/:id/looks` renders the filmstrip: a `96px`-tile PNG with every
look applied to a center-cropped square of the current picture.

Every operation is bounded: `checked_layer_len` refuses dimensions over
8192 px per side (or any overflow) before allocating, and convolutions skip
images under 3 px per side.

---

## Source map

| File | Lines | Role |
|---|---|---|
| `src/editor/mod.rs` | 60 | Module list, the 9 `RouteSpec`s and the 5 tool registrations. |
| `src/editor/routes.rs` | 545 | REST handlers + raw-body upload plumbing, the look strip, export, PNG/raw responses. |
| `src/editor/tools.rs` | 362 | The 5 agent tools + `resolve_image_id` (UUID or exact title). |
| `src/editor/ops.rs` | 184 | Pixel ops: decode/fit, dispatch, native ops, PNG helpers. |
| `src/editor/looks.rs` | 317 | The 16 looks + their building blocks (levels, split-tone, glow, grain). |
| `src/editor/doc.rs` | 598 | Document store: gather (DB) / compute (pure) / persist, undo and redo. |
| `src/editor/history.rs` | 734 | The history model, `apply_entry`, coalescing, folding, snapshots. |
| `src/editor/geometry.rs` | 501 | Crop, straighten, resize, rotate, flip and the affine map for objects. |
| `src/editor/overlay.rs` | 985 | Annotation objects: builders, updates, transforms, rendering. |
| `src/editor/fonts.rs` | 198 | Installed font scan and lookup. |
| `src/editor/export.rs` | 92 | PNG / JPEG / WebP encoders. |
| `src/editor/preview.rs` | 249 | Reduced previews for thumbnails and the live dials. |
| `src/editor/adjust.rs` | 199 | Tone & colour group. |
| `src/editor/filter.rs` | 129 | Blur / sharpen / vignette group. |
| `src/editor/pixels.rs` | 118 | Shared pixel maths (HSL, clamp, `map_pixels`). |
| `web/editor/editor.js` | 1868 | The window (see [editor-window.md](editor-window.md)). |
| `web/editor/tools.js` | 345 | Crop, hit-testing and overlay drawing helpers. |
| `web/editor/api.js` | 136 | REST client. |
| `web/editor/editor.css` | 90 | Tool panel, overlay and export dialog layout. |
| `web/editor/editor.smoke.mjs` | none | DOM-shim smoke test for the window. |

---

## Integration

- **Photos**: "Edit" in the viewer opens the photo in the editor, over the
  window; Back (or the Back gesture) returns to the viewer.
- **Files**: double-clicking a PNG/JPEG/GIF/WebP/BMP opens it in the Photos
  editor (`FILE_OPENERS` in `web/js/files.js`) without adding it to the
  library. Old associations that still name `image` are redirected to
  `photos` (`RETIRED_OPENERS`).
- **Agent**: `generate_image` results carry
  `open_file = {plugin: "photos", path, name}` and open in the editor by
  default (`open:false` keeps them chat-only). After any `image_*` tool runs,
  the editor refreshes itself from the `agent:actions` event and comes forward.
- **Installed copy**: the host serves `data/plugins/photos/`; edits under
  `plugins/photos/` need a copy there (or a reinstall) to take effect
  ([troubleshooting](../../../docs/plugins/troubleshooting.md)).
