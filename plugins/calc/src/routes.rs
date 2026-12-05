//! Calc plugin REST routes — served through the plugin's `RouteSpec`s.
//! Rows are read and written through `store` (the same code the tools use).

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::http::header::{CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::response::Response;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Map, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_path, take_query, user_id, RouteHandler};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::{clean_title, filename_for_title};

use crate::engine::{self, parse_range};
use crate::store;
use crate::workbook::{self, CellFormat, Sheet, Workbook, MAX_CELLS, MAX_CELL_VALUE_LEN};

/// Largest imported spreadsheet accepted into memory.
const MAX_UPLOAD: usize = 64 * 1024 * 1024;
/// Largest JSON body (a whole workbook as the window holds it).
const MAX_JSON: usize = 48 * 1024 * 1024;

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "sheet_list" => sheet_list(ctx),
        "sheet_create" => sheet_create(ctx),
        "sheet_get" => sheet_get(ctx),
        "sheet_save" => sheet_save(ctx),
        "sheet_delete" => sheet_delete(ctx),
        "sheet_export" => sheet_export(ctx),
        "sheet_import" => sheet_import(ctx),
        "sheet_evaluate" => sheet_evaluate(),
        "sheet_sort" => sheet_sort(),
        _ => return None,
    })
}

/* ── helpers ────────────────────────────────────────────────── */

/// A JSON body, read with the plugin's own limit (a whole workbook can be
/// larger than axum's 2 MB default).
async fn read_json<T: DeserializeOwned>(req: axum::extract::Request) -> Result<T, AppError> {
    let bytes = axum::body::to_bytes(req.into_body(), MAX_JSON)
        .await
        .map_err(|_| AppError::BadRequest(format!("body too large (max {} MB)", MAX_JSON / 1024 / 1024)))?;
    serde_json::from_slice(&bytes).map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))
}

/// A cell valid in stored form (`A1` … `GR10000`).
pub(crate) fn is_valid_cell_ref(cell_ref: &str) -> bool {
    let bytes = cell_ref.as_bytes();
    let letters = bytes.iter().take_while(|b| b.is_ascii_uppercase()).count();
    if letters == 0 || letters > 2 || letters == bytes.len() {
        return false;
    }
    match engine::parse_ref(cell_ref) {
        Some(p) => p.row <= engine::MAX_ROWS && p.col < engine::MAX_COLS && cell_ref[letters..].chars().all(|c| c.is_ascii_digit()),
        None => false,
    }
}

fn json_to_text(v: Json) -> String {
    match v {
        Json::String(s) => s,
        Json::Number(n) => n.to_string(),
        Json::Bool(b) => if b { "TRUE".into() } else { "FALSE".into() },
        Json::Null => String::new(),
        other => other.to_string(),
    }
}

/// Every sheet's computed values, as the window reads them.
fn values_json(wb: &Workbook) -> Vec<Json> {
    wb.evaluate().iter().map(|v| Json::Object(engine::values_json(v))).collect()
}

fn not_found() -> AppError {
    AppError::NotFound("Spreadsheet not found".into())
}

/* ── handlers ───────────────────────────────────────────────── */

fn sheet_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let rows = store::list(ctx.pool().await, &uid, 200).await?;
            let sheets: Vec<Json> = rows
                .iter()
                .map(|r| json!({ "id": r.0, "title": r.1, "rows": r.2, "cols": r.3, "updated_at": r.4 }))
                .collect();
            Ok(ok(json!(sheets)))
        }
    })
}

fn sheet_create(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Create {
        title: Option<String>,
        rows: Option<i64>,
        cols: Option<i64>,
        workbook: Option<Workbook>,
    }

    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: Create = read_json(req).await?;
            let title = clean_title(body.title.as_deref().unwrap_or("Untitled"));
            let mut wb = match body.workbook {
                Some(wb) => wb,
                None => {
                    let sheet = Sheet {
                        rows: body.rows.unwrap_or(workbook::DEFAULT_ROWS as i64).clamp(1, engine::MAX_ROWS as i64) as u32,
                        cols: body.cols.unwrap_or(workbook::DEFAULT_COLS as i64).clamp(1, engine::MAX_COLS as i64) as u32,
                        ..Default::default()
                    };
                    Workbook { sheets: vec![sheet], active: 0 }
                }
            };
            wb.validate().map_err(AppError::BadRequest)?;
            let id = store::insert(ctx.pool().await, &uid, &title, &wb).await?;
            let values = values_json(&wb);
            Ok(ok(json!({ "id": id, "title": title, "workbook": wb, "values": values, "updated_at": "now" })))
        }
    })
}

