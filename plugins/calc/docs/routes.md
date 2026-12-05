# Calc: REST routes

All routes are `auth`, registered in [`src/plugin.rs`](../src/plugin.rs).

| Method | Path | Body / query | Purpose |
|---|---|---|---|
| `GET` | `/api/spreadsheets` | | List spreadsheets: `[{ id, title, rows, cols, updated_at }]`. |
| `POST` | `/api/spreadsheets` | `{ title, rows?, cols?, workbook? }` | Create. Answers `{ id, title, workbook, values }`. |
| `POST` | `/api/spreadsheets/import` | multipart file, `?name=` | Import `.xlsx`, `.ods` (sniffed) or `.csv` (by name) as a new spreadsheet: `{ id, title, sheets }`. |
| `POST` | `/api/spreadsheets/evaluate` | `{ workbook }` (or an older `{ cells }`) | Compute a workbook as the window holds it, saved or not: `{ values: [ { "A1": { t, v } }, … ] }`, one map per sheet (`{ values: { … } }` for `cells`). |
| `POST` | `/api/spreadsheets/sort` | `{ workbook, sheet, range, keys: [{ col, desc }], header }` | Sort a range of the window's workbook; answers the range's new `cells` and `formats` (`""` / `null` where now empty) so the window applies them as one undo step. `col` is a letter or a 0-based index. |
| `GET` | `/api/spreadsheets/:id` | | Read: `{ id, title, workbook, values, updated_at }`, plus the first sheet as `rows`, `cols`, `cells`, `col_widths` for older clients. |
| `PUT` | `/api/spreadsheets/:id` | `{ title?, workbook? }` (or an older `{ cells?, col_widths? }`) | Save. `workbook` replaces the stored one (validated: names, limits, formats); `cells` merge into the active sheet. |
| `DELETE` | `/api/spreadsheets/:id` | | Delete. |
| `GET` | `/api/spreadsheets/:id/export` | `?format=xlsx\|ods` (default `ods`) | Export every sheet, with each formula's computed result. |

A computed value is `{ "t": "n", "v": 6.8 }` (number), `"s"` (text), `"b"`
(boolean), `"e"` with the error code (`#DIV/0!`, `#VALUE!`, `#NAME?`,
`#REF!`, `#NUM!`, `#N/A`, `#CIRC!`, `#ERROR!`) or `"z"` (empty).

Limits: 64 sheets, 200,000 cells per workbook, 10,000 characters per cell,
10,000 rows by 200 columns per sheet, 24 charts per sheet; request bodies up
to the route's own cap (not axum's 2 MB default). Responses use
`{ "success": true, "data": … }`. A malformed or hostile archive (bad zip,
corrupt XML, an entry that inflates past 64 MB) is rejected with `400` before
anything is stored.
