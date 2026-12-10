# PDF — window surface

[`web/plugin.js`](../web/plugin.js), class prefix `pdf-*`.

```js
export default {
  name: 'pdf',
  mount: mountPdfTile,
  unmount: unmountPdfTile,
  getElement: getPdfTileElement,
  wireEvents: wirePdfEvents,
  contextMenu: pdfContextMenu,
};
```

## Layout

- **Window bar**: documents menu, title, **Text | PDF** switch (`segmented`, icons `ui/type` and `ui/file`; documents
  written in the old editor), in PDF view page navigation, zoom (click % = fit width), the markup
  tools — comment (C), text box (T), draw (D), shape (R), link (L) — and the
  Comments panel toggle; undo / redo; for documents, "PDF up to date / not
  updated", **Update PDF** and **Open in Word** (`apps/word`); **Print**
  (`ui/printer`, enabled while a document is open: fetches
  `/api/pdfs/:id/file` and opens the shell's print dialog,
  `openPrintDialog({ source: { blob } })`, imported lazily so an older host
  only says printing needs a newer LiteAura); the **Open a PDF** icon button. There is no New: documents are written in Word.
  In a window up to 700px or on a phone it is a compact toolbar
  (`compactToolbar`): the Documents menu, the title and the Comments toggle
  (`data-keep`) keep the front and Open, Print, history, the markup tools, zoom and
  the page arrows fold — from the end — into the shared **More** menu (⋯). The
  clusters carry `data-fold` so the folding reaches inside them; the zoom
  readout is `data-foldable`; the page arrows fold whole with their readout,
  as one row of the menu.
- **Text** (older written documents): the A4 page read only
  (`createEditor(doc, { readOnly: true })`: no formatting row, no input, no
  autosave), with dashed guides where pages end. Update PDF prints it; Open in
  Word saves `Documents/<title>.html` (`saveToFiles`) and opens it in Word
  (`openWithPlugin`), which imports it as a new document.
- **Mode strip**: what a click does in the armed tool, its options, Done (Esc).
  A compact row too (`compactToolbar`): the hint wraps in place and the shape
  switch folds into its own More before Done has to.
- **Selection bar**: selecting text offers highlight / underline / strike /
  comment / link / copy.
- **Comments panel**: comments by page with Edit / Reply / Delete, and page
  marks (watermark, header & footer) with Remove. Clicking a comment on the page
  focuses it in the panel. The body is a pane stack (`paneStack` over
  `.pdf-main`): wide, the panel sits beside the page; in a window up to 700px
  or on a phone the page is the floor, the rail a strip across the top of it,
  and the panel a pane that slides over the page from the bar's Comments
  button, with the shared Back in its head (`data-pane-bar`); Escape, the
  phone's Back and the edge swipe close it.
- **Rail**: lazy thumbnails, drag to reorder, `…` / right-click page menu, `+`.
  On a touch screen the `…` stays visible on every page and the menu also
  offers *Move earlier* / *Move later*, so pages reorder without a drag.

## How it renders

The window renders **the real document in the browser**, not a picture of it:

- Loads PDF.js from the vendored [`web/vendor/pdfjs`](../../../web/vendor/pdfjs)
  and paints each page to a `<canvas>` at `zoom × devicePixelRatio`.
- Lays PDF.js's **text layer** over the canvas, so text is selectable and
  copyable and zoom stays crisp with no server round-trip.
- `cMapUrl` / `standardFontDataUrl` point at the vendored `cmaps/` and
  `standard_fonts/`, so CID-keyed docs and PDFs without embedded fonts render.
  **Don't drop those directories.**
- Thumbnails come from the same loaded document (quick pass, then sharp), so
  the rail costs no extra network requests.
- The page bytes come from `GET /api/pdfs/:id/file` (inline, `no-store`).

There is no server-side rasteriser: pdf.js renders everything in the browser.

## Gotchas (learned the hard way)

- **Never let a flex parent size the page.** The viewer pins the page box from
  the pdf.js viewport.
- **Set `--scale-factor`** on the page element to the viewport scale or the text
  layer drifts.
- **All PDF↔screen maths goes through the viewport** (`convertToViewportRectangle`
  / `convertToPdfPoint`), so overlays, clicks and drags stay right on rotated
  pages and non-zero MediaBoxes.
- **Every server edit goes through `edit()`**: it applies the returned history,
  drops the pdf.js document and re-renders (agent edits too, via `agent:actions`).
- **No confirmations for undoable edits** (page delete included); the toast says
  how to undo. Deleting a whole document still confirms — it is not undoable.

## Editing text

Text is written in Word. Documents written here before keep a read-only
**Text** view and move to Word with **Open in Word**. PDFs get find & replace (doc menu) and comments; their text is not
retyped in place.

## Widget

`web/widgets.json` offers one desktop widget, `recent` ("Recent PDFs"),
drawn by `web/widget.js` with `web/widget.css` (prefix `pdf-w-`). It has no
settings. Sizes:

| Size | Shows |
|---|---|
| 2x2 (default) | The latest PDFs, one line each. |
| 4x2 | The same in two columns with the page count before the time, one column on a narrow phone card. |
| 4x4 | The latest PDF big, its first page drawn in the widget with the vendored pdf.js from `GET /api/pdfs/:id/file` (about 480 px wide, the icon until it is drawn or if it fails), the others listed under it. |

The PDFs come from `GET /api/pdfs`, newest first. Each row shows the PDF icon, the name and when it was last edited
("5 min. ago", "yesterday", then the date; `Intl.RelativeTimeFormat` in the
user's language); the rows that do not fit are left out.
A tap on a row (or on the big preview) opens it in the window
(`{ pdf_id }` through `openPluginWith`, taken by `plugin.js` on mount or on
`plugin:focus`). PDFs are imported, never created, so there is no + button. Empty: the app icon and a line; a tap opens the
window. It reloads once a minute while the desktop shows it, when it shows again, and on a `pdf_*` assistant action.

The layout and the code are shared with the other office widgets (Word,
Impress, Calc, Editor, PDF): only the adapter at the end of `widget.js` and
the preview rules at the end of `widget.css` differ.

## Development

The app serves the installed copy at `data/plugins/pdf/web/`. Copy or reinstall
after editing.