fn sheet_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let s = store::load(ctx.pool().await, &uid, &id).await?.ok_or_else(not_found)?;
            let values = values_json(&s.workbook);
            let first = &s.workbook.sheets[0];
            Ok(ok(json!({
                "id": s.id, "title": s.title, "workbook": s.workbook, "values": values, "updated_at": s.updated_at,
                // The single-sheet shape older clients read.
                "rows": first.rows, "cols": first.cols, "cells": first.cells, "col_widths": first.col_widths,
            })))
        }
    })
}

fn sheet_save(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Save {
        title: Option<String>,
        /// The whole workbook, replacing the stored one.
        workbook: Option<Workbook>,
        /// Older clients: cells merged into the active sheet.
        cells: Option<Map<String, Json>>,
        col_widths: Option<Map<String, Json>>,
    }

    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let body: Save = read_json(req).await?;
            let pool = ctx.pool().await;
            let cur = store::load(pool, &uid, &id).await?.ok_or_else(not_found)?;
            let title = body.title.as_deref().map(clean_title).unwrap_or(cur.title);
            let mut wb = match body.workbook {
                Some(wb) => wb,
                None => {
                    let mut wb = cur.workbook;
                    let si = wb.find_sheet(None).unwrap_or(0);
                    let sheet = &mut wb.sheets[si];
                    for (k, v) in body.cells.unwrap_or_default() {
                        let key = k.trim().to_uppercase();
                        if !is_valid_cell_ref(&key) {
                            return Err(AppError::BadRequest(format!("Invalid cell reference \"{k}\": expected something like A1 or BC42")));
                        }
                        let text = json_to_text(v);
                        if text.chars().count() > MAX_CELL_VALUE_LEN {
                            return Err(AppError::BadRequest(format!("Value in {key} is too long (max {MAX_CELL_VALUE_LEN} chars)")));
                        }
                        if text.trim().is_empty() {
                            sheet.cells.remove(&key);
                        } else {
                            sheet.cells.insert(key, text);
                        }
                    }
                    if let Some(widths) = body.col_widths {
                        sheet.col_widths = widths
                            .into_iter()
                            .filter_map(|(k, v)| Some((k, v.as_f64()?.round() as u32)))
                            .collect();
                    }
                    wb
                }
            };
            wb.validate().map_err(AppError::BadRequest)?;
            if !store::save(pool, &uid, &id, &title, &wb).await? {
                return Err(not_found());
            }
            Ok(ok(json!({ "success": true, "title": title })))
        }
    })
}

fn sheet_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            if !store::delete(ctx.pool().await, &uid, &id).await? {
                return Err(not_found());
            }
            Ok(ok(json!({ "success": true })))
        }
    })
}

fn sheet_export(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ExportQuery {
        format: Option<String>,
    }

    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let (q, _req) = take_query::<ExportQuery>(req).await?;
            let s = store::load(ctx.pool().await, &uid, &id).await?.ok_or_else(not_found)?;
            let xlsx = q.format.as_deref().is_some_and(|f| f.eq_ignore_ascii_case("xlsx"));
            let (bytes, mime, ext) = if xlsx {
                (crate::xlsx::export(&s.workbook), crate::xlsx::MIME_XLSX, "xlsx")
            } else {
                (crate::ods_io::export(&s.workbook), crate::ods_io::MIME_ODS, "ods")
            };
            let bytes = bytes.map_err(|e| AppError::Internal(format!("Export failed: {e}")))?;
            let filename = filename_for_title(&s.title, ext, "spreadsheet");
            Response::builder()
                .header(CONTENT_TYPE, mime)
                .header(CONTENT_DISPOSITION, format!("attachment; filename=\"{}\"", filename.replace('"', "")))
                .body(axum::body::Body::from(bytes))
                .map_err(|e| AppError::Internal(format!("Export failed: {e}")))
        }
    })
}

