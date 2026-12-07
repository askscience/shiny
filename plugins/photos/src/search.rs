//! What Photos offers to the desktop search (`shiny_plugin_sdk::search`):
//! what only the library knows, not the photos themselves (their files are
//! already in the files index).
//!
//! - one item per album the user made (`album:<id>`): the name, the number
//!   of photos and videos in it;
//! - one item per named place of the user's photos (`place:<name>|<country>`,
//!   the groups of the Places view): the place name, its country and count,
//!   so "Lisbon" opens the photos taken there.
//!
//! The editor's documents are not offered: they are copies of pictures that
//! already have a file in the home.
//!
//! Albums and places are whole-library views, so a write does not send one
//! item: [`refresh`] lists the user's albums and places again and sends what
//! differs from what this process sent last (and removes what went away).
//! It runs after album edits, a scan, trash and restore, and after the place
//! names pass. [`all`] is the full list for a rebuild.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::json;
use shiny_plugin_sdk::db::Db;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::as_text;

/// The number of photos and videos: a number, no words (the server does not
/// know the reader's language).
fn count_label(n: i64) -> String {
    n.to_string()
}

/// One album (`store::albums` row) as an item.
pub fn album_item(a: &serde_json::Value) -> SearchItem {
    let id = a["id"].as_i64().unwrap_or(0);
    SearchItem::new(
        format!("album:{id}"),
        "album",
        a["name"].as_str().unwrap_or(""),
    )
    .subtitle(count_label(a["count"].as_i64().unwrap_or(0)))
    .body("")
    .open(json!({ "album": id }))
    .updated(a["updated_at"].as_i64().unwrap_or(0))
}

/// One named place group (`store::places` entry) as an item; `None` for a
/// location that has no name yet.
pub fn place_item(p: &serde_json::Value) -> Option<SearchItem> {
    let name = p["name"].as_str().unwrap_or("").trim();
    if name.is_empty() {
        return None;
    }
    let country = p["country"].as_str().unwrap_or("").trim();
    let count = count_label(p["count"].as_i64().unwrap_or(0));
    let subtitle = if country.is_empty() {
        count
    } else {
        format!("{country} · {count}")
    };
    Some(
        SearchItem::new(format!("place:{name}|{country}"), "place", name)
            .subtitle(subtitle)
            .body("")
            .open(json!({ "place": name, "country": country }))
            .updated(p["latest"].as_i64().unwrap_or(0)),
    )
}

fn albums(db: &Db, uid: &str) -> Result<Vec<SearchItem>, AppError> {
    Ok(crate::store::albums(db, uid)?
        .iter()
        .map(album_item)
        .collect())
}

fn places(db: &Db, uid: &str) -> Result<Vec<SearchItem>, AppError> {
    let data = crate::store::places(db, uid)?;
    Ok(data["places"]
        .as_array()
        .map(|a| a.iter().filter_map(place_item).collect())
        .unwrap_or_default())
}

/* ── Sending what changed ────────────────────────────────────── */

/// Per user: what this process last sent, by key.
static SENT: Mutex<Option<HashMap<String, HashMap<String, SearchItem>>>> = Mutex::new(None);

/// Remember `items` as the user's whole set for the key prefixes in
/// `prefixes`; returns what to put and what to remove.
fn diff(uid: &str, prefixes: &[&str], items: Vec<SearchItem>) -> (Vec<SearchItem>, Vec<String>) {
    let mut guard = SENT.lock().unwrap_or_else(|e| e.into_inner());
    let sent = guard
        .get_or_insert_with(HashMap::new)
        .entry(uid.to_string())
        .or_default();
    let fresh: HashMap<String, SearchItem> =
        items.into_iter().map(|i| (i.key.clone(), i)).collect();
    let mine = |k: &str| prefixes.iter().any(|p| k.starts_with(p));
    let remove: Vec<String> = sent
        .keys()
        .filter(|k| mine(k) && !fresh.contains_key(*k))
        .cloned()
        .collect();
    let put: Vec<SearchItem> = fresh
        .values()
        .filter(|i| sent.get(&i.key) != Some(*i))
        .cloned()
        .collect();
    sent.retain(|k, _| !mine(k));
    sent.extend(fresh);
    (put, remove)
}

fn send(uid: &str, prefixes: &[&str], items: Vec<SearchItem>) {
    let (put, remove) = diff(uid, prefixes, items);
    put_soon(uid, put);
    remove_soon(uid, remove);
}

