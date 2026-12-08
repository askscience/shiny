# Impress: presentations

The `impress` plugin is Shiny's presentation builder. A deck is a JSON array of
slides (layout + text fields + free objects: pictures, tables, text boxes and
shapes). Decks export as real **OpenDocument Presentation (`.odp`)**, as
**PowerPoint (`.pptx`)** and as **PDF**; `.odp` and `.pptx` files import.
The `.odp` text comes from the SDK codec
[`crates/shiny-plugin-sdk/src/odp.rs`](../../../crates/shiny-plugin-sdk/src/odp.rs)
(transitions as ODF `presentation:transition-style`); the plugin adds the
objects on top of it (`src/odpx.rs`).

Part of the OpenDocument office suite with [`word`](../../word/docs/README.md)
(`.odt`) and [`calc`](../../calc/docs/README.md) (`.ods`).

| | |
|---|---|
| Plugin name | `impress` |
| Category | `Office` |
| Version / API level | see `plugin.toml` / `1` |
| Crate | `shiny-impress-plugin` (process runtime) |
| Database tables | `presentations`, `presentation_media` |
| File formats | `.odp` (`application/vnd.oasis.opendocument.presentation`), `.pptx` (`application/vnd.openxmlformats-officedocument.presentationml.presentation`), PDF (drawn by the window) |
| Codecs | SDK `odp.rs` + look `odp_spec.rs`; plugin `src/odpx.rs` (objects in .odp), `src/pptx.rs`, `web/pdf.js` |
| Web surface | `plugins/impress/web/plugin.js` (prefix `impress-*`) |

## Desktop widget

