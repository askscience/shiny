//! What Traveler offers to the desktop search (`shiny_plugin_sdk::search`):
//! one item per trip (its name, its dates as the subtitle, its description as
//! the body) and one per diary entry (its title or date, the entry text as
//! the body). The host keeps bodies only when the user allows contents for
//! Traveler, so diary text stays out of the index unless they do.
//!
//! The write paths in the plugin (the trip tools and the diary generator)
//! call [`trip_changed`] and [`diary_changed`]; [`all`] is the full list for
//! a rebuild, which also catches rows written by core's own trip routes.

use std::sync::Arc;

use chrono::NaiveDateTime;
use serde_json::json;
use shiny_plugin_sdk::search::{put_soon, SearchItem};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::AppError;

use crate::models::{DiaryEntry, Trip};

/// Unix seconds of a stored `YYYY-MM-DD HH:MM:SS` (or RFC 3339) timestamp.
fn secs(ts: Option<&str>) -> Option<i64> {
    let ts = ts?.trim();
    NaiveDateTime::parse_from_str(ts, "%Y-%m-%d %H:%M:%S")
        .map(|d| d.and_utc().timestamp())
        .ok()
        .or_else(|| {
            chrono::DateTime::parse_from_rfc3339(ts)
                .ok()
                .map(|d| d.timestamp())
        })
}

/// The day part of a stored timestamp.
fn day(ts: &Option<String>) -> Option<&str> {
    ts.as_deref()
        .map(|s| s.get(..10).unwrap_or(s))
        .filter(|s| !s.is_empty())
}

fn trip_subtitle(trip: &Trip) -> String {
    match (day(&trip.start_time), day(&trip.end_time)) {
        (Some(a), Some(b)) if a == b => a.to_string(),
        (Some(a), Some(b)) => format!("{a} – {b}"),
        (Some(a), None) => format!("{a} –"),
        (None, _) => trip.status.clone(),
    }
}

pub fn trip_item(trip: &Trip) -> SearchItem {
    let updated = [&trip.end_time, &trip.start_time, &trip.created_at]
        .iter()
        .filter_map(|t| secs(t.as_deref()))
        .max()
        .unwrap_or(0);
    SearchItem::new(format!("trip:{}", trip.id), "trip", &trip.name)
        .subtitle(trip_subtitle(trip))
        .body(trip.description.as_deref().unwrap_or(""))
        .open(json!({ "trip": trip.id }))
        .updated(updated)
}

pub fn diary_item(entry: &DiaryEntry) -> SearchItem {
    let title = entry
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(String::from)
        .unwrap_or_else(|| entry.date.clone());
    SearchItem::new(format!("diary:{}", entry.id), "diary", title)
        .subtitle(&entry.date)
        .body(&entry.content_markdown)
        .open(json!({ "diary": entry.id, "date": entry.date }))
        .updated(secs(entry.created_at.as_deref()).unwrap_or(0))
}

/// A trip was created or changed.
pub fn trip_changed(uid: &str, trip: &Trip) {
    put_soon(uid, vec![trip_item(trip)]);
}

/// A diary entry was written.
pub fn diary_changed(uid: &str, entry: &DiaryEntry) {
    put_soon(uid, vec![diary_item(entry)]);
}

/// Every trip and diary entry of one user.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let pool = ctx.pool().await;
    let trips = sqlx::query_as::<_, Trip>(
        "SELECT * FROM trips WHERE traveler_id = ?1 ORDER BY created_at DESC LIMIT 20000",
    )
    .bind(&uid)
    .fetch_all(pool)
    .await?;
    let entries = sqlx::query_as::<_, DiaryEntry>(
        "SELECT * FROM diary_entries WHERE traveler_id = ?1 ORDER BY date DESC LIMIT 20000",
    )
    .bind(&uid)
    .fetch_all(pool)
    .await?;
    let mut items = Vec::with_capacity(trips.len() + entries.len());
    items.extend(trips.iter().map(trip_item));
    items.extend(entries.iter().map(diary_item));
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_trip_becomes_an_item_with_its_dates() {
        let mut trip = Trip::new(
            "u1".into(),
            "Dolomiti".into(),
            Some("Rifugi e laghi".into()),
        );
        trip.start_time = Some("2026-07-01 08:00:00".into());
        trip.end_time = Some("2026-07-05 18:30:00".into());
        trip.created_at = Some("2026-06-20 10:00:00".into());
        let it = trip_item(&trip);
        assert_eq!(it.key, format!("trip:{}", trip.id));
        assert_eq!(it.kind, "trip");
        assert_eq!(it.title, "Dolomiti");
        assert_eq!(it.subtitle, "2026-07-01 – 2026-07-05");
        assert_eq!(it.body, "Rifugi e laghi");
        assert_eq!(it.open, json!({ "trip": trip.id }));
        assert_eq!(it.updated, secs(Some("2026-07-05 18:30:00")).unwrap());

        let planned = Trip::new("u1".into(), "Later".into(), None);
        assert_eq!(trip_item(&planned).subtitle, "planned");
    }

    #[test]
    fn a_diary_entry_keeps_its_text_as_the_body() {
        let mut entry = DiaryEntry::new(
            "u1".into(),
            None,
            "2026-07-02".into(),
            "- **Lago di Braies**: giro del lago".into(),
            true,
        );
        assert_eq!(diary_item(&entry).title, "2026-07-02");
        entry.title = Some("Travel Diary - 2026-07-02".into());
        let it = diary_item(&entry);
        assert_eq!(it.key, format!("diary:{}", entry.id));
        assert_eq!(it.kind, "diary");
        assert_eq!(it.title, "Travel Diary - 2026-07-02");
        assert_eq!(it.subtitle, "2026-07-02");
        assert!(it.body.contains("Braies"));
        assert_eq!(it.open["diary"], json!(entry.id));
    }
}
