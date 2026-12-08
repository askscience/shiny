# Impress: window surface

[`web/plugin.js`](../web/plugin.js), class prefix `impress-*`.

```js
export default {
  name: 'impress',
  mount: mountImpressTile,
  unmount: unmountImpressTile,
  getElement: getImpressTileElement,
  wireEvents: wireImpressEvents,
  contextMenu: impressContextMenu,
};
```

## Layout

- **Window bar** (merged with the window controls, no glass plate at rest):
  deck menu, the title, a mono meta (`5 SLIDES · AURORA · SAVED 14:02`, or
  `UNSAVED` / `SAVING`), **Undo** / **Redo** icon buttons (`ui/undo`,
  `ui/redo`), the **Insert** menu button (`ui/shape`), the theme select (hairline-underlined, translated
  names, folds into More when narrow), the **Present →** pill (`ui/present`,
  the window's one labelled button), New presentation (a `toolButton`,
  `ui/file`) and, only while the body is stacked, a
  `ui/properties` button that opens the inspector pane. The file actions
  (new, import `ui/folder-open`, save now `ui/save`, Save to Documents
  `ui/upload`, delete) live in the deck menu's footer
  (`appendMenuFooter` / `showDocumentMenu` from `web/js/officeMenu.js`; rows
  arrive with `listReveal`).
- **Strip**: thumbnails with a mono number beside each 16:9 frame; the current
  slide is an ink hairline (no accent glow). The thumbnails cascade in with
  `listReveal` when a deck opens; the 300 ms refresh while typing redraws
  without motion.
- **Stage**: the current slide in a hairline frame (no float shadow), edited in
  place. Slides are drawn from `slide-spec.js` (the .odp writer's own layout
  description) as fixed boxes, so the stage matches the exported file; a box
  whose text overflows shrinks (the slide's `fit`). The slide enters with `cardEnter` when the selected slide changes or a deck
  opens.
- **Objects** (`web/elements.js`): pictures, tables, text boxes and shapes
  drawn over (or, with `behind`, under) the layout's text. The **Insert**
  menu adds a picture from Files (the shared file picker, images only), an
  AI picture (a floating grid of `Pictures/Generated`), a table, a text box,
  a rectangle, an ellipse, a line or an arrow. Pictures can also be dropped
  or pasted on the stage (files or a Files drag); a dropped `.odp` / `.pptx`
  imports. Click selects (hairline frame with round handles), drag moves
  (snapping to the slide's edges and centre; Alt turns snapping off), the
  handles resize (pictures keep their ratio unless Shift; a line has a handle
  per end). Double-click types into a text box, a shape's label or a table's
  cells (Tab moves between cells, Escape leaves).
- **Keys**: Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z or Ctrl/Cmd+Y redo, Delete
  removes the object, Ctrl/Cmd+D duplicates, Ctrl/Cmd+C / X / V copy, cut and
  paste an object, arrows nudge it (Shift: 10 px), Enter starts typing,
  Escape deselects; with nothing selected the arrows move between slides.
- **Undo / redo** (`web/deck-state.js`): whole-deck snapshots (pictures are
  references, so a step is small), up to 150 steps; typing coalesces into
  one step, a drag or an inspector change is one step, and an AI change to
  the open deck is one step too. The history resets when another deck opens.
- **Autosave** sends only the changed slides (`PATCH`), debounced; adding,
  removing or moving slides sends the whole deck (`PUT`).
- **Inspector**: with an object selected it shows that object (z-order,
  behind the text, duplicate, delete; per kind: size, bold / italic,
  alignment, colours as theme swatches; picture layout Full / Left / Right /
  Framed, fit and description; table rows, columns, header row) in place of
  the slide settings, keeping its height on a wide window so the stage does
  not jump. Otherwise: mono uppercase labels over hairline-underlined selects
  (layout / transition / bullets, with translated option names) and speaker
  notes; the theme, layout, transition and reveal names come from
  `slide-spec.js` (`themeNames`, `layoutNames`, `transitions`, `reveals`); slide operations are small grey pills (Add slide, move, delete).
- **Panes**: the body is a `paneStack` (`.impress-body`). Wide, it is a grid:
  the strip a column on the left, the inspector under the stage. Narrow
  (≤ 700 px) or on a phone (`.is-stacked`) the strip is a row of thumbnails
  above the stage, which is the floor, and the inspector slides in over it
  from the bar's properties button; its head (`[data-pane-bar]`) carries the
  shared Back, and Escape / the phone's Back close it. Adding a slide from
  the pane returns to the stage. On a phone the window bar also carries
  **Add slide** as an icon (there is no bottom action bar); every pill is an
  icon.
- **Present mode** advances slides, honouring `transition` (fade/slide/push/
  zoom) and `reveal: "bullets"` builds. The overlay is always dark: it derives
  its colours from `--present-bg` (`var(--black)`) and `--present-ink`; the
  counter is mono (`01 / 05`).

Styles: `web/css/tiles.css`, "Impress plugin window".

## Integration

- `wireImpressEvents` reacts to agent actions so AI edits appear live; the
  AI's `slide_export` is saved to Documents by the window (PDF drawn here).
- `impressContextMenu(ctx)` contributes deck entries (insert picture, undo,
  redo, export PDF).
- **PDF** (`web/pdf.js`): every slide is drawn by the stage's renderer,
  rasterised at 1920 × 1080 through an SVG `foreignObject` and written as a
  one-page-per-slide PDF; WebKit falls back to printing the slides.
- Opening a `.pptx` from Files needs the core file-opener map
  (`web/js/files.js`) to route `.pptx` to Impress; `.odp` already does.

## Widget

`web/widgets.json` offers one desktop widget, `recent` ("Recent presentations"),
drawn by `web/widget.js` with `web/widget.css` (prefix `impress-w-`). It has no
settings. Sizes:

| Size | Shows |
|---|---|
| 2x2 (default) | The latest decks, one line each. |
| 4x2 | The same in two columns (one on a narrow phone card). |
| 4x4 | The latest cover big, 16:9, with its title and subtitle, the others listed under it. |

The decks come from `GET /api/presentations`, newest first. Each row shows a small cover (the first slide's background in the deck's theme with its accent rule, drawn from the list's `cover` and `theme`, no request per deck), the name and when it was last edited
("5 min. ago", "yesterday", then the date; `Intl.RelativeTimeFormat` in the
user's language); the rows that do not fit are left out.
A tap on a row (or on the big preview) opens it in the window
(`{ deck_id }` through `openPluginWith`, taken by `plugin.js` on mount or on
`plugin:focus`). The + in the head opens the window on a new deck (`{ new: token }`: `takeNewHandOff()` runs `newDeck()` once per token). Empty: the app icon and a line; a tap opens the
window. The covers are a sketch of the slide (`cover()` in `widget.js`, from `slide-spec.js`), not the stage renderer, which stays in `plugin.js`. It reloads once a minute while the desktop shows it, when it shows again, and on a `slide_*` assistant action.

The layout and the code are shared with the other office widgets (Word,
Impress, Calc, Editor, PDF): only the adapter at the end of `widget.js` and
the preview rules at the end of `widget.css` differ.

## Development

The app serves the installed copy at `data/plugins/impress/web/`; copy or
reinstall after editing. Tests: `node plugins/impress/web/elements.test.mjs`,
`deck-state.test.mjs`, `pdf.test.mjs`, and
`node scripts/test-responsive-ui.mjs impress` (Playwright).
