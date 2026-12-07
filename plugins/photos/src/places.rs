//! Place names for photo locations, from OpenStreetMap's Nominatim through
//! the shared `shiny-osm` client.
//!
//! Locations are grouped into grid cells of about 5 km (`place_key`), and
//! only a cell's centre is ever sent, once, at Nominatim's one request per
//! second; the names (city, region, country, in the place's own language,
//! "Roma, Italia") are kept in `photos_places` for every user. The lookup
//! runs in the background after a scan and can be turned off in the
//! window's settings (`online_places`), in which case Places still shows
//! the map, only without names.
//!
//! A place search whose words match no stored name ("Rome" when the names
//! say "Roma") is geocoded as well, and photos inside the place's bounding
//! box match.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::Value as Json;
use shiny_plugin_sdk::db::{Db, Value};
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::util::{as_int, as_text};

use crate::library::now_secs;

/// South, west, north, east.
pub type BBox = (f64, f64, f64, f64);

static RUNNING: AtomicBool = AtomicBool::new(false);

pub fn is_running() -> bool {
    RUNNING.load(Ordering::Relaxed)
}

fn client() -> &'static shiny_osm::OsmClient {
    static C: OnceLock<shiny_osm::OsmClient> = OnceLock::new();
    C.get_or_init(shiny_osm::OsmClient::new)
}

/// One reverse lookup's useful parts.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PlaceName {
    pub name: String,
    pub region: String,
    pub country: String,
    pub country_code: String,
}

/// City (or town, village...), region and country from a Nominatim
/// `reverse` answer.
pub fn parse_reverse(v: &Json) -> Option<PlaceName> {
    let a = v.get("address")?;
    let pick = |keys: &[&str]| -> String {
        keys.iter().find_map(|k| a.get(*k).and_then(|x| x.as_str())).unwrap_or("").to_string()
    };
    let p = PlaceName {
        name: pick(&["city", "town", "village", "municipality", "hamlet", "suburb", "county", "state_district"]),
        region: pick(&["state", "region", "province", "county"]),
        country: pick(&["country"]),
        country_code: pick(&["country_code"]).to_uppercase(),
    };
    if p.name.is_empty() && p.country.is_empty() {
        None
    } else {
        Some(p)
    }
}

async fn reverse(lat: f64, lon: f64) -> Result<Option<PlaceName>, AppError> {
    let url = format!(
        "https://nominatim.openstreetmap.org/reverse?lat={lat:.4}&lon={lon:.4}&format=jsonv2&zoom=10&addressdetails=1"
    );
    let resp = client().client().get(&url).send().await.map_err(|e| AppError::Internal(e.to_string()))?;
    if !resp.status().is_success() {
        return Err(AppError::Internal(format!("nominatim: {}", resp.status())));
    }
    let v: Json = resp.json().await.map_err(|e| AppError::Internal(e.to_string()))?;
    Ok(parse_reverse(&v))
}

/// Cells some photo uses that have no name yet (failed lookups are retried
/// after a week).
pub fn pending_cells(db: &Db, limit: i64) -> Result<Vec<(String, f64, f64)>, AppError> {
    let retry = now_secs() - 7 * 86400;
    let rows = db.query(
        "SELECT DISTINCT i.place_key FROM photos_items i LEFT JOIN photos_places p ON p.cell = i.place_key \
         WHERE i.place_key <> '' AND (p.cell IS NULL OR (p.failed = 1 AND p.looked_up_at < ?1)) LIMIT ?2",
        &[Value::Int(retry), Value::Int(limit)],
    )?;
    Ok(rows
        .iter()
        .filter_map(|r| {
            let key = as_text(&r[0]);
            let (a, b) = key.split_once(',')?;
            Some((key.clone(), a.parse().ok()?, b.parse().ok()?))
        })
        .collect())
}

fn store(db: &Db, cell: &str, lat: f64, lon: f64, p: Option<&PlaceName>) -> Result<(), AppError> {
    let d = PlaceName::default();
    let n = p.unwrap_or(&d);
    db.execute(
        "INSERT INTO photos_places (cell, lat, lon, name, region, country, country_code, looked_up_at, failed) \
         VALUES (?1, CAST(?2 AS REAL), CAST(?3 AS REAL), ?4, ?5, ?6, ?7, ?8, ?9) \
         ON CONFLICT(cell) DO UPDATE SET name = excluded.name, region = excluded.region, country = excluded.country, \
           country_code = excluded.country_code, looked_up_at = excluded.looked_up_at, failed = excluded.failed",
        &[
            Value::text(cell),
            Value::text(format!("{lat}")),
            Value::text(format!("{lon}")),
            Value::text(&n.name),
            Value::text(&n.region),
            Value::text(&n.country),
            Value::text(&n.country_code),
            Value::Int(now_secs()),
            Value::Int(i64::from(p.is_none())),
        ],
    )?;
    Ok(())
}

