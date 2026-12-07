# Photos editor window

The editor is a layer over the Photos window: a **minimal photo editor**: a window bar (the title in display
type over a mono meta line), a borderless canvas that fills the window, and a
flat bottom dock on a hairline. The dock starts with a segmented **mode
switch** (Adjust, Crop, Text, Draw): Adjust shows a filmstrip of looks and a
bank of rotary dials, each under a mono eyebrow (`LOOKS`, `ADJUST`); the other
modes show a compact tool panel and turn the canvas into that tool. Undo and
redo are icon buttons in the window bar. All controls come from
`web/ui/index.js` (`docs/core/ui-components.md`); the dock layout comes from
the core stylesheet and `web/editor/editor.css` (tool panels and overlay only).

The canvas always shows the picture rendered by the Rust engine (the same
render as the export and the AI), so what you see is what is saved. Only
transient gesture feedback (the crop frame and handles, a stroke or shape
while it is drawn, the selected text box) is drawn client-side on an overlay
canvas (`web/editor/tools.js::drawOverlay`).

---

## Layout

```
┌─ menu  Title ──────────────────────────────── (1:1) ───┐
│        4032×3024 · 63% · LOOK: NOIR                     │
│                    [ image, borderless ]               │
├─────────────────────────────────────────────────────────┤
│ LOOKS                                                   │
│ [img][img][img][img][img][img]…  ← grey square tiles    │
│ PORTRA FADED NOIR …              ← names in mono below  │
│ ─────────────────────────────────────────────────────── │
│ ADJUST                                                  │
│  (Bright) (Contrast) (Exposure) …  ← 8 dials, drag vertically │
│ (Auto tone)(Auto contrast)(Invert)(B&W)(Sepia) (Revert) │
└─────────────────────────────────────────────────────────┘
```

Crop / Text / Draw replace the looks and dials with one row or two:

```
Crop  [Ratio ▾] (straighten dial) ↺ ↻ ⇋ ⇵      ✕ ✓
      [W] × [H] 🔒 [%]                         ⤢
Text  [text field…] [Font ▾] [size] ● ● ● ● … [≡ ≡ ≡] S O  + 🗑
Draw  [brush|marker|highlighter|eraser|arrow|rect|ellipse|line] ● ● ● … [size]
```

## DOM & classes

| Region | Classes |
|---|---|
| Tile | `section.tile.image-tile[data-plugin=image]` |
| Window bar (merged) | `.image-appbar[data-window-bar]` → `.image-appbar-head` (`.image-appbar-title`, `.ui-meta.image-appbar-meta`), `.image-appbar-right` → `.image-zoom-chip` (mono pill: `1:1` while fitting, `Fit` otherwise) |
| Window bar tools | `.image-undo`, `.image-redo` (disabled from the history), `.image-tools-btn` and `.image-mode-btn` (Crop, Text, Draw toggles; phone only) |
| Stage | `.image-canvas-area` (drop target, `is-drop`) → `.image-stage` → `canvas.image-view` (`is-panning`, `is-tool`) + `canvas.image-overlay` |
| Mode switch | `.image-mode-row` → shared `segmented` (`.image-mode-switch`) |
| Tool panel | `.image-toolpanel` → `.image-tool-section` (crop / text / draw) → `.image-tool-row`; `.image-crop-ratio`, `.image-size-input`, `.image-size-lock`, `.image-size-pct`, `.image-text-input`, `.image-text-font`, `.image-text-colors`, `.image-text-align`, `.image-draw-tools`, `.image-draw-colors` |
| Save a Copy | shared `modal` → format `select`, `.image-export-quality` (slider + value), `.image-export-actions` (save icon button) |
| Empty state | `.image-empty` → core `emptyState` + `.image-empty-open` button |
| Dock | `.image-dock` → `.image-dock-body`, `.ui-eyebrow.image-dock-eyebrow`, `.image-dock-divider` |
| Looks | `.image-look-row` (`--look-url`, `--look-n`) → `.image-look-chip` (per chip `--i`; `is-active` = the selected look) → `.image-look-thumb`, `.image-look-name` |
| Adjust | `.image-adjust` → `.image-dial-row` → shared `.ui-dial` (`role="slider"`; library classes `.ui-dial-knob`, `.ui-dial-svg/track/arc`, `.ui-dial-value`, `.ui-dial-label`; `is-set`/`is-dragging`); `.image-oneclicks` → `.ui-btn.image-oneclick` (`--revert`) |

