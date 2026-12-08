# Calc: window surface

[`web/plugin.js`](../web/plugin.js), class prefix `calc-*`. The bar, the
formula bar, the empty state and the spreadsheet menu are styled in core
(`web/css/tiles.css`, "Calc"); everything the workbook added (formatting row,
virtual grid, tabs, charts, popups) is in [`web/plugin.css`](../web/plugin.css),
linked once by `ensureStylesheet`. Pure helpers live in
[`web/sheet.js`](../web/sheet.js) (cell text, refs, number formats, dates,
filters, the grid's axes) and [`web/chart.js`](../web/chart.js) (charts as
SVG), both tested by plain node scripts (`sheet.test.mjs`, `chart.test.mjs`).

```js
export default { name: 'calc', icon: 'ui/calc', mount, unmount, getElement, wireEvents, contextMenu };
```

## Layout, top to bottom

- **Bar** (merged with the window controls): the spreadsheet menu, the
  title, a mono save state ("SAVED 14:02", "UNSAVED", "SAVING…"), Save now,
  a New pill, Undo, Redo, Zoom out, Zoom in. The menu lists the
  spreadsheets and, in its footer, New, Import (`.xlsx`, `.ods`, `.csv`),
  Save as `.xlsx`, Save as `.ods` and Delete.
- **Formatting row**: one compact row of icon tools, folding into the
  shared "More" menu when narrow (`compactToolbar`): bold, italic,
  underline, strikethrough, text colour and fill (swatch popups); align
  left / centre / right, wrap, borders (all, outside, inside, one side,
  thick outside, none); number format (automatic, number, percent,
  currency, date, time, date and time, text, more / fewer decimals) and
  clear formatting; sort, filter, freeze panes, insert chart. A pressed
  tool shows the active cell's state.
- **Formula bar**: the cell or range (`B2:B4`) and the value or formula as
  the user types it (`2,50`, `=ROUND(B5;1)` in Italian; a date cell shows
  its date).
- **Grid** (virtual, below).
- **Foot**: the sheet tabs (click to switch; click the active tab or
  right-click for Rename, Duplicate, Move left / right, Delete; double
  click renames; `+` adds a sheet after the active one) and a mono status
  line: the cell count, a range's sum / average / count, or what an error
  in the selected cell means. On a phone the tabs take the whole row.

## The virtual grid

Only the cells in view are in the DOM (up to 10,000 rows by 200 columns).
`.calc-vwrap` scrolls a sizer (`.calc-sizer`) sized to the sheet; over it
a sticky viewport (`.calc-view`) holds the zoomed content (`.calc-content`,
CSS `zoom` 0.5 to 2 from a pinch, Ctrl+wheel or the bar) with nine clipped
panes: the corner, the frozen and scrolling column headers, the frozen and
scrolling row headers, and four body panes (frozen corner, frozen rows,
frozen columns, the scrolling body). Each pane's layer of absolutely placed
cells is translated by the scroll offset; cells are reused while they stay
in view and created or dropped as they enter or leave it. Positions come
from prefix sums of the column widths and row heights (`buildAxis`,
`indexAt`); a row hidden by the filter has height 0. The selection is drawn
as boxes per pane (`.calc-selbox`, `.calc-activebox`); charts float in the
body layer at their anchor cell.

Each cell paints its format inline (weight, style, decoration, colour,
fill, alignment, borders, wrap) and its text through `formattedText`:
numbers right, text left, errors centred unless aligned; text runs on over
empty cells to its right. Cells keep the `calc-cell--data` class and
`data-ref` the core layout checks look for.

## Editing

- Selection by drag (scrolling on near the edge), Shift+click,
  Shift+arrows, a header click (whole column or row, drag for several), the
  corner (everything), Ctrl+A. Ctrl+arrows jump to the edge of the data,
  Page Up / Down move by a screen, Ctrl+Page Up / Down switch sheets.
- Enter, F2 or a double click edit; a typed key replaces. What is typed is
  stored the way the cell's format reads it: a date in a date cell becomes
  its serial, a number in a percent cell a percent, anything in a text cell
  stays text (a leading `'`).
- Ctrl+B / I / U toggle bold, italic, underline.
- **Undo and redo** cover values, formats, sizes, freeze, filter, charts and
  tab changes alike: one step per action, 200 kept.
- Copy, cut, paste: other apps get the shown text, tab-separated; cells
  copied here keep formulas (relative refs moved, other-sheet refs too) and
  formats.
- Column widths and row heights: drag a header's edge (a selected run of
  whole columns or rows resizes together), double click to reset.
- **Sort**: the sort popup sorts the selection (or the table around the
  cell) by up to four columns, each ascending or descending, with a header
  row option; the plugin sorts (`/api/spreadsheets/sort`) and the result
  applies as one undo step. The cell menu has quick ascending / descending.
- **Filter**: the filter tool sets an autofilter on the selection (or the
  table around the cell); its header row shows a button per column that
  opens a list of the column's values with checkboxes, a condition field
  (`>100`, `<>x`, `ap*`), quick sorts, clear and remove.
- **Freeze**: top row, first column, both, or above and left of the cell.
- **Charts**: insert from the selection (or the table around the cell) as
  column, bar, line, area or pie; drag to move (snaps to a cell), drag the
  corner to resize, double click (or the cell menu) to edit type, title,
  range, header and label options, or delete; Delete removes the selected
  chart. Drawn by `chart.js` as SVG with a fixed colour order, a legend for
  two or more series and a tooltip per mark.

## Integration

- `wireCalcEvents` reacts to agent actions: the window flushes local edits,
  then reloads the spreadsheet the AI touched (keeping the selection), and
  fetches and saves a `calc_export`.
- Files' "open with" hands `.ods` (and any file passed to Calc) to the
  import route.
- `calcContextMenu(ctx)` adds cell entries (edit, copy, cut, paste, clear,
  sort, chart, undo, redo) or chart entries, then New, Save, Save as
  `.xlsx` / `.ods` and Delete.

## Widget

`web/widgets.json` offers one desktop widget, `recent` ("Recent spreadsheets"),
drawn by `web/widget.js` with `web/widget.css` (prefix `calc-w-`). It has no
settings. Sizes:

| Size | Shows |
|---|---|
| 2x2 (default) | The latest spreadsheets, one line each. |
| 4x2 | The same in two columns (one on a narrow phone card). |
| 4x4 | The latest spreadsheet big: the first 5 columns by 9 rows of the sheet it was left on (`workbook.active`), computed values from `GET /api/spreadsheets/:id`, numbers right aligned, no number formats; the icon when those cells are empty. The others are listed under it. |

The spreadsheets come from `GET /api/spreadsheets`, newest first. Each row shows the Calc icon, the name and when it was last edited
("5 min. ago", "yesterday", then the date; `Intl.RelativeTimeFormat` in the
user's language); the rows that do not fit are left out.
A tap on a row (or on the big preview) opens it in the window
(`{ sheet_id }` through `openPluginWith`, taken by `plugin.js` on mount or on
`plugin:focus`). The + in the head opens the window on a new spreadsheet (`{ new: token }`: `takeNewHandOff()` runs `newDoc()` once per token). Empty: the app icon and a line; a tap opens the
window. It reloads once a minute while the desktop shows it, when it shows again, and on a `calc_*` assistant action.

The layout and the code are shared with the other office widgets (Word,
Impress, Calc, Editor, PDF): only the adapter at the end of `widget.js` and
the preview rules at the end of `widget.css` differ.

## Development

The app serves the installed copy of the plugin's web files; copy or
reinstall after editing.
