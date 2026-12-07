//! What Impress offers to the desktop search (`shiny_plugin_sdk::search`):
//! one item per presentation, its title as the title, the cover's subtitle
//! as the subtitle and the slides' text (titles, bullets, columns, body,
//! text boxes, table cells and speaker notes) as the body. The host keeps the
//! body only when the user allows contents for Impress.
//!
//! The store calls [`changed`] and [`gone`] after each write, so the index
//! follows while the plugin runs; [`all`] is the full list for a rebuild.

use std::sync::Arc;

use serde_json::json;
use shiny_plugin_sdk::db::Value;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem, BODY_LIMIT};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::{as_int, as_text};

use crate::model::{self, DeckSlide};

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Appends `text` on its own line unless the body is full. False once full.
fn push(out: &mut String, text: &str) -> bool {
    let text = text.trim();
    if text.is_empty() {
        return true;
    }
    if out.len() + text.len() + 1 > BODY_LIMIT {
        return false;
    }
    out.push_str(text);
    out.push('\n');
    true
}

/// The text of every slide, stopping once the body is full.
fn body(slides: &[DeckSlide]) -> String {
    let mut out = String::new();
    for slide in slides {
        let b = &slide.base;
        let mut texts: Vec<&str> = vec![&b.title, &b.subtitle];
        texts.extend(b.bullets.iter().map(String::as_str));
        texts.extend(b.columns.iter().flatten().map(String::as_str));
        texts.push(&b.body);
        texts.push(&b.attribution);
        for e in &slide.elements {
            texts.push(&e.text);
            texts.push(&e.alt);
            texts.extend(e.rows.iter().flatten().map(String::as_str));
        }
        texts.push(&b.notes);
        for text in texts {
            if !push(&mut out, text) {
                return out;
            }
        }
    }
    out
}

pub fn item(id: &str, title: &str, slides: &[DeckSlide], updated: i64) -> SearchItem {
    let subtitle = slides.first().map(|s| s.base.subtitle.trim()).unwrap_or("");
    SearchItem::new(id, "presentation", title)
        .subtitle(subtitle)
        .body(body(slides))
        .open(json!({ "deck_id": id }))
        .updated(updated)
}

/// A presentation was created or saved.
pub fn changed(uid: &str, id: &str, title: &str, slides: &[DeckSlide]) {
    put_soon(uid, vec![item(id, title, slides, now_secs())]);
}

/// A presentation was deleted.
pub fn gone(uid: &str, id: &str) {
    remove_soon(uid, vec![id.to_string()]);
}

/// Every presentation of one user.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let rows = ctx.db().query(
        "SELECT id, title, slides, CAST(strftime('%s', updated_at) AS INTEGER) FROM presentations \
         WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 20000",
        &[Value::text(&uid)],
    )?;
    Ok(rows
        .iter()
        .map(|row| {
            let slides = model::parse_slides(&as_text(&row[2]));
            item(
                &as_text(&row[0]),
                &as_text(&row[1]),
                &slides,
                as_int(&row[3]),
            )
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_presentation_becomes_an_item_that_opens_it() {
        let slides = model::parse_slides(
            r#"[{"layout":"title","title":"Piano 2027","subtitle":"Riunione di marzo","notes":"ricordare il budget"},
                {"layout":"bullets","title":"Obiettivi","bullets":["Crescere","Assumere"]}]"#,
        );
        assert_eq!(slides.len(), 2);
        let it = item("d1", "Piano", &slides, 9);
        assert_eq!(it.title, "Piano");
        assert_eq!(it.kind, "presentation");
        assert_eq!(it.subtitle, "Riunione di marzo");
        assert!(it.body.contains("Obiettivi"));
        assert!(it.body.contains("Assumere"));
        assert!(it.body.contains("budget"));
        assert_eq!(it.open, json!({ "deck_id": "d1" }));
        assert_eq!(it.updated, 9);
    }
}
