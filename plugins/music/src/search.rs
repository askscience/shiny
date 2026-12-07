//! What Music offers to the desktop search (`shiny_plugin_sdk::search`):
//! what only the player knows, not the tracks (their files are already in
//! the files index).
//!
//! - one item per playlist the user made (`playlist:<id>`): the name, the
//!   number of tracks, and its tracks ("artist - title" lines) as the body;
//! - one item per saved (favourite) radio station (`station:<uuid>`): the
//!   name, its country and genres.
//!
//! The store calls [`playlist_changed`], [`playlist_gone`] and
//! [`station_changed`] after each write (playlists made, edited, renamed,
//! deleted, compacted after a scan; stations saved, unsaved or renamed by a
//! play); [`all`] is the full list for a rebuild. The host keeps the body only
//! when the user allows contents for Music.

use std::sync::Arc;

use serde_json::json;
use shiny_plugin_sdk::db::{Db, Value};
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::{as_int, as_text};

/// A playlist as the search sees it.
pub struct PlaylistRow {
    pub id: String,
    pub name: String,
    pub tracks: i64,
    pub updated: i64,
}

/// A saved station as the search sees it.
pub struct StationRow {
    pub uuid: String,
    pub name: String,
    pub country: String,
    pub tags: String,
    pub updated: i64,
}

/// The number of tracks: a note and a number, no words (the server does not
/// know the reader's language).
fn track_label(n: i64) -> String {
    format!("♪ {n}")
}

/// One playlist as an item; `tracks` is its "artist - title" lines.
pub fn playlist_item(p: &PlaylistRow, tracks: &str) -> SearchItem {
    SearchItem::new(format!("playlist:{}", p.id), "playlist", &p.name)
        .subtitle(track_label(p.tracks))
        .body(tracks)
        .open(json!({ "playlist": p.id }))
        .updated(p.updated)
}

/// Radio Browser tags are a comma list ("jazz,smooth jazz,lounge").
fn genres(tags: &str) -> String {
    tags.split(',')
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .take(4)
        .collect::<Vec<_>>()
        .join(", ")
}

