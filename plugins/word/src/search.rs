//! What Word offers to the desktop search (`shiny_plugin_sdk::search`): one
//! item per document, its title as the title, its first line as the
//! subtitle and the text of its paragraphs (tables included, note and comment
//! markers left out) as the body. The host keeps the body only when the user
//! allows contents for Word.
//!
//! Every write (routes and tools alike) calls [`refresh`] or [`gone`], so the
//! index follows while the plugin runs; [`all`] is the full list for a
//! rebuild. The `.odt` is read off the async threads.

use std::sync::Arc;

use serde_json::json;
use shiny_plugin_sdk::db::Value;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem, BODY_LIMIT};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::{as_int, as_text};
use wordcraft_doc::para::OBJ;
use wordcraft_doc::Document;

use crate::extras;

/// The paragraphs' text, one per line, stopping once the body is full.
fn paragraphs(doc: &Document) -> Vec<String> {
    let mut out = Vec::new();
    let mut size = 0;
    extras::each_para(&doc.body, &mut |p| {
        if size >= BODY_LIMIT {
            return;
        }
        let mut text = extras::strip(&p.text);
        text.retain(|c| c != OBJ);
        let text = text.trim();
        if !text.is_empty() {
            size += text.len() + 1;
            out.push(text.to_string());
        }
    });
    out
}

pub fn item_from_doc(id: &str, title: &str, doc: &Document, updated: i64) -> SearchItem {
    let lines = paragraphs(doc);
    let first = lines
        .first()
        .map(|l| l.chars().take(120).collect::<String>())
        .unwrap_or_default();
    SearchItem::new(id, "document", title)
        .subtitle(first)
        .body(lines.join("\n"))
        .open(json!({ "doc_id": id }))
        .updated(updated)
}

/// An item from the stored `.odt`; a file that does not read gives the title
/// alone.
pub fn item(id: &str, title: &str, odt: &[u8], updated: i64) -> SearchItem {
    match crate::engine::read(odt) {
        Ok((doc, _)) => item_from_doc(id, title, &doc, updated),
        Err(_) => SearchItem::new(id, "document", title)
            .open(json!({ "doc_id": id }))
            .updated(updated),
    }
}

const ROW: &str =
    "SELECT id, title, odt, CAST(strftime('%s', updated_at) AS INTEGER) FROM documents";

fn row_item(row: &[Value]) -> SearchItem {
    let odt: &[u8] = match &row[2] {
        Value::Blob(b) => b,
        _ => &[],
    };
    item(&as_text(&row[0]), &as_text(&row[1]), odt, as_int(&row[3]))
}

/// A document was created or written: send it again, read from the table.
/// Does nothing outside a runtime (tests) or when the row is gone.
pub fn refresh(ctx: &PluginCtx, uid: &str, id: &str) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let Ok(rows) = ctx.db().query(
        &format!("{ROW} WHERE id = ?1 AND user_id = ?2"),
        &[Value::text(id), Value::text(uid)],
    ) else {
        return;
    };
    let Some(row) = rows.into_iter().next() else {
        return;
    };
    let uid = uid.to_string();
    handle.spawn_blocking(move || put_soon(&uid, vec![row_item(&row)]));
}

/// A document was deleted.
pub fn gone(uid: &str, id: &str) {
    remove_soon(uid, vec![id.to_string()]);
}

/// Every document of one user.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let rows = ctx.db().query(
        &format!("{ROW} WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 20000"),
        &[Value::text(&uid)],
    )?;
    tokio::task::spawn_blocking(move || rows.iter().map(|r| row_item(r)).collect())
        .await
        .map_err(|e| AppError::Internal(format!("search list task failed: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_document_becomes_an_item_that_opens_it() {
        let odt =
            crate::engine::html_to_odt("<h1>Relazione</h1><p>Il bilancio di marzo è in pari.</p>")
                .unwrap();
        let it = item("w1", "Relazione trimestrale", &odt, 11);
        assert_eq!(it.title, "Relazione trimestrale");
        assert_eq!(it.kind, "document");
        assert_eq!(it.subtitle, "Relazione");
        assert!(it.body.contains("bilancio di marzo"));
        assert_eq!(it.open, json!({ "doc_id": "w1" }));
        assert_eq!(it.updated, 11);
    }

    #[test]
    fn an_unreadable_file_still_has_its_title() {
        let it = item("w2", "Rotto", b"not a zip", 1);
        assert_eq!(it.title, "Rotto");
        assert!(it.body.is_empty());
    }
}
