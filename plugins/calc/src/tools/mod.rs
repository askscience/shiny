//! Calc plugin tools: spreadsheets (workbooks of several sheets) for the
//! assistant, with everything the window can do: read, write, clear,
//! create, list, delete, sheets (tabs), formatting, sorting, filters,
//! charts, frozen panes, and `.xlsx` / `.ods` import and export.
//!
//! A spreadsheet lives in the plugin's `spreadsheets` table as a workbook
//! (see `workbook.rs`); reads and writes go through `store.rs`, the same
//! code the window's routes use.

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use sqlx::SqlitePool;
use std::collections::BTreeMap;

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::engine::{self, parse_range, Pos};
use crate::store::{self, Stored};
use crate::workbook::{self, Chart, Filter, FilterCol, FormatPatch, Sheet, Workbook, MAX_CELLS, MAX_CELL_VALUE_LEN};

/// Cells `calc_read` returns at most in one call (ask for a `range` for more).
const READ_LIMIT: usize = 3000;

async fn last_sheet_id(pool: &SqlitePool, user_id: &str) -> Result<Option<String>, AppError> {
    Ok(sqlx::query_scalar("SELECT id FROM spreadsheets WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 1")
        .bind(user_id)
        .fetch_optional(pool)
        .await?)
}

/// Resolve a `sheet_id` param to a real spreadsheet id. Accepts the UUID id,
/// or — because the model often passes the human title instead — a title
/// matched case-insensitively. Empty/missing uses the most recently used sheet.
async fn resolve_sheet_id(pool: &SqlitePool, user_id: &str, sheet_id: Option<String>) -> Result<Option<String>, AppError> {
    let Some(sheet_id) = sheet_id.filter(|s| !s.trim().is_empty()) else {
        return last_sheet_id(pool, user_id).await;
    };
    let sheet_id = sheet_id.trim();
    let by_id: Option<String> = sqlx::query_scalar("SELECT id FROM spreadsheets WHERE id = ?1 AND user_id = ?2")
        .bind(sheet_id)
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    if by_id.is_some() {
        return Ok(by_id);
    }
    let by_title: Option<String> = sqlx::query_scalar(
        "SELECT id FROM spreadsheets WHERE lower(title) = lower(?1) AND user_id = ?2 ORDER BY updated_at DESC LIMIT 1",
    )
    .bind(sheet_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(by_title)
}

/// The spreadsheet a tool call is about, loaded.
async fn target(ctx: &PluginCtx, req: &ToolRequest<'_>) -> Result<Stored, AppError> {
    let pool = ctx.pool().await;
    let id = resolve_sheet_id(pool, req.traveler_id, req.params.param_str("sheet_id"))
        .await?
        .ok_or_else(|| AppError::NotFound("Spreadsheet not found".into()))?;
    store::load(pool, req.traveler_id, &id).await?.ok_or_else(|| AppError::NotFound("Spreadsheet not found".into()))
}

/// A param that may be text or a number (`"sheet": 2`).
fn param_text(params: &Value, key: &str) -> Option<String> {
    match params.get(key)? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// The tab a call names (`sheet`: its name or 1-based position), else the
/// active one.
fn tab_index(wb: &Workbook, params: &Value) -> Result<usize, String> {
    let name = param_text(params, "sheet").or_else(|| param_text(params, "tab"));
    wb.find_sheet(name.as_deref()).ok_or_else(|| {
        let names: Vec<&str> = wb.sheets.iter().map(|s| s.name.as_str()).collect();
        format!("No sheet called \"{}\" — the sheets are: {}", name.unwrap_or_default(), names.join(", "))
    })
}

fn value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => if *b { "TRUE".into() } else { "FALSE".into() },
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Column letters for a 0-based index: 0 → A, 25 → Z, 26 → AA.
fn column_name(index: usize) -> String {
    engine::col_name(index as u32)
}

/// Rows of values into `{ "A1": …, "B1": … }`, skipping empty values;
/// `origin` is where the first value lands.
fn rows_to_cells(rows: &[Value], origin: Pos) -> Map<String, Value> {
    let mut map = Map::new();
    for (r, row) in rows.iter().enumerate() {
        let Some(values) = row.as_array() else { continue };
        for (c, value) in values.iter().enumerate() {
            if value.is_null() || value.as_str().is_some_and(|s| s.is_empty()) {
                continue;
            }
            map.insert(format!("{}{}", column_name(origin.col as usize + c), origin.row as usize + r), value.clone());
        }
    }
    map
}

fn incoming_cells(params: &Value) -> Result<Map<String, Value>, AppError> {
    normalize_cells(incoming_cells_raw(params)?)
}

/// `calc_create`'s optional seed cells: none given is an empty sheet, but
/// cells that are given are checked exactly like `calc_write` checks them, so
/// a bad reference is an error instead of a silently empty sheet.
fn initial_cells(params: &Value) -> Result<Map<String, Value>, AppError> {
    match incoming_cells_raw(params) {
        Ok(raw) => normalize_cells(raw),
        Err(_) => Ok(Map::new()),
    }
}

/// Accept cell input in whatever JSON shape the model naturally emits, and
/// normalize it to a `{ "A1": value }` map:
///  - `{ cells: {A1: "v", ...} }` (keys may name a sheet: `"Data!A1"`)
///  - `{ cells: [["A1","v"], ...] }` (array of [ref, value] pairs)
///  - `{ cells: [{"A1":"v"}, ...] }` (array of single-cell objects)
///  - `{ cell: {A1: "v"} }` or `{ ref: "A1", value: "v" }` (one cell)
///  - `{ data: [["Item","Cost"],[…]] }` rows (row 1 at A1, or at `start`)
///  - top-level `{ A1: "v", ... }` next to `sheet_id`/`title`
fn incoming_cells_raw(params: &Value) -> Result<Map<String, Value>, AppError> {
    if let Some(obj) = params.get("cells").and_then(|v| v.as_object()) {
        return Ok(obj.clone());
    }
    if let Some(arr) = params.get("cells").and_then(|v| v.as_array()) {
        let mut map = Map::new();
        for item in arr {
            if let Some(pair) = item.as_array() {
                if pair.len() == 2 {
                    if let Some(k) = pair[0].as_str() {
                        map.insert(k.to_string(), pair[1].clone());
                    }
                }
            } else if let Some(obj) = item.as_object() {
                for (k, v) in obj {
                    map.insert(k.clone(), v.clone());
                }
            }
        }
        return Ok(map);
    }
    if let Some(cell) = params.get("cell").and_then(|v| v.as_object()) {
        return Ok(cell.clone());
    }
    // A table of rows — `data: [["Item","Cost"],["Flights",184]]` — is how
    // models write a sheet when they do not think in cell names. Row 1 is A1
    // unless `start` names another corner.
    let origin = params.param_str("start").and_then(|s| engine::parse_ref(&s)).unwrap_or(Pos { row: 1, col: 0 });
    for key in ["data", "rows", "values", "table"] {
        if let Some(rows) = params.get(key).and_then(|v| v.as_array()) {
            if rows.iter().all(|r| r.is_array()) && !rows.is_empty() {
                return Ok(rows_to_cells(rows, origin));
            }
        }
    }
    if let (Some(r), Some(v)) = (params.param_str("ref"), params.get("value")) {
        let mut map = Map::new();
        map.insert(r, v.clone());
        return Ok(map);
    }
    if let Some(obj) = params.as_object() {
        const KNOWN: &[&str] = &["sheet_id", "title", "cells", "cell", "ref", "value", "rows", "cols", "name", "sheet", "tab", "start", "sheets"];
        let mut map = Map::new();
        for (k, v) in obj {
            if !KNOWN.contains(&k.as_str()) {
                map.insert(k.clone(), v.clone());
            }
        }
        if !map.is_empty() {
            return Ok(map);
        }
    }
    Err(AppError::BadRequest(
        "cells required — pass an object like {\"A1\":\"100\",\"B1\":\"=SUM(A1:A5)\"} under \"cells\"".into(),
    ))
}

/// Normalize model-provided cells into `{ "A1": "value" }` form (a key may
/// carry its sheet: `"Data!B2"`, `"'My sheet'!B2"`):
/// - refs are uppercased and validated (must be plain `A1`-style refs —
///   anything else gets a clear error instead of being stored junk),
/// - numbers/bools are stringified.
fn normalize_cells(map: Map<String, Value>) -> Result<Map<String, Value>, AppError> {
    let mut out = Map::new();
    for (k, v) in map {
        let (sheet, cell) = split_sheet_key(&k);
        let cell = cell.trim().to_uppercase();
        if !crate::routes::is_valid_cell_ref(&cell) {
            return Err(AppError::BadRequest(format!(
                "invalid cell ref '{k}' — use A1-style references like \"B7\" (or \"Sheet2!B7\"), up to column GR and row 10000"
            )));
        }
        let value = match v {
            Value::String(s) => s,
            Value::Number(n) => n.to_string(),
            Value::Bool(b) => if b { "TRUE".into() } else { "FALSE".into() },
            Value::Null => String::new(),
            other => {
                return Err(AppError::BadRequest(format!(
                    "cell {cell}: value must be a string, number or bool, got {}",
                    rtype(&other)
                )))
            }
        };
        let key = match sheet {
            Some(s) => format!("{s}!{cell}"),
            None => cell,
        };
        out.insert(key, Value::String(value));
    }
    Ok(out)
}

/// `Data!B2` → (Some("Data"), "B2"); `'My sheet'!B2` unquoted; `B2` alone.
fn split_sheet_key(k: &str) -> (Option<String>, String) {
    match k.rsplit_once('!') {
        Some((s, c)) => {
            let s = s.trim();
            let s = s.strip_prefix('\'').and_then(|x| x.strip_suffix('\'')).map(|x| x.replace("''", "'")).unwrap_or_else(|| s.to_string());
            (Some(s), c.to_string())
        }
        None => (None, k.to_string()),
    }
}

fn rtype(v: &Value) -> &'static str {
    match v {
        Value::Array(_) => "array",
        Value::Object(_) => "object",
        _ => "value",
    }
}

/// Write normalized cells into a workbook (`default` is the tab for keys
/// that name none). Returns how many cells were written.
fn apply_cells(wb: &mut Workbook, default: usize, cells: &Map<String, Value>) -> Result<usize, AppError> {
    let mut n = 0;
    for (k, v) in cells {
        let (sheet, cell) = split_sheet_key(k);
        let si = match sheet {
            Some(name) => wb
                .find_sheet(Some(&name))
                .ok_or_else(|| AppError::BadRequest(format!("No sheet called \"{name}\" (cell {k}) — add it with calc_sheets first")))?,
            None => default,
        };
        let text = value_to_string(v);
        if text.chars().count() > MAX_CELL_VALUE_LEN {
            return Err(AppError::BadRequest(format!("Value in {k} is too long (max {MAX_CELL_VALUE_LEN} chars)")));
        }
        let s = &mut wb.sheets[si];
        if text.trim().is_empty() {
            s.cells.remove(&cell);
        } else {
            s.cells.insert(cell, text);
        }
        n += 1;
    }
    for s in &mut wb.sheets {
        s.fit();
    }
    if wb.cell_count() > MAX_CELLS {
        return Err(AppError::BadRequest(format!("Too many cells (max {MAX_CELLS})")));
    }
    Ok(n)
}

async fn save(ctx: &PluginCtx, req: &ToolRequest<'_>, s: &Stored, title: &str, wb: &mut Workbook) -> Result<(), AppError> {
    wb.validate().map_err(AppError::BadRequest)?;
    store::save(ctx.pool().await, req.traveler_id, &s.id, title, wb).await?;
    Ok(())
}

fn sheet_names(wb: &Workbook) -> Vec<String> {
    wb.sheets.iter().map(|s| s.name.clone()).collect()
}

fn bad(action: &str, msg: impl Into<String>) -> Result<ActionOutcome, AppError> {
    Ok(ActionOutcome::error(action, msg))
}

/* ── calc_create ────────────────────────────────────────────── */

pub struct CalcCreate;

#[async_trait]
impl Tool for CalcCreate {
    fn name(&self) -> &str { "calc_create" }
    fn aliases(&self) -> &[&str] { &["create_spreadsheet", "create_sheet", "new_sheet", "new_spreadsheet", "spreadsheet_create"] }
    fn step_label(&self) -> &str { "Creating spreadsheet…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_create` — Create a new spreadsheet. params: `{ title?: string, cells?: { A1: \"value\", ... }, rows?: number, cols?: number, sheets?: [{ name, cells? | data? }] }` — `cells` optionally seeds the first sheet so one call creates AND fills it; `sheets` creates several named tabs at once; returns the new `sheet_id`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled");
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        if n > 0 { format!("Created spreadsheet \"{title}\" with {n} cells") } else { format!("Created spreadsheet \"{title}\"") }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let title = req.params.param_str("title").filter(|t| !t.trim().is_empty()).unwrap_or_else(|| "Untitled".into());
        let title: String = title.trim().chars().take(120).collect();
        let rows = req.params.param_u32("rows").unwrap_or(workbook::DEFAULT_ROWS).clamp(1, engine::MAX_ROWS);
        let cols = req.params.param_u32("cols").unwrap_or(workbook::DEFAULT_COLS).clamp(1, engine::MAX_COLS);

        let mut wb = Workbook::default();
        wb.sheets[0].rows = rows;
        wb.sheets[0].cols = cols;
        let mut count = 0;
        if let Some(list) = req.params.get("sheets").and_then(|v| v.as_array()).filter(|l| !l.is_empty()) {
            wb.sheets.clear();
            for (i, spec) in list.iter().enumerate() {
                let name = spec.param_str("name").unwrap_or_else(|| format!("Sheet{}", i + 1));
                let at = wb.add_sheet(Some(&name), None).map_err(AppError::BadRequest)?;
                wb.sheets[at].rows = rows;
                wb.sheets[at].cols = cols;
                let cells = initial_cells(spec)?;
                count += apply_cells(&mut wb, at, &cells)?;
            }
        } else {
            let cells = initial_cells(req.params)?;
            count = apply_cells(&mut wb, 0, &cells)?;
        }
        wb.validate().map_err(AppError::BadRequest)?;
        let pool = ctx.pool().await;

        // A model that first creates the sheet bare and then again with its
        // cells must not leave an empty twin behind: an empty sheet of the
        // same name made a moment ago is filled instead of duplicated.
        let empty_twin: Option<String> = sqlx::query_scalar(
            "SELECT id FROM spreadsheets WHERE user_id = ?1 AND lower(title) = lower(?2) \
             AND (cells IS NULL OR cells = '' OR cells = '{}') \
             AND (workbook = '' OR workbook NOT LIKE '%\"cells\":{\"%') \
             AND created_at >= datetime('now', '-5 minutes') \
             ORDER BY created_at DESC LIMIT 1",
        )
        .bind(req.traveler_id)
        .bind(&title)
        .fetch_optional(pool)
        .await?;
        let id = match empty_twin {
            Some(id) => {
                store::save(pool, req.traveler_id, &id, &title, &wb).await?;
                id
            }
            None => store::insert(pool, req.traveler_id, &title, &wb).await?,
        };
        Ok(ActionOutcome::ok(
            "calc_create",
            json!({ "sheet_id": id, "title": title, "rows": wb.sheets[0].rows, "cols": wb.sheets[0].cols, "count": count, "sheets": sheet_names(&wb) }),
        ))
    }
}