/// Name every pending cell, one request a second. One pass at a time per
/// process; stops after `max` lookups (the next scan continues).
pub async fn fill(db: &Db, max: usize) -> usize {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return 0;
    }
    let mut done = 0;
    while done < max {
        let Ok(cells) = pending_cells(db, 50) else { break };
        if cells.is_empty() {
            break;
        }
        let mut network_down = false;
        for (cell, lat, lon) in cells {
            if done >= max {
                break;
            }
            match reverse(lat, lon).await {
                Ok(p) => {
                    let _ = store(db, &cell, lat, lon, p.as_ref());
                }
                Err(_) => {
                    // Offline or refused: try again on a later pass.
                    network_down = true;
                    break;
                }
            }
            done += 1;
            tokio::time::sleep(Duration::from_millis(1100)).await;
        }
        if network_down {
            break;
        }
    }
    RUNNING.store(false, Ordering::SeqCst);
    if done > 0 {
        crate::search::places_named(db);
    }
    done
}

/// How many geotagged cells still lack a name.
pub fn pending_count(db: &Db) -> i64 {
    db.query(
        "SELECT COUNT(DISTINCT i.place_key) FROM photos_items i LEFT JOIN photos_places p ON p.cell = i.place_key \
         WHERE i.place_key <> '' AND p.cell IS NULL",
        &[],
    )
    .ok()
    .and_then(|r| r.first().map(|r| as_int(&r[0])))
    .unwrap_or(0)
}

/// Whether any stored place name matches `text`.
pub fn known_name(db: &Db, text: &str) -> bool {
    let l = crate::store::like(text);
    db.query(
        "SELECT 1 FROM photos_places WHERE name LIKE ?1 ESCAPE '\\' OR region LIKE ?1 ESCAPE '\\' OR country LIKE ?1 ESCAPE '\\' LIMIT 1",
        &[Value::text(l)],
    )
    .map(|r| !r.is_empty())
    .unwrap_or(false)
}

/// The bounding box (south, west, north, east) of a named place, cached.
pub async fn bbox(text: &str) -> Option<(f64, f64, f64, f64)> {
    static CACHE: OnceLock<Mutex<HashMap<String, Option<BBox>>>> = OnceLock::new();
    let key = text.trim().to_lowercase();
    if key.is_empty() {
        return None;
    }
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(hit) = cache.lock().ok().and_then(|c| c.get(&key).cloned()) {
        return hit;
    }
    let url = format!(
        "https://nominatim.openstreetmap.org/search?q={}&format=jsonv2&limit=1",
        shiny_plugin_sdk::services::percent_encode(text.trim())
    );
    let found = async {
        let resp = client().client().get(&url).send().await.ok()?;
        let v: Json = resp.json().await.ok()?;
        parse_bbox(v.as_array()?.first()?)
    }
    .await;
    if let Ok(mut c) = cache.lock() {
        if c.len() > 500 {
            c.clear();
        }
        c.insert(key, found);
    }
    found
}

/// Nominatim's `boundingbox` is `[south, north, west, east]` as strings.
pub fn parse_bbox(v: &Json) -> Option<(f64, f64, f64, f64)> {
    let b = v.get("boundingbox")?.as_array()?;
    let f = |i: usize| b.get(i)?.as_str()?.parse::<f64>().ok();
    let (s, n, w, e) = (f(0)?, f(1)?, f(2)?, f(3)?);
    // A little margin: photos taken just outside a city still count.
    let m = 0.02;
    Some((s - m, w - m, n + m, e + m))
}

/// Before a place search runs: when no stored name matches the words (a
/// name in another language, a place whose cells are not named yet), add
/// the geocoded bounding box so photos inside it match.
pub async fn prepare(db: &Db, uid: &str, f: &mut crate::store::Filter) {
    let Some(place) = f.place.clone().filter(|p| !p.trim().is_empty()) else { return };
    if known_name(db, &place) && pending_count(db) == 0 {
        return;
    }
    if crate::library::online_places(db, uid) {
        f.bbox = bbox(&place).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reverse_answers_are_read() {
        let v = json!({ "address": { "city": "Roma", "state": "Lazio", "country": "Italia", "country_code": "it" } });
        assert_eq!(
            parse_reverse(&v),
            Some(PlaceName { name: "Roma".into(), region: "Lazio".into(), country: "Italia".into(), country_code: "IT".into() })
        );
        let v = json!({ "address": { "village": "Ville", "country": "France" } });
        assert_eq!(parse_reverse(&v).unwrap().name, "Ville");
        assert_eq!(parse_reverse(&json!({ "error": "Unable to geocode" })), None);
    }

    #[test]
    fn bounding_boxes_are_read() {
        let v = json!({ "boundingbox": ["41.6", "42.1", "12.2", "12.9"] });
        let (s, w, n, e) = parse_bbox(&v).unwrap();
        assert!(s < 41.6 && n > 42.1 && w < 12.2 && e > 12.9);
        assert_eq!(parse_bbox(&json!({})), None);
    }
}
