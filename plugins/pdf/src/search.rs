//! What PDF offers to the desktop search (`shiny_plugin_sdk::search`): one
//! item per stored document, its title as the title, its first line as the
//! subtitle and its text as the body. The host keeps the body only when the
//! user allows contents for PDF.
//!
//! The text is the editor's HTML for documents written in the window (their
//! PDF may not be printed yet), else the text of the first pages of the PDF.
//!
//! Every write (store commits, undo / redo, routes and tools) calls
//! [`refresh`] or [`gone`], so the index follows while the plugin runs;
//! [`all`] is the full list for a rebuild. The PDF is read off the async
//! threads.

use std::sync::Arc;

use serde_json::json;
use shiny_plugin_sdk::db::Value;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem, BODY_LIMIT};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::{as_int, as_text};

/// Pages whose text is read for the body: enough to fill it in most files.
const TEXT_PAGES: usize = 12;

/// Tags that end a line of text.
const BLOCKS: &[&str] = &[
    "p",
    "div",
    "br",
    "li",
    "tr",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "blockquote",
];

/// The text of an HTML document: tags dropped, block ends as new lines and
/// the common entities decoded.
fn html_text(html: &str) -> String {
    let mut out = String::with_capacity(html.len().min(BODY_LIMIT * 2));
    let mut rest = html;
    while let Some(lt) = rest.find('<') {
        out.push_str(&rest[..lt]);
        let Some(gt) = rest[lt..].find('>') else {
            rest = "";
            break;
        };
        let inner = &rest[lt + 1..lt + gt];
        let closing = inner.starts_with('/');
        let tag = inner.trim_start_matches('/').to_ascii_lowercase();
        let name = tag
            .split(|c: char| c.is_whitespace() || c == '/')
            .next()
            .unwrap_or("");
        if BLOCKS.contains(&name) {
            out.push('\n');
        } else if !closing && matches!(name, "td" | "th") {
            out.push(' ');
        }
        rest = &rest[lt + gt + 1..];
        if out.len() > BODY_LIMIT * 2 {
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out.replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

/// The text of the first pages of a PDF; empty when it does not read.
fn pdf_text(bytes: &[u8], page_count: usize) -> String {
    let pages: Vec<usize> = (0..page_count.min(TEXT_PAGES)).collect();
    let mut out = String::new();
    for (_, text) in crate::craft::text(bytes, Some(&pages)).unwrap_or_default() {
        if out.len() >= BODY_LIMIT {
            break;
        }
        out.push_str(&text);
        out.push('\n');
    }
    out
}

/// Non-empty lines, joined, up to the body limit.
fn tidy(text: &str) -> Vec<&str> {
    let mut size = 0;
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .take_while(|l| {
            size += l.len() + 1;
            size <= BODY_LIMIT
        })
        .collect()
}

pub fn item_from_text(id: &str, title: &str, text: &str, updated: i64) -> SearchItem {
    let lines = tidy(text);
    let first: String = lines
        .first()
        .map(|l| l.chars().take(120).collect())
        .unwrap_or_default();
    SearchItem::new(id, "pdf", title)
        .subtitle(first)
        .body(lines.join("\n"))
        .open(json!({ "pdf_id": id }))
        .updated(updated)
}

const ROW: &str = "SELECT id, title, bytes, page_count, source, source_format, \
                   CAST(strftime('%s', updated_at) AS INTEGER) FROM pdf_documents";

fn row_item(row: &[Value]) -> SearchItem {
    let text = if as_text(&row[5]) == "html" {
        html_text(&as_text(&row[4]))
    } else {
        match &row[2] {
            Value::Blob(b) => pdf_text(b, as_int(&row[3]).max(0) as usize),
            _ => String::new(),
        }
    };
    item_from_text(&as_text(&row[0]), &as_text(&row[1]), &text, as_int(&row[6]))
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

/// Every document of one user. Rows are read in small batches so a library
/// of large PDFs is never held in memory at once.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let ids = ctx.db().query(
        "SELECT id FROM pdf_documents WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 20000",
        &[Value::text(&uid)],
    )?;
    let mut items = Vec::with_capacity(ids.len());
    for id in &ids {
        let rows = ctx.db().query(
            &format!("{ROW} WHERE id = ?1 AND user_id = ?2"),
            &[Value::text(as_text(&id[0])), Value::text(&uid)],
        )?;
        let Some(row) = rows.into_iter().next() else {
            continue;
        };
        let item = tokio::task::spawn_blocking(move || row_item(&row))
            .await
            .map_err(|e| AppError::Internal(format!("search list task failed: {e}")))?;
        items.push(item);
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pdf_becomes_an_item_that_opens_it() {
        let bytes =
            crate::ops::create("# Fattura\n\nImporto dovuto entro marzo.", "", "markdown").unwrap();
        let text = pdf_text(&bytes, crate::ops::page_count(&bytes).unwrap());
        let it = item_from_text("p1", "Fattura 12", &text, 3);
        assert_eq!(it.title, "Fattura 12");
        assert_eq!(it.kind, "pdf");
        assert!(it.body.contains("Importo"), "body: {}", it.body);
        assert_eq!(it.open, json!({ "pdf_id": "p1" }));
        assert_eq!(it.updated, 3);
    }

    #[test]
    fn editor_html_reads_as_text() {
        let text = html_text("<h1>Verbale</h1><p>Presenti: Anna &amp; Luca</p><table><tr><td>a</td><td>b</td></tr></table>");
        let it = item_from_text("p2", "Verbale", &text, 0);
        assert_eq!(it.subtitle, "Verbale");
        assert!(it.body.contains("Anna & Luca"));
        assert!(it.body.contains("a b"));
    }
}
