//! What Calc offers to the desktop search (`shiny_plugin_sdk::search`): one
//! item per spreadsheet, its title as the title, the sheet names as the
//! subtitle and the text of its cells (formulas left out) as the body. The
//! host keeps the body only when the user allows contents for Calc.
//!
//! The store calls [`changed`] and [`gone`] after each write, so the index
//! follows while the plugin runs; [`all`] is the full list for a rebuild.

use std::sync::Arc;

use serde_json::json;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem, BODY_LIMIT};
use shiny_plugin_sdk::services::PluginCtx;

use crate::workbook::Workbook;

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// The cells' text, sheet by sheet, stopping once the body is full.
fn body(wb: &Workbook) -> String {
    let mut out = String::new();
    'sheets: for sheet in &wb.sheets {
        for value in sheet.cells.values() {
            let value = value.trim();
            if value.is_empty() || value.starts_with('=') {
                continue;
            }
            if out.len() + value.len() + 1 > BODY_LIMIT {
                break 'sheets;
            }
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(value);
        }
        if !out.is_empty() {
            out.push('\n');
        }
    }
    out
}

fn subtitle(wb: &Workbook) -> String {
    wb.sheets
        .iter()
        .map(|s| s.name.as_str())
        .collect::<Vec<_>>()
        .join(", ")
}

pub fn item(id: &str, title: &str, wb: &Workbook, updated: i64) -> SearchItem {
    SearchItem::new(id, "spreadsheet", title)
        .subtitle(subtitle(wb))
        .body(body(wb))
        .open(json!({ "sheet_id": id }))
        .updated(updated)
}

/// A spreadsheet was created or saved.
pub fn changed(uid: &str, id: &str, title: &str, wb: &Workbook) {
    put_soon(uid, vec![item(id, title, wb, now_secs())]);
}

/// A spreadsheet was deleted.
pub fn gone(uid: &str, id: &str) {
    remove_soon(uid, vec![id.to_string()]);
}

/// Every spreadsheet of one user.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let pool = ctx.pool().await;
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT id, CAST(strftime('%s', updated_at) AS INTEGER) FROM spreadsheets \
         WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 20000",
    )
    .bind(&uid)
    .fetch_all(pool)
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for (id, updated) in rows {
        if let Some(s) = crate::store::load(pool, &uid, &id).await? {
            items.push(item(&s.id, &s.title, &s.workbook, updated));
        }
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_spreadsheet_becomes_an_item_that_opens_it() {
        let wb = crate::store::import_csv("Nome;Importo\nPane;2,50\n", "Spesa");
        let mut wb = wb;
        wb.sheets[0].cells.insert("C1".into(), "=SUM(B2:B3)".into());
        let it = item("s1", "Budget", &wb, 7);
        assert_eq!(it.title, "Budget");
        assert_eq!(it.kind, "spreadsheet");
        assert_eq!(it.subtitle, "Spesa");
        assert!(it.body.contains("Pane"));
        assert!(it.body.contains("Importo"));
        assert!(!it.body.contains("SUM"));
        assert_eq!(it.open, json!({ "sheet_id": "s1" }));
        assert_eq!(it.updated, 7);
    }

    #[test]
    fn a_huge_sheet_stops_at_the_body_limit() {
        let mut wb = Workbook::default();
        for i in 1..5000 {
            wb.sheets[0]
                .cells
                .insert(format!("A{i}"), "parola ".repeat(4));
        }
        assert!(body(&wb).len() <= BODY_LIMIT);
    }
}
