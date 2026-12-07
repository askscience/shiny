//! What Calendar offers to the desktop search (`shiny_plugin_sdk::search`):
//! one item per event, keyed by the event id. A recurring series is one item
//! (its master row); an occurrence edited on its own (an override) belongs to
//! its series and is not an item of its own, unless its series is gone. The
//! title is the event's title, the subtitle its date, time and calendar, the
//! body its location and description (kept only when the user allows
//! contents for Calendar).
//!
//! The store calls [`refresh`] with the ids each write touched (create,
//! edit, delete, ICS import, CalDAV pull) and [`gone`] for rows removed in
//! bulk (a calendar or an account removed, resources the server dropped);
//! [`all`] is the full list for a rebuild.

use std::collections::BTreeSet;
use std::sync::Arc;

use serde_json::json;
use shiny_plugin_sdk::db::{Db, Value};
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::{as_int, as_text};
use shiny_plugin_sdk::AppError;

use crate::store::{event_from_row, Event, EVENT_COLS};

/// The most events one rebuild sends (the most recently changed first).
const MAX_ITEMS: i64 = 20000;

fn calendar_name(db: &Db, calendar_id: &str) -> String {
    db.query(
        "SELECT name FROM calendar_calendars WHERE id = ?1",
        &[Value::text(calendar_id)],
    )
    .ok()
    .and_then(|rows| rows.first().map(|r| as_text(&r[0])))
    .unwrap_or_default()
}

/// "2026-12-05 09:00-10:00 · Work", "2026-12-05 → 2026-12-07", "↻" for a
/// series. Built on the server, which does not know the reader's language:
/// dates, times and signs only, no words.
fn subtitle(ev: &Event, calendar: &str) -> String {
    let timed = !ev.all_day && !ev.start_time.is_empty();
    let when = if ev.end_date != ev.date {
        if timed && !ev.end_time.is_empty() {
            format!("{} {} → {} {}", ev.date, ev.start_time, ev.end_date, ev.end_time)
        } else {
            format!("{} → {}", ev.date, ev.end_date)
        }
    } else if timed && !ev.end_time.is_empty() {
        format!("{} {}-{}", ev.date, ev.start_time, ev.end_time)
    } else if timed {
        format!("{} {}", ev.date, ev.start_time)
    } else {
        ev.date.clone()
    };
    let mut parts = vec![when];
    if ev.is_master() {
        parts.push("↻".into());
    }
    if !calendar.is_empty() {
        parts.push(calendar.to_string());
    }
    parts.join(" · ")
}