/// Compute a workbook the window holds (saved or not), by the same engine
/// the AI tools and the exports use. Older clients send one sheet's `cells`.
fn sheet_evaluate() -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        workbook: Option<Workbook>,
        cells: Option<Map<String, Json>>,
    }

    bridged_route(move |req: axum::extract::Request| async move {
        let _uid = user_id(&req)?;
        let body: Body = read_json(req).await?;
        if let Some(wb) = body.workbook {
            if wb.cell_count() > MAX_CELLS {
                return Err(AppError::BadRequest(format!("Too many cells (max {MAX_CELLS})")));
            }
            return Ok(ok(json!({ "values": values_json(&wb) })));
        }
        let cells: BTreeMap<String, String> = body
            .cells
            .unwrap_or_default()
            .into_iter()
            .take(MAX_CELLS)
            .map(|(k, v)| (k.trim().to_uppercase(), json_to_text(v)))
            .filter(|(_, s)| s.chars().count() <= MAX_CELL_VALUE_LEN)
            .collect();
        Ok(ok(json!({ "values": engine::sheet_values_json(&cells) })))
    })
}

/// Sort a range of the workbook the window holds; answers the range's new
/// cells and formats (`""` / `null` where a cell is now empty), so the
/// window applies them as one step of undo.
fn sheet_sort() -> RouteHandler {
    #[derive(Deserialize)]
    struct Key {
        col: Json,
        #[serde(default)]
        desc: bool,
    }
    #[derive(Deserialize)]
    struct Body {
        workbook: Workbook,
        #[serde(default)]
        sheet: usize,
        range: String,
        keys: Vec<Key>,
        #[serde(default)]
        header: bool,
    }

    bridged_route(move |req: axum::extract::Request| async move {
        let _uid = user_id(&req)?;
        let mut body: Body = read_json(req).await?;
        if body.workbook.cell_count() > MAX_CELLS {
            return Err(AppError::BadRequest(format!("Too many cells (max {MAX_CELLS})")));
        }
        let si = body.sheet.min(body.workbook.sheets.len().saturating_sub(1));
        let values = body.workbook.evaluate().swap_remove(si);
        let sheet = body.workbook.sheets.get_mut(si).ok_or_else(|| AppError::BadRequest("no such sheet".into()))?;
        let (a, b) = parse_range(&body.range, sheet.rows).ok_or_else(|| AppError::BadRequest(format!("bad range \"{}\"", body.range)))?;
        let keys: Vec<(u32, bool)> = body
            .keys
            .iter()
            .filter_map(|k| {
                let c = match &k.col {
                    Json::Number(n) => n.as_u64().map(|n| n as u32),
                    Json::String(s) => workbook::col_index(s),
                    _ => None,
                }?;
                Some((c, k.desc))
            })
            .collect();
        workbook::sort_range(sheet, &values, a, b, &keys, body.header).map_err(AppError::BadRequest)?;
        let mut cells = Map::new();
        let mut formats = Map::new();
        for row in a.row..=b.row {
            for col in a.col..=b.col {
                let key = engine::ref_name(engine::Pos { row, col });
                cells.insert(key.clone(), json!(sheet.cells.get(&key).cloned().unwrap_or_default()));
                formats.insert(key.clone(), sheet.formats.get(&key).map(|f: &CellFormat| json!(f)).unwrap_or(Json::Null));
            }
        }
        Ok(ok(json!({ "cells": cells, "formats": formats })))
    })
}

fn sheet_import(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ImportQuery {
        name: Option<String>,
    }

    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, req) = take_query::<ImportQuery>(req).await?;
            let (data, original_name) = shiny_plugin_sdk::read_upload_file(req, MAX_UPLOAD).await?;
            let stem = original_name
                .as_deref()
                .map(|n| n.rsplit_once('.').map(|(s, _)| s).unwrap_or(n))
                .unwrap_or("Imported spreadsheet");
            let title = clean_title(q.name.as_deref().unwrap_or(stem));
            let csv = original_name.as_deref().is_some_and(|n| n.to_lowercase().ends_with(".csv"));
            let mut wb = if csv {
                let text = String::from_utf8_lossy(&data);
                store::import_csv(&text, "Sheet1")
            } else {
                store::import_bytes(&data)?
            };
            wb.validate().map_err(AppError::BadRequest)?;
            let id = store::insert(ctx.pool().await, &uid, &title, &wb).await?;
            Ok(ok(json!({ "id": id, "title": title, "sheets": wb.sheets.len() })))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::is_valid_cell_ref;

    #[test]
    fn cell_refs_reach_the_new_limits() {
        assert!(is_valid_cell_ref("A1"));
        assert!(is_valid_cell_ref("GR10000"));
        assert!(!is_valid_cell_ref("GS1"));
        assert!(!is_valid_cell_ref("A10001"));
        assert!(!is_valid_cell_ref("A0"));
        assert!(!is_valid_cell_ref("a1"));
        assert!(!is_valid_cell_ref("Total"));
    }
}
