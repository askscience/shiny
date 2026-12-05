# Calc: agent tools

Spreadsheets are JSON to the model. A spreadsheet (`sheet_id`: UUID or exact
title, the most recent one when omitted) holds tabs (`sheet`: name or
1-based number, the active tab when omitted). Cells are addressed like `A1`
up to `GR10000`; a value starting with `=` is a formula, computed by the
plugin's engine for the window, the tools and the exports alike.

| Tool | Params | Returns / behaviour |
|---|---|---|
| `calc_read` | `{ sheet_id?, sheet?, range? }` | `{ sheet_id, title, sheets, sheet, rows, cols, cells, values, formats?, charts?, freeze?, filter?, count, updated_at, hint }`. `values` is what each formula computes to. Over 3000 cells, the first rows are listed and `truncated` says how to read the rest. |
| `calc_write` | `{ sheet_id?, sheet?, cells, title? }` | Upserts the listed cells; `""` clears one. Keys may name a tab (`"Data!B2"`, `"'My tab'!A1"`). Accepts every older shape (pairs, `cell`, `ref`+`value`, `data` rows with `start`). Refuses to clear most of a sheet (use `calc_clear`). |
| `calc_clear` | `{ sheet_id?, sheet?, range? }` | Clears values of a range, a tab, or (neither given) every tab. Formats and charts stay. |
| `calc_create` | `{ title?, cells?, rows?, cols?, sheets? }` | New spreadsheet; `cells`/`data` fill the first tab; `sheets: [{ name, cells?/data? }]` creates several tabs. An empty twin of the same title made in the last five minutes is filled instead of duplicated. |
| `calc_list` | `{}` | `{ spreadsheets: [{ sheet_id, title, rows, cols, updated_at }], count }`. |
| `calc_delete` | `{ sheet_id, confirm: true }` | Deletes a whole spreadsheet (`sheet_id` required). |
| `calc_sheets` | `{ action, sheet?, name?, position?, confirm? }` | `list`, `add`, `rename` (formulas follow), `delete` (needs `confirm` when the tab holds cells; references become `#REF!`; the last tab stays), `duplicate`, `move`, `activate`. Returns the tabs. |
| `calc_format` | `{ range \| ranges, bold?, italic?, underline?, strike?, color?, fill?, align?, valign?, wrap?, border?, border_style?, number_format?, decimals?, thousands?, currency_symbol?, clear?, col_width?, row_height? }` | Changes only the given properties of every cell in the range. Colours are `#rrggbb`, a simple name or `none`. |
| `calc_sort` | `{ range?, by, desc?, header? }` | Sorts rows by one or more columns (`by: "C"` or `[{ column, desc }]`); values, formulas (refs shifted) and formats move together; empty cells last. |
| `calc_filter` | `{ range?, column?, values?, condition?, clear_column?, off? }` | Sets the autofilter range and a column's filter (shown texts and/or a condition like `>100`, `<>x`, `ap*`). Returns the hidden rows. |
| `calc_chart` | `{ action?, chart_id?, type?, range?, title?, anchor?, width?, height?, header?, labels? }` | `add` (default), `update`, `delete`, `list`; types `column bar line area pie`. |
| `calc_freeze` | `{ rows?, cols? }` | Frozen top rows and left columns (0 unfreezes). |
| `calc_export` | `{ sheet_id?, format: "xlsx" \| "ods" }` | Returns `{ url, filename }`; the window fetches the file and saves it to Documents. |
| `calc_import` | `{ path, title? }` | Opens a `.xlsx`, `.ods` or `.csv` file from the user's home (paths are confined to it, 64 MB at most) as a new spreadsheet. |

## Rules (from [`skills/calc.md`](../skills/calc.md))

- When asked to create a spreadsheet, put initial content in it before
  replying. Never leave an empty sheet.
- Always pass the `sheet_id`, and `sheet` with several tabs.
- Never `calc_delete` unless explicitly asked; never clear a sheet with empty
  strings (use `calc_clear`); a tab with data is deleted only with `confirm`.
- Formula values are plain strings (`"D2": "=B2-C2"`).

## Registration

Registered in [`src/plugin.rs`](../src/plugin.rs); the tools share
[`src/store.rs`](../src/store.rs) and [`src/workbook.rs`](../src/workbook.rs)
with the routes, so the AI and the window always see the same workbook.