/// One saved station as an item.
pub fn station_item(s: &StationRow) -> SearchItem {
    let genres = genres(&s.tags);
    let subtitle = [s.country.trim(), genres.as_str()]
        .iter()
        .filter(|x| !x.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(" · ");
    SearchItem::new(format!("station:{}", s.uuid), "station", &s.name)
        .subtitle(subtitle)
        .body(s.tags.replace(',', ", "))
        .open(json!({ "station": s.uuid }))
        .updated(s.updated)
}

fn int(v: &Value) -> i64 {
    match v {
        Value::Int(n) => *n,
        _ => 0,
    }
}

fn playlist_rows(db: &Db, uid: &str, id: Option<&str>) -> Result<Vec<PlaylistRow>, AppError> {
    let mut args = vec![Value::text(uid)];
    let one = if let Some(id) = id {
        args.push(Value::text(id));
        " AND p.id = ?2"
    } else {
        ""
    };
    let rows = db.query(
        &format!(
            "SELECT p.id, p.name, CAST(strftime('%s', p.updated_at) AS INTEGER), COUNT(i.track_id) \
             FROM music_playlists p LEFT JOIN music_playlist_items i ON i.playlist_id = p.id \
             WHERE p.user_id = ?1{one} GROUP BY p.id"
        ),
        &args,
    )?;
    Ok(rows
        .iter()
        .map(|r| PlaylistRow {
            id: as_text(&r[0]),
            name: as_text(&r[1]),
            updated: int(&r[2]),
            tracks: as_int(&r[3]),
        })
        .collect())
}

fn tracks_text(db: &Db, uid: &str, id: &str) -> Result<String, AppError> {
    Ok(crate::store::playlist_tracks(db, uid, id)?
        .iter()
        .map(|t| {
            if t.artist.is_empty() {
                t.title.clone()
            } else {
                format!("{} - {}", t.artist, t.title)
            }
        })
        .collect::<Vec<_>>()
        .join("\n"))
}

fn station_rows(db: &Db, uid: &str, uuid: Option<&str>) -> Result<Vec<StationRow>, AppError> {
    let mut args = vec![Value::text(uid)];
    let one = if let Some(uuid) = uuid {
        args.push(Value::text(uuid));
        " AND stationuuid = ?2"
    } else {
        ""
    };
    let rows = db.query(
        &format!(
            "SELECT stationuuid, name, country, tags, CAST(strftime('%s', added_at) AS INTEGER) \
             FROM music_stations WHERE user_id = ?1 AND favorite = 1{one}"
        ),
        &args,
    )?;
    Ok(rows
        .iter()
        .map(|r| StationRow {
            uuid: as_text(&r[0]),
            name: as_text(&r[1]),
            country: as_text(&r[2]),
            tags: as_text(&r[3]),
            updated: int(&r[4]),
        })
        .collect())
}

/// A playlist was made or written (tracks, order, name).
pub fn playlist_changed(db: &Db, uid: &str, id: &str) {
    if !shiny_plugin_sdk::host::available() {
        return;
    }
    let Ok(rows) = playlist_rows(db, uid, Some(id)) else {
        return;
    };
    let Some(p) = rows.first() else { return };
    if let Ok(tracks) = tracks_text(db, uid, id) {
        put_soon(uid, vec![playlist_item(p, &tracks)]);
    }
}

/// A playlist was deleted.
pub fn playlist_gone(uid: &str, id: &str) {
    remove_soon(uid, vec![format!("playlist:{id}")]);
}

/// A station was saved or unsaved (`saved_changed`), or its details changed
/// when it was played: in the index while it is a favourite. A play of a
/// station that is not saved sends nothing.
pub fn station_changed(db: &Db, uid: &str, uuid: &str, saved_changed: bool) {
    if !shiny_plugin_sdk::host::available() {
        return;
    }
    match station_rows(db, uid, Some(uuid)) {
        Ok(rows) if !rows.is_empty() => put_soon(uid, rows.iter().map(station_item).collect()),
        Ok(_) if saved_changed => remove_soon(uid, vec![format!("station:{uuid}")]),
        _ => {}
    }
}

/// Every playlist and saved station of one user.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let db = ctx.db();
    let mut items = Vec::new();
    for p in playlist_rows(db, &uid, None)? {
        let tracks = tracks_text(db, &uid, &p.id)?;
        items.push(playlist_item(&p, &tracks));
    }
    items.extend(station_rows(db, &uid, None)?.iter().map(station_item));
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::test_db;
    use crate::store::{create_playlist, set_station_favorite, StationInfo};

    #[test]
    fn playlists_and_saved_stations_become_items() {
        let dir = tempfile::tempdir().unwrap();
        let db = test_db::open(dir.path());
        db.execute(
            "INSERT INTO music_tracks (id, user_id, path, folder, title, artist) VALUES ('a', 'u', '/m/a.mp3', '/m', 'So What', 'Miles Davis')",
            &[],
        )
        .unwrap();
        let pl = create_playlist(&db, "u", "Evening", &["a".to_string()]).unwrap();
        let rows = playlist_rows(&db, "u", Some(&pl)).unwrap();
        let it = playlist_item(&rows[0], &tracks_text(&db, "u", &pl).unwrap());
        assert_eq!(it.key, format!("playlist:{pl}"));
        assert_eq!(it.kind, "playlist");
        assert_eq!(it.title, "Evening");
        assert_eq!(it.subtitle, "♪ 1");
        assert_eq!(it.body, "Miles Davis - So What");
        assert_eq!(it.open, json!({ "playlist": pl }));
        assert!(it.updated > 0);

        let st = StationInfo {
            stationuuid: "s1".into(),
            name: "Jazz FM".into(),
            stream_url: "https://stream.example/jazz".into(),
            country: "Italy".into(),
            tags: "jazz,smooth jazz".into(),
            ..Default::default()
        };
        crate::store::station_played(&db, "u", &st).unwrap();
        assert!(
            station_rows(&db, "u", None).unwrap().is_empty(),
            "a station only played is not saved"
        );
        set_station_favorite(&db, "u", &st, true).unwrap();
        let rows = station_rows(&db, "u", None).unwrap();
        let it = station_item(&rows[0]);
        assert_eq!(it.key, "station:s1");
        assert_eq!(it.kind, "station");
        assert_eq!(it.title, "Jazz FM");
        assert_eq!(it.subtitle, "Italy · jazz, smooth jazz");
        assert_eq!(it.open, json!({ "station": "s1" }));
    }
}