fn body(ev: &Event) -> String {
    [ev.location.trim(), ev.description.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn item(ev: &Event, calendar: &str, updated: i64) -> SearchItem {
    let title = if ev.title.trim().is_empty() {
        "(…)"
    } else {
        ev.title.trim()
    };
    SearchItem::new(&ev.id, "event", title)
        .subtitle(subtitle(ev, calendar))
        .body(body(ev))
        .open(json!({ "event_id": ev.id, "date": ev.date }))
        .updated(updated)
}

/// One row with its last change (Unix seconds).
fn load(db: &Db, uid: &str, id: &str) -> Result<Option<(Event, i64)>, AppError> {
    let rows = db.query(
        &format!(
            "SELECT {EVENT_COLS}, CAST(strftime('%s', updated_at) AS INTEGER) FROM calendar_events \
             WHERE id = ?1 AND user_id = ?2"
        ),
        &[Value::text(id), Value::text(uid)],
    )?;
    Ok(rows.first().map(|r| (event_from_row(r), as_int(&r[21]))))
}

/// The item for `id`, following an override to its series: `Ok(None)` when
/// nothing of it is left to index.
fn resolve(db: &Db, uid: &str, id: &str) -> Result<Option<(Event, i64)>, AppError> {
    match load(db, uid, id)? {
        Some((ev, _)) if ev.is_override() => match load(db, uid, &ev.parent_id)? {
            Some(master) => Ok(Some(master)),
            // An orphan override stands for itself.
            None => load(db, uid, id),
        },
        other => Ok(other),
    }
}

/// Events written or deleted: put what still exists, remove what does not.
/// Errors only skip the update (the next rebuild catches up).
pub fn refresh<I, S>(db: &Db, uid: &str, ids: I)
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let ids: BTreeSet<String> = ids
        .into_iter()
        .map(|s| s.as_ref().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let mut put = Vec::new();
    let mut put_keys = BTreeSet::new();
    let mut removed = Vec::new();
    for id in &ids {
        match resolve(db, uid, id) {
            Ok(Some((ev, updated))) => {
                if put_keys.insert(ev.id.clone()) {
                    let cal = calendar_name(db, &ev.calendar_id);
                    put.push(item(&ev, &cal, updated));
                }
                if ev.id != *id {
                    // An override's key is never an item.
                    removed.push(id.clone());
                }
            }
            Ok(None) => removed.push(id.clone()),
            Err(e) => tracing::debug!("calendar search: {e}"),
        }
    }
    removed.retain(|k| !put_keys.contains(k));
    put_soon(uid, put);
    remove_soon(uid, removed);
}

/// Events deleted for good, in bulk.
pub fn gone(uid: &str, ids: Vec<String>) {
    remove_soon(uid, ids);
}

/// The ids of the events matching `cond` (an SQL condition on
/// `calendar_events` with its params), read before a bulk delete.
pub fn ids_where(db: &Db, cond: &str, params: &[Value]) -> Vec<String> {
    db.query(
        &format!("SELECT id FROM calendar_events WHERE {cond}"),
        params,
    )
    .map(|rows| rows.iter().map(|r| as_text(&r[0])).collect())
    .unwrap_or_default()
}

/// The events of one calendar, e.g. after it was renamed.
pub fn refresh_calendar(db: &Db, uid: &str, calendar_id: &str) {
    let ids = ids_where(
        db,
        "calendar_id = ?1 AND user_id = ?2 AND parent_id = ''",
        &[Value::text(calendar_id), Value::text(uid)],
    );
    refresh(db, uid, ids);
}

/// Every event of one user: series and single events, plus overrides whose
/// series is gone.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let db = ctx.db();
    let rows = db.query(
        &format!(
            "SELECT {EVENT_COLS}, CAST(strftime('%s', e.updated_at) AS INTEGER) FROM calendar_events e \
             WHERE e.user_id = ?1 AND (e.parent_id = '' OR NOT EXISTS \
             (SELECT 1 FROM calendar_events m WHERE m.id = e.parent_id)) \
             ORDER BY e.updated_at DESC LIMIT {MAX_ITEMS}"
        ),
        &[Value::text(&uid)],
    )?;
    let mut names = std::collections::HashMap::new();
    let mut items = Vec::with_capacity(rows.len());
    for r in &rows {
        let ev = event_from_row(r);
        let cal = names
            .entry(ev.calendar_id.clone())
            .or_insert_with(|| calendar_name(db, &ev.calendar_id))
            .clone();
        items.push(item(&ev, &cal, as_int(&r[21])));
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{create_event, update_event, Patch, Scope};

    fn patch(v: serde_json::Value) -> Patch {
        Patch::from_json(&v).unwrap()
    }

    #[test]
    fn an_event_becomes_an_item_that_opens_it() {
        let db = crate::store::tests::test_db();
        let ev = create_event(
            &db,
            "u1",
            &patch(json!({"title": "Dentist", "date": "2026-12-09", "start_time": "10:00", "end_time": "11:00",
                "location": "Via Roma 3", "description": "Bring the card"})),
        )
        .unwrap();
        let (stored, updated) = resolve(&db, "u1", &ev.id).unwrap().unwrap();
        let it = item(&stored, &calendar_name(&db, &stored.calendar_id), updated);
        assert_eq!(it.kind, "event");
        assert_eq!(it.title, "Dentist");
        assert_eq!(it.subtitle, "2026-12-09 10:00-11:00 · Personal");
        assert!(it.body.contains("Via Roma 3") && it.body.contains("Bring the card"));
        assert_eq!(it.open, json!({ "event_id": ev.id, "date": "2026-12-09" }));
        assert!(updated > 0);
    }

    #[test]
    fn an_override_resolves_to_its_series() {
        let db = crate::store::tests::test_db();
        let ev = create_event(
            &db,
            "u1",
            &patch(json!({"title": "Standup", "date": "2026-12-07", "start_time": "09:00", "rrule": "FREQ=DAILY"})),
        )
        .unwrap();
        let ov = update_event(
            &db,
            "u1",
            &ev.id,
            Some("2026-12-08"),
            Scope::This,
            &patch(json!({"title": "Late standup"})),
        )
        .unwrap();
        assert_ne!(ov.id, ev.id);
        let (master, _) = resolve(&db, "u1", &ov.id).unwrap().unwrap();
        assert_eq!(master.id, ev.id);
        assert!(subtitle(&master, "").contains('↻'));
    }
}
