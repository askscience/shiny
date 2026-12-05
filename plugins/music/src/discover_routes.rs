//! REST routes of the Discover section (`/api/music/discover/*`): browsing
//! the sources, a collection's tracks, turning results into playable rows,
//! downloads the licence allows, and the user's Jamendo client ID.

use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::Request;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_query, user_id, RouteHandler, RouteSpec};
use shiny_plugin_sdk::services::PluginCtx;

use crate::discover::{self, jamendo, Query, Source};
use crate::routes::json_body;
use crate::{library, paths};

pub fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/music/discover/sources", "discover_sources"),
        RouteSpec::get("/api/music/discover/browse", "discover_browse"),
        RouteSpec::get("/api/music/discover/collection", "discover_collection"),
        RouteSpec::post("/api/music/discover/resolve", "discover_resolve"),
        RouteSpec::post("/api/music/discover/download", "discover_download"),
        RouteSpec::get("/api/music/discover/settings", "discover_settings"),
        RouteSpec::put("/api/music/discover/settings", "discover_settings_set"),
        RouteSpec::post("/api/music/discover/jamendo/test", "discover_jamendo_test"),
    ]
}

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "discover_sources" => sources(ctx),
        "discover_browse" => browse(ctx),
        "discover_collection" => collection(ctx),
        "discover_resolve" => resolve(ctx),
        "discover_download" => download(ctx),
        "discover_settings" => settings(ctx),
        "discover_settings_set" => settings_set(ctx),
        "discover_jamendo_test" => jamendo_test(ctx),
        _ => return None,
    })
}

fn home_of(req: &Request, uid: &str) -> PathBuf {
    paths::home_for(uid, shiny_plugin_sdk::os_home_from_request(req).as_deref())
}