Each look chip is a grey square tile showing the open image with that look
applied (`.image-look-thumb`'s `background-image` slices the strip PNG using
`--i` and `--look-n`) with the name in mono capitals below; the name is also
the `title` / `aria-label`. The selected look gets an ink outline and an
underlined ink name, no accent ring, no lift shadow. One-clicks are grey
pills (`button` variant `ghost`; Revert `quiet`); the empty state's
**Open image** is the ink pill with a trailing arrow.

The meta line reads `W×H · ZOOM% · LOOK: NAME` and updates on every paint and
look change. Motion: the look tiles cascade in (`listReveal`) once per
document when the strip first arrives; a new image's first paint enters with
`cardEnter`. The canvas has a hairline outline instead of a drop shadow.

## Exports

`web/plugin.js` is the session surface the host loads (`name`, `icon`,
`mount`, `unmount`, `getElement`, `wireEvents`, `contextMenu`); it re-exports
these `web/editor.js` functions:

| Export | Role |
|---|---|
| `mountEditor()` / `getEditorElement()` / `unmountEditor()` | Build the tile, hand it to the host, tear down listeners + object URLs (including the strip). |
| `wireEditorEvents()` | Idempotent: `agent:actions` listener + `onOpenFromFiles` registration. |
| `importFromFiles(path, name)` | Files-plugin hand-off (double-click, chat "Open"): reads the home file, uploads it as a new document. |
| `editorContextMenu()` | Entries core splices into the window's right-click menu. |

## Mount lifecycle

1. `mountEditor()` builds the workspace, wires the drop target and a
   `ResizeObserver` (refits while `S.fit`), then `openNewest()`.
2. `openNewest()` → `refreshImages()` → `openImageById()` (full metadata, so the
   look list is present) → `openImage(meta)` → `renderLooks()` (chips first,
   then the strip PNG paints in) + `reloadComposite()` (raw RGBA → canvas).
3. No documents: `paintView()` renders the empty state with an **Open image**
   button; dropping a file on the stage uploads it.

## Canvas tools

- **Crop.** The frame starts on the whole picture. Drag a corner or an edge
  handle to resize (the ratio holds when one is chosen), drag inside to move.
  Ratios: Free, Original, 1:1, 4:3, 3:2, 16:9, 9:16. The straighten dial
  (-45..45 degrees) turns the preview and shrinks the frame so no empty
  corners show. Rotate and flip buttons sit in the same row. ✓ (or Enter)
  sends one `crop` op with the box and the angle; ✕ (or Escape) leaves.
- **Resize.** Width and height fields (locked to the picture's proportions by
  default) and a percent field; the resize button sends exact pixel sizes
  (`resize {width, height, keep_ratio:false}`), resampled with Lanczos3 in
  Rust.
- **Text.** A tap on the picture adds a text box there, ready
  to type into; a tap on an existing box selects it, a drag moves it (one `move`
  on release). The field edits the selected box (400 ms debounce, merged into
  one undo step), the font list comes from `GET /api/images/:id?fonts=1`, and
  size, colour, alignment, shadow and outline restyle it. Delete or
  Backspace (outside a text field) or the trash button removes it.
- **Draw.** Brush, marker and highlighter draw freehand strokes (points are
  simplified before sending); arrow, rectangle, ellipse and line drag out a
  shape; the eraser removes every stroke or shape it touches. Colour swatches
  and a size field apply to the next stroke.
- **Undo / redo.** The window-bar buttons, the Edit menu, `Ctrl+Z`,
  `Ctrl+Shift+Z` and `Ctrl+Y` send `undo` / `redo`. The keys act only when
  the focus is inside the window and not in a text field. The history is
  stored with the picture, so it survives reloads.
- **Flatten annotations** (Edit menu) bakes the objects into the pixels.
- **Save a Copy** opens a small dialog: format (JPEG, PNG, WebP) and, for
  JPEG, quality. The file comes from `GET /api/images/:id/export` and is
  saved to `Pictures` with the shared save helper (download in a browser
  without a home).

## Phone