/// The user's albums changed (made, renamed, deleted, filled or emptied).
pub fn albums_changed(db: &Db, uid: &str) {
    if !shiny_plugin_sdk::host::available() {
        return;
    }
    if let Ok(items) = albums(db, uid) {
        send(uid, &["album:"], items);
    }
}

/// Albums and places may both have changed (a scan, trash, restore).
pub fn refresh(db: &Db, uid: &str) {
    if !shiny_plugin_sdk::host::available() {
        return;
    }
    albums_changed(db, uid);
    if let Ok(items) = places(db, uid) {
        send(uid, &["place:"], items);
    }
}

/// Place names were looked up: refresh every user with geotagged photos.
pub fn places_named(db: &Db) {
    if !shiny_plugin_sdk::host::available() {
        return;
    }
    let Ok(rows) = db.query(
        "SELECT DISTINCT user_id FROM photos_items WHERE lat IS NOT NULL",
        &[],
    ) else {
        return;
    };
    for r in &rows {
        let uid = as_text(&r[0]);
        if let Ok(items) = places(db, &uid) {
            send(&uid, &["place:"], items);
        }
    }
}

/// Every album and named place of one user.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let db = ctx.db();
    let mut items = albums(db, &uid)?;
    items.extend(places(db, &uid)?);
    // A rebuild replaces the plugin's part: this is now what the host has.
    let _ = diff(&uid, &["album:", "place:"], items.clone());
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::{self, fixtures, test_db};
    use shiny_plugin_sdk::db::Value;

    #[test]
    fn albums_and_named_places_become_items() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let db = test_db::open(dir.path());
        let uid = "u-search";
        fixtures::jpeg(
            &home.join("Pictures/lisbon.jpg"),
            20,
            20,
            Some(("2025:07:15 10:00:00", 38.72, -9.14)),
        );
        fixtures::jpeg(&home.join("Pictures/beach.jpg"), 20, 20, None);
        assert!(library::begin_scan(uid));
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(library::scan(&db, uid, &home, false))
            .unwrap();
        let cell = library::place_key(38.72, -9.14);
        db.execute(
            "INSERT INTO photos_places (cell, lat, lon, name, region, country) VALUES (?1, 38.72, -9.14, 'Lisboa', 'Lisboa', 'Portugal')",
            &[Value::text(&cell)],
        )
        .unwrap();
        let ids: Vec<i64> = db
            .query(
                "SELECT id FROM photos_items WHERE user_id = ?1",
                &[Value::text(uid)],
            )
            .unwrap()
            .iter()
            .map(|r| shiny_plugin_sdk::util::as_int(&r[0]))
            .collect();
        let album = crate::store::create_album(&db, uid, "Summer").unwrap();
        crate::store::album_add(&db, uid, album, &ids).unwrap();

        let a = albums(&db, uid).unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].key, format!("album:{album}"));
        assert_eq!(a[0].kind, "album");
        assert_eq!(a[0].title, "Summer");
        assert_eq!(a[0].subtitle, "2");
        assert_eq!(a[0].open, json!({ "album": album }));

        let p = places(&db, uid).unwrap();
        assert_eq!(p.len(), 1, "the beach photo has no place");
        assert_eq!(p[0].key, "place:Lisboa|Portugal");
        assert_eq!(p[0].kind, "place");
        assert_eq!(p[0].title, "Lisboa");
        assert_eq!(p[0].subtitle, "Portugal · 1");
        assert_eq!(
            p[0].open,
            json!({ "place": "Lisboa", "country": "Portugal" })
        );
    }

    #[test]
    fn only_what_changed_is_sent_again() {
        let one = SearchItem::new("album:1", "album", "A");
        let two = SearchItem::new("album:2", "album", "B");
        let (put, remove) = diff("u-diff", &["album:"], vec![one.clone(), two.clone()]);
        assert_eq!((put.len(), remove.len()), (2, 0));
        let renamed = SearchItem::new("album:2", "album", "C");
        let (put, remove) = diff("u-diff", &["album:"], vec![one.clone(), renamed]);
        assert_eq!(put.len(), 1);
        assert_eq!(put[0].title, "C");
        assert!(remove.is_empty());
        let (put, remove) = diff("u-diff", &["album:"], vec![one]);
        assert!(put.is_empty());
        assert_eq!(remove, vec!["album:2".to_string()]);
        // Another prefix leaves the albums alone.
        let (_, remove) = diff("u-diff", &["place:"], vec![]);
        assert!(remove.is_empty());
    }
}
