# Calc: spreadsheets

The `calc` plugin is Shiny's spreadsheet. A spreadsheet is a **workbook of
sheets** (tabs); each sheet is a grid of **A1-addressed cells** (up to 200
columns by 10,000 rows) stored as a JSON map (`"A1" -> "value"`), with
formats, column widths, row heights, frozen panes, charts and an autofilter.
`=`-prefixed formulas, including references to other sheets (`=Data!B2`,
`='My tab'!A1:B3`), are computed by the plugin's Rust engine
([`src/engine.rs`](../src/engine.rs)): one engine for the window, the AI
tools and the exports. The plugin reads and writes **`.xlsx`**
([`src/xlsx.rs`](../src/xlsx.rs)), **`.ods`**
([`src/ods_io.rs`](../src/ods_io.rs)) and reads **CSV**.

Part of the office suite with [`word`](../../word/docs/README.md) and
[`impress`](../../impress/docs/README.md).

| | |
|---|---|
| Plugin name | `calc` |
| Category | `Office` |
| Version / API level | `0.1.8` / `1` |
| Crate | `shiny-calc-plugin` (process plugin) |
| Database table | `spreadsheets` (the workbook JSON in `workbook`) |
| File formats | `.xlsx`, `.ods` (import and export), `.csv` (import) |
| Web surface | `plugins/calc/web/plugin.js` (prefix `calc-*`), `plugin.css` |

## What it adds

- The `calc_*` agent tools ([tools.md](tools.md)): cells, tabs, formatting,
  sort, filter, charts, frozen panes, import and export.
- The `/api/spreadsheets` REST routes ([routes.md](routes.md)).
- The Calc window ([window.md](window.md)): sheet tabs, a formatting row,
  a virtual grid, charts drawn as SVG.
- A desktop widget, "Recent spreadsheets": the latest spreadsheets, a tap
  opens one, + starts a new one; at 4x4 the top left cells of the latest
  ([window.md](window.md#widget)).

## Desktop search

Calc takes part in the launcher's search (`search = "titles"` in
`plugin.toml`, see [desktop-search.md](../../../docs/core/desktop-search.md)).
`src/search.rs` turns each spreadsheet into an item: its title, the sheet
names as the subtitle, the text of its cells as the body (formulas left out,
kept only when the user allows contents for Calc) and `{ "sheet_id": id }` to
open it. `store::insert`, `store::save` and `store::delete` send each change,
so the routes and the tools both keep the index current; the full list
answers a rebuild. The window opens a spreadsheet handed to it from the
launcher (`openById`, from `plugin:focus` or `window.__pendingPluginFocus`).

## Source layout

```
plugins/calc/
├── plugin.toml
├── skills/calc.md
├── migrations/001_init.sql      spreadsheets
├── migrations/002_col_widths.sql
├── migrations/003_workbook.sql  the workbook JSON column
├── src/
│   ├── engine.rs     formula engine (values, refs across sheets, functions)
│   ├── numfmt.rs     number formats (model, format codes, date serials)
│   ├── workbook.rs   the workbook model: sheets, formats, charts, sort, filter
│   ├── store.rs      the table, CSV import, file sniffing
│   ├── search.rs     what the desktop search gets
│   ├── xlsx.rs       .xlsx codec (values, formulas, styles, charts)
│   ├── ods_io.rs     .ods codec (values, formulas, styles, filters, freeze)
│   ├── routes.rs     REST routes
│   └── tools/mod.rs  agent tools
└── web/
    ├── plugin.js     the window
    ├── plugin.css    the window's own styles (grid, tabs, charts, popups)
    ├── sheet.js      cell text, refs, number formats, filters (no DOM)
    └── chart.js      charts as SVG (no DOM)
```

## Data model

A row of `spreadsheets` keeps the whole workbook in `workbook`:

```json
{ "sheets": [ { "name": "Sheet1", "cells": { "A1": "Item" },
                "formats": { "A1": { "b": true, "fill": "#fff3a3",
                                     "num": { "kind": "currency", "decimals": 2 } } },
                "col_widths": { "0": 140 }, "row_heights": { "1": 32 },
                "rows": 100, "cols": 26, "freeze": { "rows": 1, "cols": 0 },
                "charts": [ { "id": "…", "kind": "column", "range": "A1:B8",
                              "anchor": "E2", "width": 480, "height": 300,
                              "title": "", "header": true, "labels": true } ],
                "filter": { "range": "A1:D50", "columns": { "B": { "values": ["Rome"] } } } } ],
  "active": 0 }
```

A cell format holds `b i u s` (bold, italic, underline, strike), `color`,
`fill`, `align`, `valign`, `wrap`, `border` (`top/right/bottom/left`:
`thin|medium|thick|dashed`) and `num` (`kind`: `number|percent|currency|
date|time|datetime|text`, with `decimals`, `thousands`, `symbol`, and the
original format `code` when a file had one the model cannot rebuild).
Dates are serial numbers (days since 1899-12-30); a leading `'` keeps a
value as text.

Older rows (one grid in `cells`, `col_widths`, `rows`, `cols`) read as a
one-sheet workbook; every save mirrors the first sheet back into those
columns, so nothing older breaks.

## Files

- **.xlsx**: values, formulas (with the `_xlfn.` prefixes newer functions
  need), shared formulas on import, fonts, fills, borders, alignment, wrap,
  number formats, column widths, row heights, hidden rows, frozen panes, the
  autofilter, and bar / column / line / area / pie charts (as DrawingML
  charts, read back from drawings on import).
- **.ods**: values, formulas (OpenFormula), cell styles and data styles,
  widths and heights, frozen panes (`settings.xml`), the autofilter
  (database ranges). Charts are kept in the native format only: an `.ods`
  export leaves them out.
- **CSV**: one sheet; a `;` file is read as decimal-comma.

The window imports and exports through `/api/spreadsheets/import` and
`/:id/export?format=xlsx|ods`; save goes to the user's home through
[`web/js/files.js`](../../../web/js/files.js) `saveOrDownload`.

## Related

[tools](tools.md) · [routes](routes.md) · [window](window.md) ·
[word](../../word/docs/README.md) · [impress](../../impress/docs/README.md) ·
[plugin system](../../../docs/plugins/README.md).
