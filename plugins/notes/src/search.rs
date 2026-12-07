//! What Notes offers to the desktop search (`shiny_plugin_sdk::search`): one
//! item per note that is not in the trash, the title (or its first line) as
//! the title, the tags as the subtitle and the markdown as the body. The host
//! keeps the body only when the user allows contents for Notes.
//!
//! The store calls [`changed`] and [`gone`] after each write, so the index
//! follows while the plugin runs; [`all`] is the full list for a rebuild.

use std::sync::Arc;

use serde_json::json;
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::{AppError, DbValue as Value};

use crate::store::Note;

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn subtitle(note: &Note) -> String {
    note.tags
        .iter()
        .map(|t| format!("#{t}"))
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn item(note: &Note, updated: i64) -> SearchItem {
    SearchItem::new(&note.id, "note", note.display_title())
        .subtitle(subtitle(note))
        .body(&note.body)
        .open(json!({ "note": note.id }))
        .updated(updated)
}

/// A note was written: in the index, or out of it when it went to the trash.
pub fn changed(uid: &str, note: &Note) {
    if note.trashed_at.is_some() {
        remove_soon(uid, vec![note.id.clone()]);
    } else {
        put_soon(uid, vec![item(note, now_secs())]);
    }
}

/// Notes deleted for good.
pub fn gone(uid: &str, ids: Vec<String>) {
    remove_soon(uid, ids);
}

/// Every note of one user outside the trash.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let db = ctx.db();
    let rows = db.query(
        "SELECT id, CAST(strftime('%s', updated_at) AS INTEGER) FROM notes \
         WHERE user_id = ?1 AND trashed_at IS NULL ORDER BY updated_at DESC LIMIT 20000",
        &[Value::text(&uid)],
    )?;
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        let (Value::Text(id), updated) = (&row[0], &row[1]) else {
            continue;
        };
        let updated = match updated {
            Value::Int(n) => *n,
            _ => 0,
        };
        if let Some(note) = crate::store::get(db, &uid, id)? {
            items.push(item(&note, updated));
        }
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_note_becomes_an_item_that_opens_it() {
        let (db, _path) = crate::store::tests::test_db(true);
        let note = crate::store::create(
            &db,
            "u1",
            crate::store::NewNote {
                title: "".into(),
                body: "Spesa\nlatte #casa".into(),
                ..Default::default()
            },
        )
        .unwrap();
        let it = item(&note, 5);
        assert_eq!(it.title, "Spesa");
        assert_eq!(it.subtitle, "#casa");
        assert!(it.body.contains("latte"));
        assert_eq!(it.open, json!({ "note": note.id }));
        assert_eq!(it.kind, "note");
    }
}
