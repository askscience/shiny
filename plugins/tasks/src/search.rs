//! What Tasks offers to the desktop search (`shiny_plugin_sdk::search`): one
//! item per task (open or done), its title as the title, the list name and
//! the due date as the subtitle, and the notes plus the subtask titles as
//! the body. The host keeps the body only when the user allows contents for
//! Tasks.
//!
//! The store calls [`changed`], [`refresh`] and [`gone`] after each write,
//! so the index follows while the plugin runs; [`all`] is the full list for
//! a rebuild.

use std::sync::Arc;

use serde_json::json;
use shiny_plugin_sdk::db::{Db, Value};
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::as_text;
use shiny_plugin_sdk::AppError;

use crate::store::{self, Task};

/// The most tasks one rebuild sends.
const MAX_ITEMS: i64 = 20000;

/// `updated_at` (SQLite `datetime('now')`, UTC) as Unix seconds.
fn updated_secs(task: &Task) -> i64 {
    chrono::NaiveDateTime::parse_from_str(&task.updated_at, "%Y-%m-%d %H:%M:%S")
        .map(|d| d.and_utc().timestamp())
        .unwrap_or(0)
}

fn subtitle(task: &Task) -> String {
    let mut parts = vec![task.list_name.clone()];
    let due = format!("{} {}", task.due_date, task.due_time);
    if !due.trim().is_empty() {
        parts.push(due.trim().to_string());
    }
    parts.retain(|p| !p.is_empty());
    parts.join(" · ")
}

fn body(task: &Task) -> String {
    let mut out = task.notes.trim().to_string();
    for s in &task.subtasks {
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&s.title);
    }
    out
}

pub fn item(task: &Task) -> SearchItem {
    SearchItem::new(&task.id, "task", &task.title)
        .subtitle(subtitle(task))
        .body(body(task))
        .open(json!({ "task_id": task.id }))
        .updated(updated_secs(task))
}

/// Tasks created or edited.
pub fn changed(uid: &str, tasks: &[&Task]) {
    if !tasks.is_empty() {
        put_soon(uid, tasks.iter().map(|t| item(t)).collect());
    }
}

/// Tasks whose list changed under them (renamed, moved, deleted list):
/// read them again and send them in one batch.
pub fn refresh(db: &Db, uid: &str, ids: &[String]) {
    let tasks: Vec<Task> = ids
        .iter()
        .filter_map(|id| store::get_task(db, uid, id).ok().flatten())
        .collect();
    changed(uid, &tasks.iter().collect::<Vec<_>>());
}

/// Tasks deleted for good.
pub fn gone(uid: &str, ids: Vec<String>) {
    if !ids.is_empty() {
        remove_soon(uid, ids);
    }
}

/// Every task of one user, the most recently changed first.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let db = ctx.db();
    let rows = db.query(
        "SELECT id FROM tasks_items WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT ?2",
        &[Value::text(&uid), Value::Int(MAX_ITEMS)],
    )?;
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        if let Some(task) = store::get_task(db, &uid, &as_text(&row[0]))? {
            items.push(item(&task));
        }
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::TaskInput;

    #[test]
    fn a_task_becomes_an_item_that_opens_it() {
        let db = store::tests::db();
        let now = store::tests::now();
        let v = json!({
            "quick": "buy milk tomorrow 9am #shopping",
            "notes": "the organic one",
            "subtasks": [{ "title": "check the fridge" }],
        });
        let input = TaskInput::from_json(&v, &db, "u1", now).unwrap();
        let task = store::create_task(&db, "u1", &input, now).unwrap();
        let it = item(&task);
        assert_eq!(it.kind, "task");
        assert_eq!(it.title, "buy milk");
        assert_eq!(it.subtitle, "shopping · 2026-12-06 09:00");
        assert!(it.body.contains("organic"));
        assert!(it.body.contains("check the fridge"));
        assert_eq!(it.open, json!({ "task_id": task.id }));
        assert!(it.updated > 0);
    }
}