/* ── calc_write ─────────────────────────────────────────────── */

pub struct CalcWrite;

#[async_trait]
impl Tool for CalcWrite {
    fn name(&self) -> &str { "calc_write" }
    fn aliases(&self) -> &[&str] { &["set_cell", "set_cells", "write_sheet", "edit_spreadsheet", "update_spreadsheet"] }
    fn step_label(&self) -> &str { "Writing cells…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_write` — Write cell values into a spreadsheet. params: `{ sheet_id?: string, sheet?: string, title?: string, cells: { A1: \"value\", \"Data!B2\": \"…\" } }` — upserts only the listed cells; an empty-string value clears a cell; `sheet` picks the tab (name or 1-based number, default the active tab) and a key may name its own tab. Without `sheet_id` targets the most recently used spreadsheet.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("spreadsheet");
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Wrote {n} cells to \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let incoming = incoming_cells(req.params)?;
        let s = target(ctx, &req).await?;
        let mut wb = s.workbook.clone();
        let si = match tab_index(&wb, req.params) {
            Ok(i) => i,
            Err(e) => return bad("calc_write", e),
        };

        // Guard against accidental mass-clear: emptying most of a sheet in a
        // single write is almost always the model echoing back "cleaned"
        // cells. Point it at calc_clear or explicit small clears instead.
        let stored = &wb.sheets[si].cells;
        let clearing = incoming
            .iter()
            .filter(|(k, v)| value_to_string(v).trim().is_empty() && !k.contains('!') && stored.contains_key(k.as_str()))
            .count();
        if clearing >= 10 && clearing * 2 >= stored.len() {
            return Err(AppError::BadRequest(format!(
                "This write would clear {clearing} of {} cells in one call — if you mean to empty \
                 the whole sheet use calc_clear; if you only mean to clear a few cells, pass just \
                 those cells with an empty-string value.",
                stored.len()
            )));
        }
        let count = apply_cells(&mut wb, si, &incoming)?;
        let title = match req.params.param_str("title") {
            Some(t) if !t.trim().is_empty() => t.trim().chars().take(120).collect::<String>(),
            _ => s.title.clone(),
        };
        save(ctx, &req, &s, &title, &mut wb).await?;
        Ok(ActionOutcome::ok("calc_write", json!({ "sheet_id": s.id, "title": title, "sheet": wb.sheets[si].name, "count": count })))
    }
}

