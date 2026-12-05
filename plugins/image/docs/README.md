# Image plugin

A **self-contained** plugin that adds a minimal photo editor to Shiny: an Image
window (a borderless canvas with a bottom dock) and five agent tools backed by
one Rust engine. The dock switches between **Adjust** (a filmstrip of looks,
each previewed on the open picture, and a bank of adjustment **dials**),
**Crop** (ratios, handles, straighten, resize), **Text** and **Draw**. A look
is a *live, swappable selection* (not baked); text, strokes and shapes are
*objects* that stay editable until flattened. Every edit is a step in a
non-destructive **history** with undo and redo. The same engine renders the
window, the exports and the AI's `image_edit`, so they produce the same
pixels.

Category: **Media**. See the [plugin docs index](../../../docs/plugins/README.md).

---

## Manifest

`plugins/image/plugin.toml`:

```toml
name = "image"
version = "0.1.2"
api_level = 1
runtime = "process"
entry_symbol = "shiny_plugin_entry"
description = "Photo editor: tone and colour adjustments, film looks, crop and resize, text and drawing with undo, and copies saved as JPEG, PNG or WebP"
summary = "Photo editor: adjustments, looks, crop, text and drawing"
author = "shiny"
skills_dir = "skills"
web_dir = "web"
category = "Media"
```

`Manifest` is also built in `src/plugin.rs` (`ImagePlugin::manifest`).

| Field | Value | Notes |
|---|---|---|
| `name` | `image` | Install dir + tool prefix. |
| `version` | `0.1.2` | Surfaced by `GET /api/plugins`. |
| `api_level` | `1` | Must be ≤ `CORE_API_LEVEL`. |
| `entry_symbol` | `shiny_plugin_entry` | The exported `#[no_mangle] extern "C"` symbol. |
| `migrations_dir` | *(absent → `migrations`)* | SQL files applied at load. |
| `skills_dir` | `skills` | `skills/image.md` is injected into the system prompt. |
| `web_dir` | `web` | `web/plugin.js` + `web/icon.svg` are served to the frontend. |
| `category` | `Media` | Tray grouping hint. |

---

## What it adds

- **Persona fragment**: `"a photo editor AI; tune, crop, resize and annotate pictures with adjustments, film looks, text and drawings, with undo"` (`PERSONA`, `src/plugin.rs`).
- **Skills markdown**: `skills/image.md` via `builder.skills(include_str!(...))`.
- **Context line**: `"Image: enabled. The Image window edits pictures non-destructively: adjustments, looks, crop, resize, text and drawings, with undo and redo."`
- **5 tools**: `image_list`, `image_get`, `image_edit`, `image_export`, `image_delete` (see [tools.md](tools.md)).
- **9 REST routes** under `/api/images` (see [routes.md](routes.md)), including the look-preview strip and the export.
- **One window**: `web/plugin.js` (session surface), `web/editor.js` (DOM + state), `web/tools.js` (crop, text and draw gesture maths and the overlay drawing), `web/api.js` (route client), `web/plugin.css` (layout of the tool panels and the overlay), icon `web/icon.svg`. The base styling lives in the core `web/css/tiles.css` under the `image-*` prefix (see [window.md](window.md)).
- **1 table**: `images` (the base picture, the cached head, the history and the untouched upload).
- **One engine**: `src/history.rs` applies every edit for both `image_edit` (agent) and `POST /api/images/:id/apply` (window). The live path swaps `commit=0&raw=1` for no database write and no codec work.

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
| `src/lib.rs` | 21 | Module list. |
| `src/plugin.rs` | 61 | Manifest, 9 `RouteSpec`s, 5 tool registrations, persona/context lines. |
| `src/routes.rs` | 545 | REST handlers + raw-body upload plumbing, the look strip, export, PNG/raw responses. |
| `src/tools/mod.rs` | 362 | The 5 agent tools + `resolve_image_id` (UUID or exact title). |
| `src/ops.rs` | 184 | Pixel ops: decode/fit, dispatch, native ops, PNG helpers. |
| `src/looks.rs` | 317 | The 16 looks + their building blocks (levels, split-tone, glow, grain). |
| `src/doc.rs` | 598 | Document store: gather (DB) / compute (pure) / persist, undo and redo. |
| `src/history.rs` | 734 | The history model, `apply_entry`, coalescing, folding, snapshots. |
| `src/geometry.rs` | 501 | Crop, straighten, resize, rotate, flip and the affine map for objects. |
| `src/overlay.rs` | 985 | Annotation objects: builders, updates, transforms, rendering. |
| `src/fonts.rs` | 198 | Installed font scan and lookup. |
| `src/export.rs` | 92 | PNG / JPEG / WebP encoders. |
| `src/preview.rs` | 249 | Reduced previews for thumbnails and the live dials. |
| `src/adjust.rs` | 199 | Tone & colour group. |
| `src/filter.rs` | 129 | Blur / sharpen / vignette group. |
| `src/pixels.rs` | 118 | Shared pixel maths (HSL, clamp, `map_pixels`). |
| `web/editor.js` | 1868 | The window (see [window.md](window.md)). |
| `web/tools.js` | 345 | Crop, hit-testing and overlay drawing helpers. |
| `web/api.js` | 136 | REST client. |
| `web/plugin.css` | 90 | Tool panel, overlay and export dialog layout. |
| `web/plugin.smoke.mjs` | none | DOM-shim smoke test for the window. |

---

## Integration

- **Files**: double-clicking a PNG/JPEG/GIF/WebP/BMP opens the window
  (`FILE_OPENERS` in `web/js/files.js`); the window also imports
  `Pictures/Generated/…` from the chat.
- **Agent**: `generate_image` results carry
  `open_file = {plugin: "image", path, name}` and open in this window by
  default (`open:false` keeps them chat-only). After any `image_*` tool runs,
  the window refreshes itself from the `agent:actions` event.
- **Installed copy**: the host serves `data/plugins/image/`; edits under
  `plugins/image/` need a copy there (or a reinstall) to take effect
  ([troubleshooting](../../../docs/plugins/troubleshooting.md)).
