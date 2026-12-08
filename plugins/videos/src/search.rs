//! What Videos offers to the desktop search (`shiny_plugin_sdk::search`):
//! what only the player knows, not the videos (their files are already in
//! the files index).
//!
//! - one item per list (`list:<id>`): the name, the number of videos, and
//!   their titles as the body;
//! - one item per show in the library (`show:<name>`): the name and the
//!   number of episodes.
//!
//! The store calls [`list_changed`] and [`list_gone`] after each write;
//! [`all`] is the full list for a rebuild (shows change with scans, which a
//! rebuild picks up). The host keeps the body only when the user allows
//! contents for Videos.

use std::sync::Arc;

use serde_json::json;
use shiny_plugin_sdk::db::{Db, Value};
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::{as_int, as_text};

/// The number of videos: a symbol and a number, no words (the server does
/// not know the reader's language).
fn count_label(n: i64) -> String {
    format!("▶ {n}")
}

pub fn list_item(id: &str, name: &str, videos: i64, titles: &str, updated: i64) -> SearchItem {
    SearchItem::new(format!("list:{id}"), "list", name)
        .subtitle(count_label(videos))
        .body(titles)
        .open(json!({ "list": id }))
        .updated(updated)
}

pub fn show_item(name: &str, episodes: i64) -> SearchItem {
    SearchItem::new(format!("show:{name}"), "show", name)
        .subtitle(count_label(episodes))
        .open(json!({ "show": name }))
}

fn int(v: &Value) -> i64 {
    match v {
        Value::Int(n) => *n,
        _ => 0,
    }
}

fn list_rows(db: &Db, uid: &str, id: Option<&str>) -> Result<Vec<(String, String, i64, i64)>, AppError> {
    let mut args = vec![Value::text(uid)];
    let one = if let Some(id) = id {
        args.push(Value::text(id));
        " AND l.id = ?2"
    } else {
        ""
    };
    let rows = db.query(
        &format!(
            "SELECT l.id, l.name, COUNT(i.video_id), CAST(strftime('%s', l.updated_at) AS INTEGER) \
             FROM videos_lists l LEFT JOIN videos_list_items i ON i.list_id = l.id \
             WHERE l.user_id = ?1{one} GROUP BY l.id"
        ),
        &args,
    )?;
    Ok(rows.iter().map(|r| (as_text(&r[0]), as_text(&r[1]), as_int(&r[2]), int(&r[3]))).collect())
}

fn titles(db: &Db, uid: &str, id: &str) -> String {
    crate::store::items(db, uid, id)
        .map(|items| items.iter().map(|v| v.title.clone()).collect::<Vec<_>>().join("\n"))
        .unwrap_or_default()
}

pub fn list_changed(db: &Db, uid: &str, id: &str) {
    if !shiny_plugin_sdk::host::available() {
        return;
    }
    let Ok(rows) = list_rows(db, uid, Some(id)) else { return };
    if let Some((id, name, n, updated)) = rows.first() {
        put_soon(uid, vec![list_item(id, name, *n, &titles(db, uid, id), *updated)]);
    }
}

pub fn list_gone(uid: &str, id: &str) {
    remove_soon(uid, vec![format!("list:{id}")]);
}

pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let db = ctx.db();
    let mut items = Vec::new();
    for (id, name, n, updated) in list_rows(db, &uid, None)? {
        let body = titles(db, &uid, &id);
        items.push(list_item(&id, &name, n, &body, updated));
    }
    let rows = db.query(
        "SELECT show, COUNT(*) FROM videos_items WHERE user_id = ?1 AND show <> '' AND external = 0 AND source = '' GROUP BY show",
        &[Value::text(&uid)],
    )?;
    for r in &rows {
        items.push(show_item(&as_text(&r[0]), as_int(&r[1])));
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn items_carry_what_the_window_opens() {
        let item = serde_json::to_value(list_item("L1", "Weekend", 3, "A\nB", 10)).unwrap();
        assert_eq!(item["key"], "list:L1");
        assert_eq!(item["open"]["list"], "L1");
        let show = serde_json::to_value(show_item("Dark", 26)).unwrap();
        assert_eq!(show["key"], "show:Dark");
        assert_eq!(show["open"]["show"], "Dark");
    }
}