/* ── calc_clear ─────────────────────────────────────────────── */

pub struct CalcClear;

#[async_trait]
impl Tool for CalcClear {
    fn name(&self) -> &str { "calc_clear" }
    fn aliases(&self) -> &[&str] { &["clear_sheet", "clear_spreadsheet", "empty_sheet", "wipe_sheet"] }
    fn step_label(&self) -> &str { "Clearing spreadsheet…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_clear` — Clear cell values from a spreadsheet (keeps the sheets, their formats and charts). params: `{ sheet_id?: string, sheet?: string, range?: \"A1:C10\" }` — with `sheet` only that tab (with `range` only those cells), without it every tab; use this for \"clear/empty/reset the content\", never calc_delete.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("spreadsheet");
        let n = data.get("cleared").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Cleared {n} cells from \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let s = target(ctx, &req).await?;
        let mut wb = s.workbook.clone();
        let mut cleared = 0;
        let named = param_text(req.params, "sheet").is_some() || req.params.param_str("range").is_some();
        if named {
            let si = match tab_index(&wb, req.params) {
                Ok(i) => i,
                Err(e) => return bad("calc_clear", e),
            };
            let sheet = &mut wb.sheets[si];
            match req.params.param_str("range") {
                Some(r) => {
                    let Some((a, b)) = parse_range(&r, sheet.rows) else { return bad("calc_clear", format!("Bad range \"{r}\"")) };
                    sheet.cells.retain(|k, _| {
                        let keep = engine::parse_ref(k).is_none_or(|p| p.row < a.row || p.row > b.row || p.col < a.col || p.col > b.col);
                        if !keep {
                            cleared += 1;
                        }
                        keep
                    });
                }
                None => {
                    cleared = sheet.cells.len();
                    sheet.cells.clear();
                }
            }
        } else {
            for sheet in &mut wb.sheets {
                cleared += sheet.cells.len();
                sheet.cells.clear();
            }
        }
        save(ctx, &req, &s, &s.title, &mut wb).await?;
        Ok(ActionOutcome::ok("calc_clear", json!({ "sheet_id": s.id, "title": s.title, "cleared": cleared })))
    }
}

/* ── calc_read ──────────────────────────────────────────────── */

pub struct CalcRead;

#[async_trait]
impl Tool for CalcRead {
    fn name(&self) -> &str { "calc_read" }
    fn aliases(&self) -> &[&str] { &["read_sheet", "read_spreadsheet", "get_sheet", "get_spreadsheet"] }
    fn step_label(&self) -> &str { "Reading spreadsheet…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_read` — Read one tab of a spreadsheet. params: `{ sheet_id?: string, sheet?: string, range?: \"A1:D50\" }` — returns `sheet_id`, `title`, `sheets` (every tab's name), `sheet` (the tab read), `rows`, `cols`, `cells` (A1-style ref → value as written), `values` (each formula cell's computed result), `formats`, `charts`, `freeze`, `filter` and `updated_at`. Without `sheet_id` reads the most recently used spreadsheet; without `sheet` its active tab.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("spreadsheet");
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Read \"{title}\" ({n} cells)")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let s = target(ctx, &req).await?;
        let wb = &s.workbook;
        let si = match tab_index(wb, req.params) {
            Ok(i) => i,
            Err(e) => return bad("calc_read", e),
        };
        let sheet = &wb.sheets[si];
        let values = wb.evaluate().swap_remove(si);
        let range = req.params.param_str("range").and_then(|r| parse_range(&r, sheet.rows));
        let mut cells: BTreeMap<String, String> = sheet
            .cells
            .iter()
            .filter(|(k, _)| match (range, engine::parse_ref(k)) {
                (Some((a, b)), Some(p)) => p.row >= a.row && p.row <= b.row && p.col >= a.col && p.col <= b.col,
                _ => true,
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let total = cells.len();
        let truncated = total > READ_LIMIT;
        if truncated {
            // Row by row, the first rows first.
            let mut keys: Vec<(Pos, String)> = cells.keys().filter_map(|k| Some((engine::parse_ref(k)?, k.clone()))).collect();
            keys.sort();
            let keep: std::collections::BTreeSet<String> = keys.into_iter().take(READ_LIMIT).map(|(_, k)| k).collect();
            cells.retain(|k, _| keep.contains(k));
        }
        let mut out = json!({
            "sheet_id": s.id,
            "title": s.title,
            "sheets": sheet_names(wb),
            "sheet": sheet.name,
            "rows": sheet.rows,
            "cols": sheet.cols,
            "cells": cells,
            "values": engine::formula_results_json(&cells, &values),
            "count": total,
            "updated_at": s.updated_at,
            "hint": "`values` holds what each formula computes to (an error code like #DIV/0! when it fails) — report those instead of redoing the math. To change cells use calc_write {cells:{A1:\"...\"}}; a formula like =SUM(B1:B10) computes in the sheet; refs to other tabs read Data!A1 or 'My tab'!A1.",
        });
        if let (Some(o), Value::Object(meta)) = (out.as_object_mut(), workbook::sheet_meta_json(sheet)) {
            for (k, v) in meta {
                if matches!(k.as_str(), "formats" | "charts" | "freeze" | "filter") {
                    o.insert(k, v);
                }
            }
            if truncated {
                o.insert("truncated".into(), json!(format!("Only the first {READ_LIMIT} of {total} cells are listed — pass a `range` to read the rest.")));
            }
        }
        Ok(ActionOutcome::ok("calc_read", out))
    }
}

/* ── calc_list ──────────────────────────────────────────────── */

pub struct CalcList;

#[async_trait]
impl Tool for CalcList {
    fn name(&self) -> &str { "calc_list" }
    fn aliases(&self) -> &[&str] { &["list_sheets", "list_spreadsheets", "sheets", "spreadsheets"] }
    fn step_label(&self) -> &str { "Listing spreadsheets…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_list` — List the user's spreadsheets. params: `{}` — returns `sheet_id`, `title`, `rows`, `cols`, `updated_at` per spreadsheet.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Found {n} spreadsheets")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let rows = store::list(ctx.pool().await, req.traveler_id, 100).await?;
        let sheets: Vec<Value> = rows
            .iter()
            .map(|r| json!({ "sheet_id": r.0, "title": r.1, "rows": r.2, "cols": r.3, "updated_at": r.4 }))
            .collect();
        Ok(ActionOutcome::ok("calc_list", json!({ "spreadsheets": sheets, "count": sheets.len() })))
    }
}

