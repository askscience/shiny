-- A spreadsheet is a workbook: several named sheets, each with its cells,
-- cell formats, column widths, row heights, frozen panes, an autofilter and
-- charts, stored as one JSON document (see src/workbook.rs). Empty for rows
-- written before this migration: those are read from the single-sheet
-- `cells` / `col_widths` / `rows` / `cols` columns and become the first sheet
-- the next time they are saved.

ALTER TABLE spreadsheets ADD COLUMN workbook TEXT NOT NULL DEFAULT '';