/// `GET /api/music/discover/sources`: what this user can browse.
fn sources(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let list: Vec<Json> = discover::sources(ctx.db(), &uid)
                .into_iter()
                .map(|s| json!({ "id": s.key(), "name": s.name() }))
                .collect();
            Ok(ok(json!({
                "sources": list,
                "genres": discover::GENRES,
                "moods": discover::MOODS,
                "collections": discover::COLLECTIONS,
            })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct BrowseQuery {
    pub source: Option<String>,
    pub view: Option<String>,
    pub q: Option<String>,
    pub genre: Option<String>,
    pub mood: Option<String>,
    pub collection: Option<String>,
    pub lang: Option<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

impl BrowseQuery {
    pub fn query(&self) -> Query {
        Query {
            view: self.view.clone().unwrap_or_default(),
            query: self.q.clone().unwrap_or_default().chars().take(200).collect(),
            genre: self.genre.as_deref().and_then(discover::genre_id),
            mood: self.mood.as_deref().and_then(discover::mood_id),
            collection: self.collection.clone().filter(|c| discover::COLLECTIONS.contains(&c.as_str())),
            lang: self.lang.clone().unwrap_or_default().chars().take(16).collect(),
            limit: self.limit.unwrap_or(24),
            offset: self.offset.unwrap_or(0),
        }
    }
}

/// `GET /api/music/discover/browse?source=&view=&q=&genre=&mood=&collection=&lang=&limit=&offset=`.
fn browse(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (b, _) = take_query::<BrowseQuery>(req).await?;
            let source = b.source.as_deref().and_then(Source::parse).unwrap_or(Source::Audius);
            let db = ctx.db();
            let page = discover::browse(db, &uid, source, &b.query()).await?;
            Ok(ok(json!({
                "source": page.source,
                "tracks": discover::tracks_json(db, &uid, &page.tracks),
                "collections": page.collections,
            })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct IdQuery {
    id: String,
}

/// `GET /api/music/discover/collection?id=`: an Archive item, an Audius
/// playlist or a Jamendo album, with its tracks.
fn collection(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<IdQuery>(req).await?;
            let (info, tracks) = discover::collection(ctx.db(), &uid, &q.id).await?;
            Ok(ok(json!({ "collection": info, "tracks": discover::tracks_json(ctx.db(), &uid, &tracks) })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ResolveBody {
    ids: Vec<String>,
}

/// `POST /api/music/discover/resolve { ids }`: discover ids (tracks or
/// collections) → playable track rows, in order, ready for the queue,
/// favourites and playlists.
fn resolve(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let body: ResolveBody = json_body(req).await?;
            if body.ids.is_empty() {
                return Err(AppError::BadRequest("no ids".into()));
            }
            let db = ctx.db();
            let found = discover::resolve(db, &uid, &body.ids).await?;
            let rows = discover::store_tracks(db, &uid, &found)?;
            Ok(ok(json!({
                "tracks": rows.iter().map(|t| t.json(&home)).collect::<Vec<_>>(),
                "count": rows.len(),
            })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct DownloadBody {
    id: Option<String>,
    track_id: Option<String>,
}

/// `POST /api/music/discover/download { id | track_id }`: keep a copy in
/// `~/Music/<Artist>/<Album or Discover>/`, when the licence allows it.
fn download(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let body: DownloadBody = json_body(req).await?;
            let id = body.id.or(body.track_id).filter(|s| !s.trim().is_empty()).ok_or_else(|| AppError::BadRequest("no id".into()))?;
            let done = discover::download(ctx.db(), &uid, &home, id.trim()).await?;
            Ok(ok(json!({
                "track": done.track.json(&home),
                "path": paths::display_folder(&home, &done.path),
                "tagged": done.tagged,
            })))
        }
    })
}

fn settings_json(db: &shiny_plugin_sdk::db::Db, uid: &str) -> Json {
    let key = discover::jamendo_key(db, uid);
    json!({
        "jamendo": {
            "configured": key.is_some(),
            "masked": key.as_deref().map(jamendo::mask),
            "developer_url": jamendo::DEVELOPER_URL,
        }
    })
}

/// `GET /api/music/discover/settings`: whether a Jamendo client ID is set
/// (masked; the key itself never comes back).
fn settings(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            Ok(ok(settings_json(ctx.db(), &uid)))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SettingsBody {
    jamendo_client_id: Option<String>,
}

/// Store (or, with an empty value, forget) the user's Jamendo client ID.
pub fn set_jamendo_key(db: &shiny_plugin_sdk::db::Db, uid: &str, raw: &str) -> Result<(), AppError> {
    let key = raw.trim();
    if key.is_empty() {
        db.execute(
            "DELETE FROM music_settings WHERE user_id = ?1 AND key = ?2",
            &[shiny_plugin_sdk::db::Value::text(uid), shiny_plugin_sdk::db::Value::text(jamendo::SETTING)],
        )?;
        return Ok(());
    }
    if !jamendo::valid_key(key) {
        return Err(AppError::BadRequest("a Jamendo client ID is 6 to 64 letters and digits".into()));
    }
    library::set_setting(db, uid, jamendo::SETTING, key)
}

/// `PUT /api/music/discover/settings { jamendo_client_id }`.
fn settings_set(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: SettingsBody = json_body(req).await?;
            if let Some(k) = &body.jamendo_client_id {
                set_jamendo_key(ctx.db(), &uid, k)?;
            }
            Ok(ok(settings_json(ctx.db(), &uid)))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct TestBody {
    client_id: Option<String>,
}

/// `POST /api/music/discover/jamendo/test { client_id? }`: ask Jamendo
/// whether the given (or the saved) client ID works. `{ ok, error? }`.
fn jamendo_test(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: TestBody = json_body(req).await?;
            let key = body
                .client_id
                .map(|k| k.trim().to_string())
                .filter(|k| !k.is_empty())
                .or_else(|| discover::jamendo_key(ctx.db(), &uid));
            let Some(key) = key else {
                return Ok(ok(json!({ "ok": false, "error": "no client ID" })));
            };
            Ok(ok(match jamendo::test_key(&key).await {
                Ok(()) => json!({ "ok": true }),
                Err(e) => json!({ "ok": false, "error": e }),
            }))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_key_is_stored_per_user_masked_and_gates_jamendo() {
        let dir = tempfile::tempdir().unwrap();
        let db = library::test_db::open(dir.path());
        assert_eq!(discover::sources(&db, "ann").iter().map(|s| s.key()).collect::<Vec<_>>(), ["audius", "archive"]);
        assert!(discover::usable(&db, "ann", Source::Jamendo).is_err(), "no key, no Jamendo");
        assert!(set_jamendo_key(&db, "ann", "not a key!").is_err());
        set_jamendo_key(&db, "ann", "  b6747d04 ").unwrap();
        assert_eq!(discover::jamendo_key(&db, "ann").as_deref(), Some("b6747d04"));
        assert!(discover::jamendo_key(&db, "bob").is_none(), "per user");
        assert!(discover::sources(&db, "ann").contains(&Source::Jamendo));
        assert!(discover::usable(&db, "ann", Source::Jamendo).is_ok());
        let s = settings_json(&db, "ann");
        assert_eq!(s["jamendo"]["configured"], true);
        assert_eq!(s["jamendo"]["masked"], "••••••04");
        assert!(!s.to_string().contains("b6747d04"), "the key never comes back");
        set_jamendo_key(&db, "ann", "").unwrap();
        assert!(discover::jamendo_key(&db, "ann").is_none());
        assert_eq!(settings_json(&db, "ann")["jamendo"]["configured"], false);
    }

    #[test]
    fn browse_queries_are_bounded_and_loose() {
        let b = BrowseQuery {
            genre: Some("Hip-Hop".into()),
            mood: Some("chill".into()),
            collection: Some("../etc".into()),
            q: Some("x".repeat(500)),
            ..Default::default()
        };
        let q = b.query();
        assert_eq!(q.genre, Some("hiphop"));
        assert_eq!(q.mood, Some("relaxed"));
        assert_eq!(q.collection, None);
        assert_eq!(q.query.len(), 200);
    }

    #[test]
    fn jamendo_needs_the_key_before_any_request() {
        let dir = tempfile::tempdir().unwrap();
        let db = library::test_db::open(dir.path());
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let err = rt.block_on(discover::browse(&db, "ann", Source::Jamendo, &Query::default())).unwrap_err();
        assert!(err.to_string().contains("client ID"), "{err}");
        let err = rt.block_on(discover::resolve(&db, "ann", &["jamendo:t:1532771".into()])).unwrap_err();
        assert!(err.to_string().contains("client ID"), "{err}");
    }
}