/* ── calc_delete ────────────────────────────────────────────── */

pub struct CalcDelete;

#[async_trait]
impl Tool for CalcDelete {
    fn name(&self) -> &str { "calc_delete" }
    fn aliases(&self) -> &[&str] { &["delete_spreadsheet", "remove_spreadsheet"] }
    fn step_label(&self) -> &str { "Deleting spreadsheet…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_delete` — Delete a whole spreadsheet. params: `{ sheet_id: string, confirm: true }` — `sheet_id` (UUID or exact title) is required. To remove one tab use `calc_sheets` with `action: \"delete\"`.")
    }
    fn humanize(&self, _r: &str, _d: &Value) -> String {
        "Spreadsheet deleted".into()
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        // Required: a delete never falls back to the most recent sheet.
        let given = req.params.require_str("sheet_id")?;
        if given.trim().is_empty() {
            return Err(AppError::BadRequest("sheet_id required".into()));
        }
        if !req.params.param_bool("confirm").unwrap_or(false) {
            return bad(
                "calc_delete",
                "refusing: deleting a spreadsheet is permanent and cannot be undone. If the user \
                 wants to clear the content but keep the sheet, use calc_clear instead. Only call \
                 calc_delete with {\"confirm\":true} when the user explicitly asks to delete the \
                 whole spreadsheet/document.",
            );
        }
        let pool = ctx.pool().await;
        let Some(sheet_id) = resolve_sheet_id(pool, req.traveler_id, Some(given)).await? else {
            return bad("calc_delete", "Spreadsheet not found");
        };
        if !store::delete(pool, req.traveler_id, &sheet_id).await? {
            return bad("calc_delete", "Spreadsheet not found");
        }
        Ok(ActionOutcome::ok("calc_delete", json!({ "sheet_id": sheet_id })))
    }
}

/* ── calc_sheets ────────────────────────────────────────────── */

pub struct CalcSheets;

#[async_trait]
impl Tool for CalcSheets {
    fn name(&self) -> &str { "calc_sheets" }
    fn aliases(&self) -> &[&str] { &["calc_tabs", "spreadsheet_tabs", "add_sheet_tab", "calc_sheet"] }
    fn step_label(&self) -> &str { "Updating sheets…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_sheets` — Manage the tabs of a spreadsheet. params: `{ sheet_id?, action: \"list\"|\"add\"|\"rename\"|\"delete\"|\"duplicate\"|\"move\"|\"activate\", sheet?: name or 1-based number, name?: string, position?: 1-based number, confirm?: true }` — `add` creates `name` (at `position`, default the end); `rename` renames `sheet` to `name` (formulas follow); `delete` removes `sheet` (needs `confirm:true` when it holds cells; refs to it become #REF!); `duplicate` copies `sheet` (as `name`); `move` puts `sheet` at `position`; `activate` shows it in the window. Returns the tab names.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        match data.get("done").and_then(|v| v.as_str()) {
            Some(d) => d.to_string(),
            None => "Listed the sheets".into(),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        const A: &str = "calc_sheets";
        let s = target(ctx, &req).await?;
        let mut wb = s.workbook.clone();
        let action = req.params.param_str("action").unwrap_or_else(|| "list".into()).to_lowercase();
        let name = req.params.param_str("name").or_else(|| req.params.param_str("new_name"));
        let position = req.params.param_u32("position").map(|p| (p.max(1) - 1) as usize);
        let idx = || tab_index(&wb, req.params);
        let done = match action.as_str() {
            "list" => None,
            "add" | "create" | "new" => {
                let at = wb.add_sheet(name.as_deref(), position).map_err(AppError::BadRequest)?;
                wb.active = at;
                Some(format!("Added sheet \"{}\"", wb.sheets[at].name))
            }
            "rename" => {
                let i = match idx() { Ok(i) => i, Err(e) => return bad(A, e) };
                let Some(n) = name else { return bad(A, "rename needs `name`, the new name") };
                let old = wb.sheets[i].name.clone();
                match wb.rename_sheet(i, &n) {
                    Ok(new) => Some(format!("Renamed sheet \"{old}\" to \"{new}\"")),
                    Err(e) => return bad(A, e),
                }
            }
            "delete" | "remove" => {
                let i = match idx() { Ok(i) => i, Err(e) => return bad(A, e) };
                if !wb.sheets[i].cells.is_empty() && !req.params.param_bool("confirm").unwrap_or(false) {
                    return bad(A, format!(
                        "refusing: sheet \"{}\" holds {} cells. Pass confirm:true only when the user explicitly asked to delete this sheet.",
                        wb.sheets[i].name,
                        wb.sheets[i].cells.len()
                    ));
                }
                match wb.delete_sheet(i) {
                    Ok(gone) => Some(format!("Deleted sheet \"{}\"", gone.name)),
                    Err(e) => return bad(A, e),
                }
            }
            "duplicate" | "copy" => {
                let i = match idx() { Ok(i) => i, Err(e) => return bad(A, e) };
                match wb.duplicate_sheet(i, name.as_deref()) {
                    Ok(at) => {
                        wb.active = at;
                        Some(format!("Duplicated sheet as \"{}\"", wb.sheets[at].name))
                    }
                    Err(e) => return bad(A, e),
                }
            }
            "move" | "reorder" => {
                let i = match idx() { Ok(i) => i, Err(e) => return bad(A, e) };
                let Some(to) = position else { return bad(A, "move needs `position` (1 = first)") };
                let n = wb.sheets[i].name.clone();
                wb.move_sheet(i, to).map_err(AppError::BadRequest)?;
                Some(format!("Moved sheet \"{n}\""))
            }
            "activate" | "show" | "select" => {
                let i = match idx() { Ok(i) => i, Err(e) => return bad(A, e) };
                wb.active = i;
                Some(format!("Showing sheet \"{}\"", wb.sheets[i].name))
            }
            other => return bad(A, format!("Unknown action \"{other}\": use list, add, rename, delete, duplicate, move or activate")),
        };
        if done.is_some() {
            save(ctx, &req, &s, &s.title, &mut wb).await?;
        }
        let tabs: Vec<Value> = wb
            .sheets
            .iter()
            .enumerate()
            .map(|(i, sh)| json!({ "position": i + 1, "name": sh.name, "cells": sh.cells.len(), "active": i == wb.active }))
            .collect();
        Ok(ActionOutcome::ok(A, json!({ "sheet_id": s.id, "title": s.title, "sheets": tabs, "done": done })))
    }
}

/* ── calc_format ────────────────────────────────────────────── */

fn opt_bool(params: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter().find_map(|k| params.param_bool(k))
}

/// A colour param: `#rrggbb`, a few names, or "none"/"" to clear.
fn color_param(params: &Value, keys: &[&str]) -> Result<Option<Option<String>>, String> {
    let Some(raw) = keys.iter().find_map(|k| params.get(*k)) else { return Ok(None) };
    let text = match raw {
        Value::Null => return Ok(Some(None)),
        Value::String(s) => s.trim().to_lowercase(),
        _ => return Err("colours are text like \"#ff0000\"".into()),
    };
    if text.is_empty() || text == "none" || text == "transparent" || text == "default" {
        return Ok(Some(None));
    }
    let named = match text.as_str() {
        "red" => "#e53935",
        "green" => "#43a047",
        "blue" => "#1e88e5",
        "yellow" => "#fdd835",
        "orange" => "#fb8c00",
        "purple" => "#8e24aa",
        "grey" | "gray" => "#9e9e9e",
        "black" => "#000000",
        "white" => "#ffffff",
        "light yellow" => "#fff9c4",
        "light green" => "#c8e6c9",
        "light blue" => "#bbdefb",
        "light red" | "pink" => "#ffcdd2",
        "light grey" | "light gray" => "#eeeeee",
        other => other,
    };
    workbook::clean_color(named).map(|c| Some(Some(c))).ok_or_else(|| format!("\"{text}\" is not a colour: use #rrggbb"))
}