"Recent presentations": the latest decks with their covers, a tap opens
one, + starts a new one; at 4x4 the latest cover big. See
[window.md](window.md#widget).

## Slide model

- `layout`: `title`, `section`, `content`, `two-column`, `quote`, `blank`
  (default `content`).
- `title`, `subtitle`, `bullets[]`, `columns[][]`, `body`, `attribution`,
  `notes`.
- `transition`: `none` (default), `fade`, `slide`, `push`, `zoom`.
- `reveal`: `all` (default) or `bullets` (one bullet per advance, a build).
- Themes: `aurora` (default), `slate`, `ocean`, `mono`, `ember`.

- `fit`: shrink-on-overflow scale (1 = as designed, down to 0.4), measured
  by the stage and applied to the type sizes of the slide's shrinkable boxes.

- `image_side`: `left` / `right` when a picture fills that half (a picture
  layout): the layout's text boxes and rules are mapped into the other half
  (`model::side_box`, `elements.js sideBox`; x' = off + 28 + (x - 52) × s,
  s = 264 / 536, rules keep their width).
- `elements[]`: free objects drawn in order (later on top), each
  `{ id, kind, x, y, w, h, behind? }` in px on the 640 × 360 slide:
  `image` (`src: "media:<id>"`, `fit: contain|cover`, `alt`), `text`
  (`text`, `size`, `color`, `bold`, `italic`, `align`, `valign`, `fill`),
  `table` (`rows[][]`, `header`, `size`), `shape` (`shape: rect|ellipse|line|arrow`,
  `fill`, `stroke`, `stroke_width`, optional label `text`). A line runs from
  (x, y) to (x + w, y + h). Colours are theme tokens (`auto`, `none`,
  `accent`, `ink`, `body`, `light`, `onDark`, `darkA`, `darkB`) or `#rrggbb`.
  `behind` objects sit under the layout's text. Limits: 60 objects per slide,
  tables 30 × 12, 2000 characters per cell.

The extended slide is `model::DeckSlide` (the SDK `Slide` flattened, plus
`image_side` and `elements`); `canonical_slide` / `normalizeElement` clean
both sides the same way.

`transition` and `notes` are written to `.odp` and `.pptx` and read back;
`reveal` is app-side only; `fit` is written (as the type sizes) and measured
again on import.

## Pictures

Pictures live in `presentation_media` (bytes, mime, size, owner, deck), are
uploaded by the window (`POST /api/presentations/:id/media`) or stored by the
tools from a home file, and are referenced from slides as `media:<id>`. They
are served by `GET /api/presentation-media/:id` (cookie auth, immutable
cache). A trigger deletes a deck's pictures with the deck unless another deck
of the same user still references them.

## Objects in the files

- **.odp** (`src/odpx.rs`): after the SDK writes the page, each object is
  added as ODF: `draw:frame` + `draw:image` (cover pictures via `fo:clip`),
  `draw:frame` + `draw:text-box`, `draw:rect` / `draw:ellipse` with a label,
  `draw:line` with an arrow marker, `table:table` frames styled from the theme.
  Each carries `draw:name="la:<kind>:<id>;key=value…"` so the plugin's own
  files round-trip exactly; a picture side is marked with
  `<draw:g draw:name="la:slide;side=left"/>`. Foreign files: frames with
  pictures, tables, rectangles, ellipses, custom shapes and lines are
  approximated.
- **.pptx** (`src/pptx.rs`): a complete PresentationML package (theme, master,
  layout, notes master, one notes slide per slide with notes). Layout text is
  in placeholders; objects are `p:pic`, `p:sp`, `p:cxnSp` and `a:tbl` frames
  named like the .odp ones. Import reads the slide order, placeholders and
  free shapes, pictures (with `a:srcRect` crops), tables and notes; layouts
  are approximated from the placeholder types.
- **PDF** (`web/pdf.js`): the window draws each slide with the editor's own
  renderer, paints it into a canvas through an SVG `foreignObject` (CSS
  inlined, pictures as data URLs) and writes one JPEG page per slide
  (960 × 540 pt) with a small PDF writer. Where the engine refuses to read
  the canvas back (WebKit), it prints the slides instead. The PDF text is an
  image (not selectable).

## Listing and saving

`presentations` has `slide_count` and `cover` (the first slide without notes)
columns kept by triggers, so the deck list reads neither the slides JSON nor
every slide. The window autosaves with `PATCH` (only the changed slides, with
the slide count as a guard; a reorder, add or delete sends the whole deck via
`PUT`).

## One look for the editor and the file

[`odp_spec.rs`](../../../crates/shiny-plugin-sdk/src/odp_spec.rs) describes
every layout on the editor's logical 640 × 360 px slide, which is the ODP
page of 28 × 15.75 cm: each text box (position, size, vertical anchor, font,
size, weight, fixed line height, tracking, colour, paragraph gap, whether it
is a bullet list or shrinks), the accent rules, the background (solid or a
gradient) and each theme's palette, with the text colours over dark
backgrounds precomputed because ODF text has no alpha.

- The writer (`odp.rs`) turns it into ODF: page fills and gradients in
  `styles.xml`, frames with `draw:textarea-vertical-align`, paragraph styles
  with fixed `fo:line-height`, a `text:list-style` for the bullets, rounded
  `draw:rect` rules.
- The window imports the same data from `web/slide-spec.js`, generated by
  `odp_spec::spec_js()`. A test fails when the copy is stale; regenerate it
  with `UPDATE_SLIDE_SPEC=1 cargo test -p shiny-plugin-sdk odp_spec`.
- Shrink on overflow follows DeckCraft's autofit (MIT/Apache): the stage
  binary-searches the largest scale at which every shrinkable box holds its
  text and stores it as `fit`.

Fonts are Inter Display (titles, quotes) and Inter, falling back to DejaVu
Sans. A machine without Inter shows the file in its fallback font, with
different line breaks.

## Desktop search

Impress takes part in the launcher's search (`search = "titles"` in
`plugin.toml`, see [desktop-search.md](../../../docs/core/desktop-search.md)).
`src/search.rs` turns each presentation into an item: its title, the cover's
subtitle as the subtitle, the slides' text as the body (titles, bullets,
columns, body text, text boxes, table cells, picture descriptions and speaker
notes, kept only when the user allows contents for Impress) and
`{ "deck_id": id }` to open it. `store::insert`, `store::save` and
`store::delete` send each change, so the routes, the import and the tools
all keep the index current; the full list answers a rebuild. The window opens
a deck handed to it from the launcher (`openById`, from `plugin:focus` or
`window.__pendingPluginFocus`).

## Source layout

```
plugins/impress/
├── plugin.toml
├── skills/impress.md
├── migrations/001_init.sql     presentations
├── migrations/002_media_and_meta.sql  presentation_media, slide_count/cover
├── src/{lib,plugin,routes,store,tools/mod}.rs
├── src/search.rs               what the desktop search gets
├── src/model.rs                DeckSlide, elements, geometry, colours
├── src/{odpx,pptx,package}.rs  .odp objects, .pptx, zip/picture helpers
└── web/
    ├── plugin.js               the window
    ├── elements.js             objects: model + renderer (elements.test.mjs)
    ├── deck-state.js           undo/redo, autosave delta (deck-state.test.mjs)
    ├── pdf.js                  PDF export (pdf.test.mjs)
    ├── plugin.css              objects, selection, object inspector
    └── slide-spec.js, icon.svg, i18n/
```

## Related

[tools](tools.md) · [routes](routes.md) · [window](window.md) ·
[word](../../word/docs/README.md) · [calc](../../calc/docs/README.md) ·
[plugin system](../../../docs/plugins/README.md).