On a phone (`html[data-phone='1']`) the canvas keeps the whole screen: the
dock body moves into a bottom sheet (the library's `sheet`) opened from two
icons in the window bar (`.image-tools-looks`, ui/palette, and
`.image-tools-adjust`, ui/brightness) with a segmented switch
(`.image-sheet-tabs`) between the Looks and Adjust sections
(`.image-dock-section[data-section]`); the same DOM returns to the inline dock
on a desktop (`syncPhoneLayout`), so the dials keep their listeners. The
one-clicks carry icons (magic wand, contrast, invert, grayscale, sepia; Revert
is `ui/undo`) and show the icon alone there. There is no bottom action bar:
the Crop, Text and Draw tools are toggles in the window bar too (the bar folds
what does not fit into its More menu); tapping one opens its panel at the
bottom of the window and tapping it again goes back. On the canvas a two-finger pinch
zooms around the fingers (the chip's 5% to 800% range) and a double-tap toggles
fit ↔ 1:1.

## Dock behaviour

- **Looks** preview on the open picture: `GET /api/images/:id/looks` returns one
  PNG holding all 16 tiles (rendered over the current dial settings); each chip
  shows its slice. A look is a **live, swappable selection**: clicking a chip
  sends `{op:"look", name}` (the server keeps it in `images.look`, the picture
  renders `look(settings(bytes))`), another chip **replaces** it, and clicking
  the ringed chip clears it. Only destructive edits bake selections in. The
  strip refreshes after edits, never after a look swap (the base is unchanged).
- **Dials are persistent settings** (`role="slider"`): each value lives on the
  document (`images.adjust`) and the picture renders as `look(settings(bytes))`.
  Turning a knob sends a partial settings update: live preview while moving
  (`commit=false`, rendered at the size the view shows it: `preview=<px>`),
  one full-size commit on release (`commit=true`), and the dial **stays
  where you put it**, so fine-tuning a value **replaces** it instead of stacking
  deltas. Drag vertically (160 px = full range; hold Shift for fine control),
  scroll to nudge, arrow keys (Shift = ×10), `Home`/`End` jump to the range
  limits, `Delete`/`Backspace`/double-click reset one dial, Escape cancels back
  to the committed pixels. Destructive edits
  (one-clicks, rotate/flip, AI) bake the live state in and the dials snap to 0
  from the server's echoed state; the look strip follows every real commit
  (450 ms trailing debounce).
- **One-clicks** (`Auto tone`, `Auto contrast`, `Invert`, `B&W`, `Sepia`) apply
  immediately; **Revert** sends the `reset` op (back to the upload).
- **Rotate / flip** live in the Image menu and go through the operations engine
  (`rotate`, `flip_h`/`flip_v`), so previews and history stay coherent.

## Events

| Event / source | Effect |
|---|---|
| `files:open` (`onOpenFromFiles`) | `importFromFiles(path, name)`; the extension allowlist mirrors `FILE_OPENERS`. |
| `agent:actions` (any `image_*` action) | Focus the plugin, refresh the doc list; open the touched document or reload the pixels + look strip. |
| Drop on the stage | Upload the file as a new document. |
| Wheel / double-click / drag / pinch / double-tap | Zoom around the cursor; toggle fit ↔ 100%; drag pans; two fingers pinch-zoom; a touch double-tap toggles fit ↔ 100%. `Ctrl +/-`, `Ctrl+0` also work. |

## CSS

The base `image-*` block lives in `web/css/tiles.css`; the themes only
recolour it through tokens. `web/editor/editor.css` (loaded once by
`ensureStylesheet`) adds layout for the stage, the overlay, the tool panels
and the Save a Copy dialog, scoped under `.image-tile` and never restyling
`.ui-*` classes. The strip geometry is driven by custom
properties: `--look-url` (the strip image), `--look-n` (tile count) and `--i`
(chip index, inherited by `.image-look-thumb`); the CSS slices a `64px` grid
out of the `96px` tiles.

## Smoke test

`node --experimental-vm-modules plugins/photos/web/editor/editor.smoke.mjs` mounts the
real `editor.js` against a DOM shim and drives the dock: load, the filmstrip
(chips, labels, strip paint, select / swap / clear + the active ring), dial
drag preview/commit/re-centre with arc fill, arrow-key nudges, one-clicks,
rotate, the `agent:actions` refresh and the Files import, then the canvas
tools: crop handle drag, ratio, straighten and apply; resize fields; text
add, type, restyle, move and delete; a brush stroke, the eraser and an
arrow; the undo/redo buttons and keys; Save a Copy; the phone tool toggles in the window bar.