fn format_patch(params: &Value) -> Result<FormatPatch, String> {
    let mut p = FormatPatch {
        clear: params.param_bool("clear").unwrap_or(false),
        b: opt_bool(params, &["bold", "b"]),
        i: opt_bool(params, &["italic", "i"]),
        u: opt_bool(params, &["underline", "u"]),
        s: opt_bool(params, &["strike", "strikethrough"]),
        wrap: opt_bool(params, &["wrap", "wrap_text"]),
        color: color_param(params, &["color", "text_color", "font_color"])?,
        fill: color_param(params, &["fill", "background", "fill_color", "bg"])?,
        ..Default::default()
    };
    if let Some(a) = params.param_str("align") {
        let a = a.to_lowercase();
        p.align = Some(match a.as_str() {
            "left" | "start" => Some("left".into()),
            "center" | "centre" | "middle" => Some("center".into()),
            "right" | "end" => Some("right".into()),
            "" | "none" | "default" | "general" => None,
            other => return Err(format!("align \"{other}\": use left, center or right")),
        });
    }
    if let Some(a) = params.param_str("valign").or_else(|| params.param_str("vertical_align")) {
        let a = a.to_lowercase();
        p.valign = Some(match a.as_str() {
            "top" => Some("top".into()),
            "middle" | "center" | "centre" => Some("middle".into()),
            "bottom" => Some("bottom".into()),
            "" | "none" | "default" => None,
            other => return Err(format!("valign \"{other}\": use top, middle or bottom")),
        });
    }
    if let Some(b) = params.param_str("border").or_else(|| params.param_str("borders")) {
        let mode = b.to_lowercase();
        if !["all", "outer", "inner", "none", "top", "bottom", "left", "right"].contains(&mode.as_str()) {
            return Err(format!("border \"{b}\": use all, outer, inner, top, bottom, left, right or none"));
        }
        let style = params.param_str("border_style").unwrap_or_else(|| "thin".into()).to_lowercase();
        if !workbook::BORDER_STYLES.contains(&style.as_str()) {
            return Err(format!("border_style \"{style}\": use thin, medium, thick or dashed"));
        }
        p.border = Some((mode, style));
    }
    let kind = params.param_str("number_format").or_else(|| params.param_str("format"));
    if let Some(kind) = kind {
        let decimals = params.param_u32("decimals").map(|d| d.min(10) as u8);
        let thousands = params.param_bool("thousands");
        let symbol = params.param_str("currency_symbol").or_else(|| params.param_str("symbol"));
        p.num = Some(
            workbook::num_format_from(&kind, decimals, thousands, symbol)
                .ok_or_else(|| format!("number_format \"{kind}\": use number, percent, currency, date, time, datetime, text or general"))?,
        );
    } else if let Some(d) = params.param_u32("decimals") {
        p.num = Some(Some(crate::numfmt::NumFormat {
            kind: "number".into(),
            decimals: Some(d.min(10) as u8),
            thousands: params.param_bool("thousands").unwrap_or(false),
            ..Default::default()
        }));
    }
    Ok(p)
}

pub struct CalcFormat;

#[async_trait]
impl Tool for CalcFormat {
    fn name(&self) -> &str { "calc_format" }
    fn aliases(&self) -> &[&str] { &["format_cells", "calc_style", "style_cells", "spreadsheet_format"] }
    fn step_label(&self) -> &str { "Formatting cells…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_format` — Format a range of cells. params: `{ sheet_id?, sheet?, range: \"A1:C1\" (or `ranges: [...]`), bold?, italic?, underline?, strike?, color?: \"#rrggbb\", fill?: \"#rrggbb\", align?: \"left\"|\"center\"|\"right\", valign?: \"top\"|\"middle\"|\"bottom\", wrap?: bool, border?: \"all\"|\"outer\"|\"inner\"|\"top\"|\"bottom\"|\"left\"|\"right\"|\"none\", border_style?: \"thin\"|\"medium\"|\"thick\"|\"dashed\", number_format?: \"number\"|\"percent\"|\"currency\"|\"date\"|\"time\"|\"datetime\"|\"text\"|\"general\" (or a code like \"0.00%\"), decimals?, thousands?: bool, currency_symbol?: \"€\", clear?: true, col_width?: px, row_height?: px }` — only the given properties change; `\"none\"` clears a colour; `clear` resets the range's formats first.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Formatted {n} cells")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        const A: &str = "calc_format";
        let patch = match format_patch(req.params) {
            Ok(p) => p,
            Err(e) => return bad(A, e),
        };
        let col_width = req.params.param_u32("col_width").or_else(|| req.params.param_u32("column_width"));
        let row_height = req.params.param_u32("row_height");
        if patch.is_empty() && col_width.is_none() && row_height.is_none() {
            return bad(A, "Nothing to change: pass bold, italic, color, fill, align, border, number_format, … or clear:true");
        }
        let mut ranges: Vec<String> = req.params.get("ranges").and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
        if let Some(r) = req.params.param_str("range").or_else(|| req.params.param_str("cells")).or_else(|| req.params.param_str("ref")) {
            ranges.push(r);
        }
        if ranges.is_empty() {
            return bad(A, "range required, like \"A1:C1\"");
        }
        let s = target(ctx, &req).await?;
        let mut wb = s.workbook.clone();
        let mut si = match tab_index(&wb, req.params) {
            Ok(i) => i,
            Err(e) => return bad(A, e),
        };
        let mut count = 0;
        for r in &ranges {
            let (tab, plain) = split_sheet_key(r);
            if let Some(t) = tab {
                si = match wb.find_sheet(Some(&t)) {
                    Some(i) => i,
                    None => return bad(A, format!("No sheet called \"{t}\"")),
                };
            }
            let sheet = &mut wb.sheets[si];
            let Some((a, b)) = parse_range(&plain, sheet.rows) else { return bad(A, format!("Bad range \"{r}\"")) };
            if (b.row - a.row + 1) as u64 * (b.col - a.col + 1) as u64 > 200_000 {
                return bad(A, "That range is too large to format cell by cell (max 200,000 cells)");
            }
            if !patch.is_empty() {
                count += workbook::format_range(sheet, a, b, &patch);
            }
            if let Some(w) = col_width {
                for c in a.col..=b.col {
                    sheet.col_widths.insert(c.to_string(), w.clamp(workbook::MIN_COL_WIDTH, workbook::MAX_COL_WIDTH));
                }
            }
            if let Some(h) = row_height {
                if b.row - a.row < 10_000 {
                    for r in a.row..=b.row {
                        sheet.row_heights.insert(r.to_string(), h.clamp(workbook::MIN_ROW_HEIGHT, workbook::MAX_ROW_HEIGHT));
                    }
                }
            }
            sheet.fit();
        }
        save(ctx, &req, &s, &s.title, &mut wb).await?;
        Ok(ActionOutcome::ok(A, json!({ "sheet_id": s.id, "title": s.title, "sheet": wb.sheets[si].name, "count": count })))
    }
}

/* ── calc_sort ──────────────────────────────────────────────── */

pub struct CalcSort;

