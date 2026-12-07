//! What Studio offers to the desktop search (`shiny_plugin_sdk::search`): one
//! item per project (a saved arrangement), its title as the title, tempo,
//! length and track count as the subtitle, and its track names as the body.
//!
//! Saved patterns (`studio_tracks`) are not offered: they are clips of the
//! library that the window drops into the open project, not documents a
//! search result could open on their own.
//!
//! The store calls [`changed`] and [`gone`] after each arrangement write, so
//! the index follows routes and agent tools alike; [`all`] is the full list
//! for a rebuild.

use std::sync::Arc;

use serde_json::{json, Value};
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::AppError;

/// The newest projects worth listing; the window itself shows 100.
const LIMIT: i64 = 5000;

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn round2(x: f64) -> String {
    let r = (x * 100.0).round() / 100.0;
    if r.fract() == 0.0 {
        format!("{}", r as i64)
    } else {
        format!("{r}")
    }
}

/// The search item of one arrangement, from its stored fields.
pub fn item(
    id: &str,
    title: &str,
    bpm: f64,
    length_beats: f64,
    cfg_json: &str,
    updated: i64,
) -> SearchItem {
    let cfg: Value = serde_json::from_str(cfg_json).unwrap_or(Value::Null);
    let names: Vec<&str> = cfg
        .get("tracks")
        .and_then(Value::as_array)
        .map(|tracks| {
            tracks
                .iter()
                .filter_map(|t| t.get("name").and_then(Value::as_str))
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let tracks = cfg
        .get("tracks")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let bars = length_beats / 4.0;
    // Numbers and signs only: the server does not know the reader's language.
    let subtitle = format!("{} BPM · {} × 4/4 · ♪ {}", round2(bpm), round2(bars), tracks);
    SearchItem::new(id, "project", title)
        .subtitle(subtitle)
        .body(names.join("\n"))
        .open(json!({ "project": id }))
        .updated(updated)
}

/// An arrangement was saved (created or replaced).
pub fn changed(uid: &str, id: &str, title: &str, bpm: f64, length_beats: f64, cfg_json: &str) {
    put_soon(
        uid,
        vec![item(id, title, bpm, length_beats, cfg_json, now_secs())],
    );
}

/// An arrangement was deleted.
pub fn gone(uid: &str, id: &str) {
    remove_soon(uid, vec![id.to_string()]);
}

/// Every project of one user.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let rows: Vec<(String, String, f64, f64, String, i64)> = sqlx::query_as(
        "SELECT id, title, bpm, length_beats, config_json, \
         CAST(strftime('%s', updated_at) AS INTEGER) \
         FROM studio_arrangements WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT ?2",
    )
    .bind(&uid)
    .bind(LIMIT)
    .fetch_all(ctx.pool().await)
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?;
    Ok(rows
        .iter()
        .map(|(id, title, bpm, len, cfg, updated)| item(id, title, *bpm, *len, cfg, *updated))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_project_becomes_an_item_that_opens_it() {
        let cfg = json!({
            "tracks": [{ "id": "t0", "name": "Drums" }, { "id": "t1", "name": "Bass" }, { "id": "t2" }],
            "clips": [],
        })
        .to_string();
        let it = item("a1", "Night Drive", 122.5, 64.0, &cfg, 7);
        assert_eq!(it.key, "a1");
        assert_eq!(it.kind, "project");
        assert_eq!(it.title, "Night Drive");
        assert_eq!(it.subtitle, "122.5 BPM · 16 × 4/4 · ♪ 3");
        assert_eq!(it.body, "Drums\nBass");
        assert_eq!(it.open, json!({ "project": "a1" }));
        assert_eq!(it.updated, 7);

        let empty = item("a2", "Blank", 120.0, 32.0, "not json", 0);
        assert_eq!(empty.subtitle, "120 BPM · 8 × 4/4 · ♪ 0");
        assert!(empty.body.is_empty());
    }
}