#[async_trait]
impl Tool for CalcSort {
    fn name(&self) -> &str { "calc_sort" }
    fn aliases(&self) -> &[&str] { &["sort_range", "sort_sheet", "spreadsheet_sort"] }
    fn step_label(&self) -> &str { "Sorting…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_sort` — Sort the rows of a range. params: `{ sheet_id?, sheet?, range: \"A1:D20\", by: \"C\" | [{ column: \"C\", desc: true }, { column: \"A\" }], desc?: bool, header?: bool }` — `header: true` keeps the first row (the titles) in place; rows move whole (values, formulas, formats); empty cells sort last.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("rows").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Sorted {n} rows")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        const A: &str = "calc_sort";
        let s = target(ctx, &req).await?;
        let mut wb = s.workbook.clone();
        let si = match tab_index(&wb, req.params) {
            Ok(i) => i,
            Err(e) => return bad(A, e),
        };
        let values = wb.evaluate().swap_remove(si);
        let sheet = &mut wb.sheets[si];
        let range = req.params.param_str("range").unwrap_or_else(|| {
            let (r, c) = sheet.used_extent();
            format!("A1:{}", engine::ref_name(Pos { row: r.max(1), col: c.max(1) - 1 }))
        });
        let Some((a, b)) = parse_range(&range, sheet.rows) else { return bad(A, format!("Bad range \"{range}\"")) };
        let default_desc = req.params.param_bool("desc").unwrap_or(false)
            || req.params.param_str("order").is_some_and(|o| o.to_lowercase().starts_with("desc"));
        let mut keys: Vec<(u32, bool)> = Vec::new();
        let by = req.params.get("by").or_else(|| req.params.get("keys")).or_else(|| req.params.get("column"));
        match by {
            Some(Value::String(c)) => {
                if let Some(ci) = workbook::col_index(c) { keys.push((ci, default_desc)) }
            }
            Some(Value::Array(list)) => {
                for k in list {
                    match k {
                        Value::String(c) => {
                            if let Some(ci) = workbook::col_index(c) { keys.push((ci, default_desc)) }
                        }
                        Value::Object(_) => {
                            let col = param_text(k, "column").or_else(|| param_text(k, "col"));
                            let desc = k.param_bool("desc").unwrap_or(false) || k.param_str("order").is_some_and(|o| o.to_lowercase().starts_with("desc"));
                            if let Some(ci) = col.as_deref().and_then(workbook::col_index) { keys.push((ci, desc)) }
                        }
                        _ => {}
                    }
                }
            }
            _ => keys.push((a.col, default_desc)),
        }
        if keys.is_empty() {
            return bad(A, "`by` must name a column, like \"C\"");
        }
        let header = req.params.param_bool("header").unwrap_or(false);
        let rows = match workbook::sort_range(sheet, &values, a, b, &keys, header) {
            Ok(n) => n,
            Err(e) => return bad(A, e),
        };
        save(ctx, &req, &s, &s.title, &mut wb).await?;
        Ok(ActionOutcome::ok(A, json!({ "sheet_id": s.id, "title": s.title, "sheet": wb.sheets[si].name, "range": range, "rows": rows })))
    }
}

/* ── calc_filter ────────────────────────────────────────────── */

pub struct CalcFilter;

#[async_trait]
impl Tool for CalcFilter {
    fn name(&self) -> &str { "calc_filter" }
    fn aliases(&self) -> &[&str] { &["filter_range", "autofilter", "spreadsheet_filter"] }
    fn step_label(&self) -> &str { "Filtering…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_filter` — Autofilter: show only matching rows of a table (the first row of `range` holds the filter buttons). params: `{ sheet_id?, sheet?, range?: \"A1:D50\", column?: \"B\", values?: [\"apple\",\"pear\"], condition?: \">100\", clear_column?: true, off?: true }` — sets the range (once), then filters `column` to rows whose shown value is one of `values` and/or matches `condition` (`>100`, `<>x`, `ap*`); `clear_column` drops that column's filter; `off` removes the filter. Hidden rows stay in the data.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("hidden").and_then(|v| v.as_u64()).unwrap_or(0);
        if data.get("filter").is_some_and(|f| f.is_null()) { "Removed the filter".into() } else { format!("Filtered ({n} rows hidden)") }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        const A: &str = "calc_filter";
        let s = target(ctx, &req).await?;
        let mut wb = s.workbook.clone();
        let si = match tab_index(&wb, req.params) {
            Ok(i) => i,
            Err(e) => return bad(A, e),
        };
        let sheet = &mut wb.sheets[si];
        if req.params.param_bool("off").unwrap_or(false) || req.params.param_bool("remove").unwrap_or(false) {
            sheet.filter = None;
        } else {
            let range = req.params.param_str("range").or_else(|| sheet.filter.as_ref().map(|f| f.range.clone())).unwrap_or_else(|| {
                let (r, c) = sheet.used_extent();
                format!("A1:{}", engine::ref_name(Pos { row: r.max(2), col: c.max(1) - 1 }))
            });
            let Some((a, b)) = parse_range(&range, sheet.rows) else { return bad(A, format!("Bad range \"{range}\"")) };
            let mut f = sheet.filter.clone().filter(|f| f.range.eq_ignore_ascii_case(&range)).unwrap_or(Filter { range: range.to_uppercase(), columns: BTreeMap::new() });
            if let Some(col) = param_text(req.params, "column").or_else(|| param_text(req.params, "col")) {
                let Some(ci) = workbook::col_index(&col) else { return bad(A, format!("Bad column \"{col}\"")) };
                if ci < a.col || ci > b.col {
                    return bad(A, format!("Column {} is outside the filter range {range}", engine::col_name(ci)));
                }
                let letter = engine::col_name(ci);
                if req.params.param_bool("clear_column").unwrap_or(false) {
                    f.columns.remove(&letter);
                } else {
                    let values = req.params.get("values").and_then(|v| v.as_array()).map(|a| a.iter().map(value_to_string).collect::<Vec<_>>());
                    let condition = req.params.param_str("condition").filter(|c| !c.trim().is_empty());
                    if values.is_none() && condition.is_none() {
                        return bad(A, "Pass `values` (the cell texts to show) and/or a `condition` like \">100\"");
                    }
                    f.columns.insert(letter, FilterCol { values, condition });
                }
            }
            sheet.filter = Some(f);
        }
        save(ctx, &req, &s, &s.title, &mut wb).await?;
        let sheet = &wb.sheets[si];
        let values = wb.evaluate().swap_remove(si);
        let hidden = workbook::hidden_rows(sheet, &values);
        Ok(ActionOutcome::ok(A, json!({
            "sheet_id": s.id, "title": s.title, "sheet": sheet.name, "filter": sheet.filter,
            "hidden": hidden.len(), "hidden_rows": hidden.iter().take(200).collect::<Vec<_>>(),
        })))
    }
}

/* ── calc_chart ─────────────────────────────────────────────── */

pub struct CalcChart;

#[async_trait]
impl Tool for CalcChart {
    fn name(&self) -> &str { "calc_chart" }
    fn aliases(&self) -> &[&str] { &["add_chart", "spreadsheet_chart", "calc_charts", "insert_chart"] }
    fn step_label(&self) -> &str { "Updating chart…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_chart` — Charts drawn from a range of a tab. params: `{ sheet_id?, sheet?, action?: \"add\"|\"update\"|\"delete\"|\"list\", chart_id?, type?: \"column\"|\"bar\"|\"line\"|\"area\"|\"pie\", range?: \"A1:C8\", title?, anchor?: \"F2\" (top-left cell), width?: px, height?: px, header?: bool (first row names the series, default true), labels?: bool (first column names the categories, default true) }` — `add` (default) needs `range`; `update`/`delete` need `chart_id` (from `list` or `calc_read`).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        data.get("done").and_then(|v| v.as_str()).unwrap_or("Listed the charts").to_string()
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        const A: &str = "calc_chart";
        let s = target(ctx, &req).await?;
        let mut wb = s.workbook.clone();
        let si = match tab_index(&wb, req.params) {
            Ok(i) => i,
            Err(e) => return bad(A, e),
        };
        let p = req.params;
        let action = p.param_str("action").unwrap_or_else(|| if p.get("chart_id").is_some() { "update".into() } else { "add".into() }).to_lowercase();
        let kind = p.param_str("type").or_else(|| p.param_str("kind")).map(|k| {
            let k = k.to_lowercase();
            match k.as_str() {
                "columns" | "vertical bar" | "histogram" => "column".to_string(),
                "horizontal bar" | "bars" => "bar".to_string(),
                "lines" => "line".to_string(),
                "donut" | "doughnut" | "torta" => "pie".to_string(),
                _ => k,
            }
        });
        if let Some(k) = &kind {
            if !workbook::CHART_KINDS.contains(&k.as_str()) {
                return bad(A, format!("type \"{k}\": use column, bar, line, area or pie"));
            }
        }
        let sheet = &mut wb.sheets[si];
        let apply = |c: &mut Chart| {
            if let Some(k) = &kind { c.kind = k.clone(); }
            if let Some(r) = p.param_str("range") { c.range = r; }
            if let Some(t) = p.param_str("title") { c.title = t; }
            if let Some(a) = p.param_str("anchor").or_else(|| p.param_str("position")) { c.anchor = a; }
            if let Some(w) = p.param_u32("width") { c.width = w; }
            if let Some(h) = p.param_u32("height") { c.height = h; }
            if let Some(h) = p.param_bool("header") { c.header = h; }
            if let Some(l) = p.param_bool("labels") { c.labels = l; }
            workbook::sanitize_chart(c);
        };
        let done = match action.as_str() {
            "list" => None,
            "add" | "create" | "insert" => {
                let Some(range) = p.param_str("range") else { return bad(A, "add needs `range`, like \"A1:C8\"") };
                if parse_range(&range, sheet.rows).is_none() {
                    return bad(A, format!("Bad range \"{range}\""));
                }
                if sheet.charts.len() >= workbook::MAX_CHARTS {
                    return bad(A, format!("A sheet holds at most {} charts", workbook::MAX_CHARTS));
                }
                let mut c = Chart { id: workbook::new_chart_id(), ..Default::default() };
                if p.param_str("anchor").is_none() {
                    // Right of the data, by default.
                    let (_, b) = parse_range(&range, sheet.rows).unwrap();
                    c.anchor = engine::ref_name(Pos { row: 2, col: b.col + 2 });
                }
                apply(&mut c);
                let id = c.id.clone();
                sheet.charts.push(c);
                Some((format!("Added a {} chart", kind.clone().unwrap_or_else(|| "column".into())), id))
            }
            "update" | "edit" | "move" => {
                let Some(id) = p.param_str("chart_id").or_else(|| p.param_str("id")) else { return bad(A, "update needs `chart_id`") };
                let Some(c) = sheet.charts.iter_mut().find(|c| c.id == id) else { return bad(A, format!("No chart {id} on this sheet")) };
                apply(c);
                Some(("Updated the chart".to_string(), id))
            }
            "delete" | "remove" => {
                let Some(id) = p.param_str("chart_id").or_else(|| p.param_str("id")) else { return bad(A, "delete needs `chart_id`") };
                let before = sheet.charts.len();
                sheet.charts.retain(|c| c.id != id);
                if sheet.charts.len() == before {
                    return bad(A, format!("No chart {id} on this sheet"));
                }
                Some(("Deleted the chart".to_string(), id))
            }
            other => return bad(A, format!("Unknown action \"{other}\": use add, update, delete or list")),
        };
        if done.is_some() {
            save(ctx, &req, &s, &s.title, &mut wb).await?;
        }
        let sheet = &wb.sheets[si];
        Ok(ActionOutcome::ok(A, json!({
            "sheet_id": s.id, "title": s.title, "sheet": sheet.name, "charts": sheet.charts,
            "chart_id": done.as_ref().map(|d| d.1.clone()), "done": done.map(|d| d.0),
        })))
    }
}

/* ── calc_freeze ────────────────────────────────────────────── */

pub struct CalcFreeze;

#[async_trait]
impl Tool for CalcFreeze {
    fn name(&self) -> &str { "calc_freeze" }
    fn aliases(&self) -> &[&str] { &["freeze_panes", "freeze_rows", "spreadsheet_freeze"] }
    fn step_label(&self) -> &str { "Freezing panes…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_freeze` — Keep the top rows and/or first columns in view while scrolling. params: `{ sheet_id?, sheet?, rows?: number, cols?: number }` — `rows: 1` freezes the header row, `cols: 1` the first column, 0 unfreezes.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let r = data.pointer("/freeze/rows").and_then(|v| v.as_u64()).unwrap_or(0);
        let c = data.pointer("/freeze/cols").and_then(|v| v.as_u64()).unwrap_or(0);
        if r == 0 && c == 0 { "Unfroze the panes".into() } else { format!("Froze {r} rows and {c} columns") }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        const A: &str = "calc_freeze";
        let s = target(ctx, &req).await?;
        let mut wb = s.workbook.clone();
        let si = match tab_index(&wb, req.params) {
            Ok(i) => i,
            Err(e) => return bad(A, e),
        };
        let sheet: &mut Sheet = &mut wb.sheets[si];
        if let Some(r) = req.params.param_u32("rows") {
            sheet.freeze.rows = r;
        }
        if let Some(c) = req.params.param_u32("cols").or_else(|| req.params.param_u32("columns")) {
            sheet.freeze.cols = c;
        }
        save(ctx, &req, &s, &s.title, &mut wb).await?;
        let sheet = &wb.sheets[si];
        Ok(ActionOutcome::ok(A, json!({ "sheet_id": s.id, "title": s.title, "sheet": sheet.name, "freeze": sheet.freeze })))
    }
}

/* ── calc_export / calc_import ──────────────────────────────── */

pub struct CalcExport;

#[async_trait]
impl Tool for CalcExport {
    fn name(&self) -> &str { "calc_export" }
    fn aliases(&self) -> &[&str] { &["export_spreadsheet", "save_spreadsheet_as", "calc_save_as"] }
    fn step_label(&self) -> &str { "Exporting spreadsheet…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_export` — Save a spreadsheet as a file in the user's Documents folder. params: `{ sheet_id?, format: \"xlsx\"|\"ods\" }` — every tab, with formulas, formats, frozen panes and filters (charts too in .xlsx).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let name = data.get("filename").and_then(|v| v.as_str()).unwrap_or("spreadsheet");
        format!("Exported \"{name}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let s = target(ctx, &req).await?;
        let format = req.params.param_str("format").unwrap_or_else(|| "xlsx".into()).to_lowercase();
        let ext = match format.trim_start_matches('.') {
            "xlsx" | "excel" | "xls" => "xlsx",
            "ods" | "opendocument" | "libreoffice" => "ods",
            other => return bad("calc_export", format!("Unknown format \"{other}\": use xlsx or ods")),
        };
        let filename = shiny_plugin_sdk::util::filename_for_title(&s.title, ext, "spreadsheet");
        // The window fetches the file from this route and saves it to Documents.
        Ok(ActionOutcome::ok(
            "calc_export",
            json!({
                "sheet_id": s.id,
                "title": s.title,
                "format": ext,
                "filename": filename,
                "url": format!("/api/spreadsheets/{}/export?format={ext}", s.id),
            }),
        ))
    }
}

/// Largest spreadsheet file read from the user's home.
const MAX_IMPORT: u64 = 64 * 1024 * 1024;

/// A home-relative (or absolute, inside the home) path, resolved and
/// confined to the user's files home.
fn home_file(user_id: &str, os_home: Option<&str>, raw: &str) -> Result<std::path::PathBuf, AppError> {
    let home = match os_home.map(str::trim).filter(|h| !h.is_empty()) {
        Some(h) => std::path::PathBuf::from(h),
        None => {
            let base = std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_else(|| ".".into());
            base.join(".shiny").join("home").join(shiny_plugin_sdk::util::sanitize_user(user_id))
        }
    };
    let raw = raw.trim().trim_start_matches("~/");
    let candidate = if std::path::Path::new(raw).is_absolute() { std::path::PathBuf::from(raw) } else { home.join(raw) };
    let real = candidate.canonicalize().map_err(|_| AppError::NotFound(format!("No file at {raw}")))?;
    let home_real = home.canonicalize().unwrap_or(home);
    if !real.starts_with(&home_real) || !real.is_file() {
        return Err(AppError::BadRequest("The file must be in the user's home".into()));
    }
    Ok(real)
}

pub struct CalcImport;

#[async_trait]
impl Tool for CalcImport {
    fn name(&self) -> &str { "calc_import" }
    fn aliases(&self) -> &[&str] { &["import_spreadsheet", "open_spreadsheet_file", "calc_open"] }
    fn step_label(&self) -> &str { "Importing spreadsheet…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calc_import` — Open a spreadsheet file from the user's files as a new spreadsheet. params: `{ path: string, title?: string }` — `.xlsx`, `.ods` or `.csv`; `path` is relative to the home (e.g. \"Documents/budget.xlsx\"). Returns the new `sheet_id`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("spreadsheet");
        format!("Imported \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        const A: &str = "calc_import";
        let Some(raw) = req.params.param_str("path").or_else(|| req.params.param_str("file")).filter(|s| !s.trim().is_empty()) else {
            return bad(A, "path required — the file's path in the user's files");
        };
        let file = match home_file(req.user_id, req.os_home, &raw) {
            Ok(f) => f,
            Err(e) => return bad(A, e.to_string()),
        };
        let meta = std::fs::metadata(&file).map_err(|e| AppError::Internal(format!("read error: {e}")))?;
        if meta.len() > MAX_IMPORT {
            return bad(A, "The file is too large (max 64 MB)");
        }
        let bytes = std::fs::read(&file).map_err(|e| AppError::Internal(format!("read error: {e}")))?;
        let stem = file.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "Imported spreadsheet".into());
        let csv = file.extension().is_some_and(|e| e.eq_ignore_ascii_case("csv"));
        let mut wb = if csv {
            store::import_csv(&String::from_utf8_lossy(&bytes), "Sheet1")
        } else {
            match store::import_bytes(&bytes) {
                Ok(wb) => wb,
                Err(e) => return bad(A, e.to_string()),
            }
        };
        if let Err(e) = wb.validate() {
            return bad(A, e);
        }
        let title: String = req.params.param_str("title").filter(|t| !t.trim().is_empty()).unwrap_or(stem).trim().chars().take(120).collect();
        let id = store::insert(ctx.pool().await, req.traveler_id, &title, &wb).await?;
        Ok(ActionOutcome::ok(A, json!({ "sheet_id": id, "title": title, "sheets": sheet_names(&wb), "count": wb.cell_count() })))
    }
}

#[cfg(test)]
mod table_tests {
    use super::{column_name, rows_to_cells};
    use crate::engine::Pos;
    use serde_json::json;

    #[test]
    fn a_table_of_rows_becomes_named_cells() {
        assert_eq!(column_name(0), "A");
        assert_eq!(column_name(25), "Z");
        assert_eq!(column_name(26), "AA");
        let rows = json!([["Item", "Cost"], ["Flights", 184], ["Total", "=SUM(B2:B2)"], ["", null]]);
        let cells = rows_to_cells(rows.as_array().unwrap(), Pos { row: 1, col: 0 });
        assert_eq!(cells["A1"], "Item");
        assert_eq!(cells["B2"], 184);
        assert_eq!(cells["B3"], "=SUM(B2:B2)");
        assert_eq!(cells.len(), 6);
        let moved = rows_to_cells(json!([["x"]]).as_array().unwrap(), Pos { row: 5, col: 2 });
        assert_eq!(moved["C5"], "x");
    }
}

#[cfg(test)]
mod cell_tests {
    use super::{apply_cells, format_patch, incoming_cells, initial_cells, resolve_sheet_id};
    use crate::workbook::{Sheet, Workbook};
    use serde_json::json;

    #[test]
    fn create_seed_cells_are_checked_like_write() {
        assert!(initial_cells(&json!({ "title": "Budget" })).unwrap().is_empty());
        let ok = initial_cells(&json!({ "title": "Budget", "cells": { "a1": 5 } })).unwrap();
        assert_eq!(ok["A1"], "5");
        let bad = json!({ "title": "Budget", "cells": { "Total": "5" } });
        let create_err = initial_cells(&bad).unwrap_err().to_string();
        let write_err = incoming_cells(&bad).unwrap_err().to_string();
        assert_eq!(create_err, write_err);
        assert!(create_err.contains("invalid cell ref"), "{create_err}");
    }

    #[test]
    fn keys_may_name_their_sheet() {
        let cells = incoming_cells(&json!({ "cells": { "Data!b2": 3, "'My tab'!A1": "x", "C3": true } })).unwrap();
        let mut wb = Workbook { sheets: vec![Sheet::named("Main"), Sheet::named("Data"), Sheet::named("My tab")], active: 0 };
        assert_eq!(apply_cells(&mut wb, 0, &cells).unwrap(), 3);
        assert_eq!(wb.sheets[1].cells["B2"], "3");
        assert_eq!(wb.sheets[2].cells["A1"], "x");
        assert_eq!(wb.sheets[0].cells["C3"], "TRUE");
        let missing = incoming_cells(&json!({ "cells": { "Nope!A1": 1 } })).unwrap();
        assert!(apply_cells(&mut wb, 0, &missing).is_err());
    }

    #[test]
    fn format_params_read_as_a_patch() {
        let p = format_patch(&json!({ "bold": true, "fill": "light yellow", "align": "centre", "border": "outer", "number_format": "percent", "decimals": 1 })).unwrap();
        assert_eq!(p.b, Some(true));
        assert_eq!(p.fill, Some(Some("#fff9c4".into())));
        assert_eq!(p.align, Some(Some("center".into())));
        assert_eq!(p.border, Some(("outer".into(), "thin".into())));
        let nf = p.num.unwrap().unwrap();
        assert_eq!((nf.kind.as_str(), nf.decimals), ("percent", Some(1)));
        assert!(format_patch(&json!({ "align": "diagonal" })).is_err());
        assert!(format_patch(&json!({ "color": "nope" })).is_err());
        assert_eq!(format_patch(&json!({ "color": "none" })).unwrap().color, Some(None));
    }

    #[tokio::test]
    async fn sheet_id_resolves_by_title_and_never_guesses_when_given() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query("CREATE TABLE spreadsheets (id TEXT, user_id TEXT, title TEXT, updated_at TEXT)")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO spreadsheets VALUES ('id-1','u','Budget','2026-01-01'), ('id-2','u','Other','2026-02-01')")
            .execute(&pool).await.unwrap();
        let r = |s: &str| resolve_sheet_id(&pool, "u", Some(s.to_string()));
        assert_eq!(r("budget").await.unwrap().as_deref(), Some("id-1"));
        assert_eq!(r("id-1").await.unwrap().as_deref(), Some("id-1"));
        // An unknown name is not found, not the latest sheet.
        assert_eq!(r("Missing").await.unwrap(), None);
    }

    #[tokio::test]
    async fn the_store_keeps_a_workbook_and_reads_old_rows() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        for sql in [include_str!("../../migrations/001_init.sql"), include_str!("../../migrations/002_col_widths.sql"), include_str!("../../migrations/003_workbook.sql")] {
            let sql = sql.replace("REFERENCES travelers(id)", "");
            for stmt in sql.split(';').filter(|s| !s.trim().is_empty() && !s.lines().all(|l| l.trim().is_empty() || l.trim().starts_with("--"))) {
                sqlx::query(stmt).execute(&pool).await.unwrap();
            }
        }
        sqlx::query("INSERT INTO spreadsheets (id, user_id, title, cells, rows, cols) VALUES ('old', 'u', 'Old', '{\"A1\":\"7\"}', 100, 26)")
            .execute(&pool).await.unwrap();
        let old = crate::store::load(&pool, "u", "old").await.unwrap().unwrap();
        assert_eq!(old.workbook.sheets[0].cells["A1"], "7");
        let mut wb = old.workbook.clone();
        wb.add_sheet(Some("Two"), None).unwrap();
        wb.sheets[1].cells.insert("B2".into(), "=Sheet1!A1*2".into());
        assert!(crate::store::save(&pool, "u", "old", "Old", &wb).await.unwrap());
        let back = crate::store::load(&pool, "u", "old").await.unwrap().unwrap();
        assert_eq!(back.workbook.sheets.len(), 2);
        assert_eq!(back.workbook.evaluate()[1]["B2"], crate::engine::Value::Number(14.0));
        let legacy: String = sqlx::query_scalar("SELECT cells FROM spreadsheets WHERE id = 'old'").fetch_one(&pool).await.unwrap();
        assert_eq!(legacy, "{\"A1\":\"7\"}");
    }
}
