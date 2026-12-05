//! Music plugin REST routes, served through the plugin's `RouteSpec`s: the
//! library (status, scan, folders, browse, search), audio and cover bytes,
//! favourites, play history, playlists, online lookups, tag writing and the
//! now-playing state. The Radio section's routes live in `radio_routes.rs`.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::{FromRequest, Request};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, RANGE};
use axum::response::{IntoResponse, Response};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_path, take_query, user_id, RouteHandler, RouteSpec};
use shiny_plugin_sdk::services::PluginCtx;

use crate::library::{self, AlbumFilter, TrackFilter};
use crate::{covers, enrich, paths, state, store, stream, tags};

/// Every route the plugin serves.
pub fn route_specs() -> Vec<RouteSpec> {
    let mut specs = vec![
        // Radio
        RouteSpec::get("/api/music/radio/search", "radio_search"),
        RouteSpec::get("/api/music/radio/nowplaying", "radio_nowplaying"),
        RouteSpec::get("/api/music/radio/artwork", "radio_artwork"),
        RouteSpec::get("/api/music/radio/stations", "radio_stations"),
        RouteSpec::post("/api/music/radio/played", "radio_played"),
        RouteSpec::post("/api/music/radio/favorite", "radio_favorite"),
        // Library
        RouteSpec::get("/api/music/library", "library_status"),
        RouteSpec::post("/api/music/library/scan", "library_scan"),
        RouteSpec::get("/api/music/library/folders", "library_folders"),
        RouteSpec::put("/api/music/library/folders", "library_folders_set"),
        RouteSpec::get("/api/music/artists", "artists"),
        RouteSpec::get("/api/music/albums", "albums"),
        RouteSpec::get("/api/music/album", "album"),
        RouteSpec::get("/api/music/tracks", "tracks"),
        RouteSpec::get("/api/music/tracks/:id", "track"),
        RouteSpec::post("/api/music/open", "open"),
        RouteSpec::get("/api/music/genres", "genres"),
        RouteSpec::get("/api/music/folders", "folders"),
        RouteSpec::get("/api/music/search", "search"),
        RouteSpec::get("/api/music/stream/:id", "stream"),
        RouteSpec::get("/api/music/cover/:key", "cover"),
        RouteSpec::post("/api/music/favorites", "favorites"),
        RouteSpec::get("/api/music/recent", "recent"),
        RouteSpec::post("/api/music/played", "played"),
        RouteSpec::get("/api/music/playlists", "playlists"),
        RouteSpec::post("/api/music/playlists", "playlist_create"),
        RouteSpec::get("/api/music/playlists/:id", "playlist"),
        RouteSpec::put("/api/music/playlists/:id", "playlist_update"),
        RouteSpec::delete("/api/music/playlists/:id", "playlist_delete"),
        RouteSpec::post("/api/music/playlists/:id/tracks", "playlist_add"),
        RouteSpec::post("/api/music/playlists/:id/remove", "playlist_remove"),
        RouteSpec::post("/api/music/lookup", "lookup"),
        RouteSpec::post("/api/music/tags", "tags"),
        RouteSpec::get("/api/music/state", "state"),
        RouteSpec::post("/api/music/state", "state_report"),
    ];
    specs.extend(crate::discover_routes::route_specs());
    specs
}

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    if tag.starts_with("radio_") {
        return crate::radio_routes::handle(ctx, tag);
    }
    if tag.starts_with("discover_") {
        return crate::discover_routes::handle(ctx, tag);
    }
    let ctx = ctx.clone();
    Some(match tag {
        "library_status" => library_status(ctx),
        "library_scan" => library_scan(ctx),
        "library_folders" => library_folders(ctx),
        "library_folders_set" => library_folders_set(ctx),
        "artists" => artists(ctx),
        "albums" => albums(ctx),
        "album" => album(ctx),
        "tracks" => tracks(ctx),
        "track" => track(ctx),
        "open" => open_route(ctx),
        "genres" => genres(ctx),
        "folders" => folders(ctx),
        "search" => search(ctx),
        "stream" => stream_route(ctx),
        "cover" => cover(ctx),
        "favorites" => favorites(ctx),
        "recent" => recent(ctx),
        "played" => played(ctx),
        "playlists" => playlists(ctx),
        "playlist_create" => playlist_create(ctx),
        "playlist" => playlist(ctx),
        "playlist_update" => playlist_update(ctx),
        "playlist_delete" => playlist_delete(ctx),
        "playlist_add" => playlist_add(ctx),
        "playlist_remove" => playlist_remove(ctx),
        "lookup" => lookup(ctx),
        "tags" => tags_route(ctx),
        "state" => state_get(),
        "state_report" => state_report(),
        _ => return None,
    })
}

/* ── helpers ─────────────────────────────────────────────────── */

pub async fn json_body<T: DeserializeOwned + Default>(req: Request) -> Result<T, AppError> {
    let bytes = axum::body::to_bytes(req.into_body(), 1024 * 1024)
        .await
        .map_err(|e| AppError::BadRequest(format!("body: {e}")))?;
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(T::default());
    }
    serde_json::from_slice(&bytes).map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))
}

fn home_of(req: &Request, uid: &str) -> PathBuf {
    paths::home_for(uid, shiny_plugin_sdk::os_home_from_request(req).as_deref())
}

fn tracks_json(list: &[library::Track], home: &Path) -> Json {
    Json::Array(list.iter().map(|t| t.json(home)).collect())
}

/// Start a scan in the background (unless one runs) and, when it ends,
/// the online pass for what is still missing.
pub fn start_scan(ctx: Arc<PluginCtx>, uid: String, home: PathBuf, full: bool) -> bool {
    if !library::begin_scan(&uid) {
        return false;
    }
    shiny_plugin_sdk::rt::spawn(async move {
        let db = ctx.db();
        let _ = library::scan(db, &uid, &home, full).await;
        if library::online_lookup(db, &uid) {
            let _ = enrich::fill_missing(db, &uid, &home, enrich::BACKGROUND_LOOKUPS).await;
        }
    });
    true
}

fn ids_of(v: &Json) -> Vec<String> {
    match v {
        Json::Array(a) => a.iter().filter_map(|x| x.as_str().map(str::to_string)).take(5000).collect(),
        Json::String(s) => s.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect(),
        _ => Vec::new(),
    }
}

/* ── library ─────────────────────────────────────────────────── */

fn library_status(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let db = ctx.db();
            Ok(ok(json!({
                "summary": library::summary(db, &uid)?,
                "scan": library::scan_status(&uid),
                "enriching": enrich::is_running(&uid),
                "last_scan": library::setting(db, &uid, "last_scan"),
                "library": library::folders_json(db, &uid, &home),
            })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ScanBody {
    full: bool,
}

fn library_scan(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let body: ScanBody = json_body(req).await?;
            let started = start_scan(ctx.clone(), uid.clone(), home, body.full);
            Ok(ok(json!({ "started": started, "scan": library::scan_status(&uid) })))
        }
    })
}

fn library_folders(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            Ok(ok(library::folders_json(ctx.db(), &uid, &home)))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct FoldersBody {
    folders: Option<Vec<String>>,
    online_lookup: Option<bool>,
}

fn library_folders_set(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let body: FoldersBody = json_body(req).await?;
            let db = ctx.db();
            if let Some(on) = body.online_lookup {
                library::set_setting(db, &uid, "online_lookup", if on { "1" } else { "0" })?;
            }
            if let Some(list) = &body.folders {
                library::set_folders(db, &uid, &home, list)?;
                start_scan(ctx.clone(), uid.clone(), home.clone(), false);
            }
            Ok(ok(library::folders_json(db, &uid, &home)))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct QOnly {
    q: Option<String>,
    path: Option<String>,
    name: Option<String>,
    artist: Option<String>,
    limit: Option<i64>,
}

fn artists(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<QOnly>(req).await?;
            Ok(ok(json!({ "artists": library::artists(ctx.db(), &uid, q.q.as_deref())? })))
        }
    })
}

fn albums(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (f, _) = take_query::<AlbumFilter>(req).await?;
            Ok(ok(json!({ "albums": library::albums(ctx.db(), &uid, &f)? })))
        }
    })
}

/// `GET /api/music/album?name=&artist=`: the album's tracks in order.
fn album(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let (q, _) = take_query::<QOnly>(req).await?;
            let name = q.name.unwrap_or_default();
            let list = library::album_tracks(ctx.db(), &uid, &name, q.artist.as_deref())?;
            Ok(ok(json!({ "name": name, "artist": q.artist, "tracks": tracks_json(&list, &home) })))
        }
    })
}

fn tracks(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let (f, _) = take_query::<TrackFilter>(req).await?;
            let list = library::tracks(ctx.db(), &uid, &f)?;
            Ok(ok(json!({ "tracks": tracks_json(&list, &home), "count": list.len() })))
        }
    })
}

fn track(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = take_path(&req)?;
            let t = library::track(ctx.db(), &uid, &id)?.ok_or_else(|| AppError::NotFound("track not found".into()))?;
            Ok(ok(t.json(&home)))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct OpenBody {
    path: Option<String>,
    paths: Option<Vec<String>>,
}

/// Files handed over from the Files app: `{ path }` or `{ paths }` (files or
/// folders, home-relative or absolute in the home) become tracks the window
/// can play, indexed on the spot when they are not yet.
fn open_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let body: OpenBody = json_body(req).await?;
            let mut raw: Vec<String> = body.paths.unwrap_or_default();
            if let Some(p) = body.path {
                raw.insert(0, p);
            }
            let opened = library::open_paths(ctx.db(), &uid, &home, &raw).await?;
            Ok(ok(json!({
                "tracks": tracks_json(&opened.tracks, &home),
                "count": opened.tracks.len(),
                "skipped": opened.skipped,
            })))
        }
    })
}

fn genres(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            Ok(ok(json!({ "genres": library::genres(ctx.db(), &uid)? })))
        }
    })
}

fn folders(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let (q, _) = take_query::<QOnly>(req).await?;
            Ok(ok(library::folder_view(ctx.db(), &uid, &home, q.path.as_deref())?))
        }
    })
}

fn search(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let (q, _) = take_query::<QOnly>(req).await?;
            let term = q.q.unwrap_or_default();
            if term.trim().is_empty() {
                return Ok(ok(json!({ "tracks": [], "albums": [], "artists": [] })));
            }
            Ok(ok(library::search(ctx.db(), &uid, &home, &term, q.limit.unwrap_or(50).clamp(1, 200))?))
        }
    })
}

/// The audio of one of the user's tracks. Only files in the user's own
/// index are served, by id: the route never takes a path.
fn stream_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = take_path(&req)?;
            let t = library::track(ctx.db(), &uid, &id)?.ok_or_else(|| AppError::NotFound("track not found".into()))?;
            if t.is_stream() {
                // A Discover track plays from its source: send the player there.
                let url = crate::discover::safe_https(&t.remote_url).ok_or_else(|| AppError::NotFound("track not found".into()))?;
                return Response::builder()
                    .status(axum::http::StatusCode::FOUND)
                    .header(axum::http::header::LOCATION, url)
                    .header(CACHE_CONTROL, "no-store")
                    .body(axum::body::Body::empty())
                    .map_err(|e| AppError::Internal(e.to_string()));
            }
            let path = PathBuf::from(&t.path);
            if !paths::folder_allowed(&home, &path) {
                return Err(AppError::NotFound("track not found".into()));
            }
            let range = req.headers().get(RANGE).and_then(|v| v.to_str().ok()).map(str::to_string);
            stream::serve(&path, tags::mime_for(&t.ext), range.as_deref()).await
        }
    })
}

fn cover(_ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| async move {
        let uid = user_id(&req)?;
        let home = home_of(&req, &uid);
        let key = take_path(&req)?;
        let path = covers::find(&paths::covers_dir(&home), &key).ok_or_else(|| AppError::NotFound("no cover".into()))?;
        let bytes = tokio::fs::read(&path).await?;
        Response::builder()
            .header(CONTENT_TYPE, covers::content_type(&path))
            // Content-addressed: a key never changes its image.
            .header(CACHE_CONTROL, "private, max-age=31536000, immutable")
            .body(axum::body::Body::from(bytes))
            .map_err(|e| AppError::Internal(e.to_string()))
    })
}

/* ── favourites, history ─────────────────────────────────────── */

#[derive(Deserialize, Default)]
#[serde(default)]
struct IdsBody {
    track_ids: Json,
    track_id: Option<String>,
    on: Option<bool>,
}

fn favorites(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: IdsBody = json_body(req).await?;
            let mut ids = ids_of(&body.track_ids);
            ids.extend(body.track_id);
            let on = body.on.unwrap_or(true);
            let n = store::set_favorite(ctx.db(), &uid, &ids, on)?;
            Ok(ok(json!({ "changed": n, "favorite": on })))
        }
    })
}

fn recent(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let (q, _) = take_query::<QOnly>(req).await?;
            let list = library::recent(ctx.db(), &uid, q.limit.unwrap_or(50))?;
            Ok(ok(json!({ "tracks": tracks_json(&list, &home) })))
        }
    })
}

fn played(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: IdsBody = json_body(req).await?;
            let id = body.track_id.unwrap_or_default();
            let counted = store::record_play(ctx.db(), &uid, &id)?;
            Ok(ok(json!({ "counted": counted })))
        }
    })
}

/* ── playlists ───────────────────────────────────────────────── */

fn playlists(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            Ok(ok(json!({ "playlists": store::playlists(ctx.db(), &uid)? })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct PlaylistBody {
    name: Option<String>,
    track_ids: Option<Json>,
    position: Option<usize>,
    positions: Vec<usize>,
}

fn playlist_create(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: PlaylistBody = json_body(req).await?;
            let ids = body.track_ids.as_ref().map(ids_of).unwrap_or_default();
            let id = store::create_playlist(ctx.db(), &uid, body.name.as_deref().unwrap_or(""), &ids)?;
            Ok(ok(json!({ "id": id })))
        }
    })
}

fn playlist(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = take_path(&req)?;
            let db = ctx.db();
            let (id, name) = store::find_playlist(db, &uid, &id)?.ok_or_else(|| AppError::NotFound("playlist not found".into()))?;
            let list = store::playlist_tracks(db, &uid, &id)?;
            Ok(ok(json!({ "id": id, "name": name, "tracks": tracks_json(&list, &home) })))
        }
    })
}

fn playlist_update(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let body: PlaylistBody = json_body(req).await?;
            let db = ctx.db();
            if let Some(name) = &body.name {
                store::rename_playlist(db, &uid, &id, name)?;
            }
            if let Some(ids) = &body.track_ids {
                store::set_playlist_tracks(db, &uid, &id, &ids_of(ids))?;
            }
            Ok(ok(json!({ "id": id })))
        }
    })
}

fn playlist_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            store::delete_playlist(ctx.db(), &uid, &id)?;
            Ok(ok(json!({ "deleted": id })))
        }
    })
}

fn playlist_add(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let body: PlaylistBody = json_body(req).await?;
            let ids = body.track_ids.as_ref().map(ids_of).unwrap_or_default();
            let n = store::add_to_playlist(ctx.db(), &uid, &id, &ids, body.position)?;
            Ok(ok(json!({ "added": n })))
        }
    })
}

fn playlist_remove(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let body: PlaylistBody = json_body(req).await?;
            let ids = body.track_ids.as_ref().map(ids_of).unwrap_or_default();
            let n = store::remove_from_playlist(ctx.db(), &uid, &id, &body.positions, &ids)?;
            Ok(ok(json!({ "removed": n })))
        }
    })
}

/* ── lookup and tags ─────────────────────────────────────────── */

#[derive(Deserialize, Default)]
#[serde(default)]
struct LookupBody {
    track_ids: Json,
    track_id: Option<String>,
    album: Option<String>,
    artist: Option<String>,
}

/// Look tracks (or an album) up online now, ignoring earlier answers.
fn lookup(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let body: LookupBody = json_body(req).await?;
            let db = ctx.db();
            let mut ids = ids_of(&body.track_ids);
            ids.extend(body.track_id);
            if let Some(album) = body.album.as_deref().filter(|a| !a.trim().is_empty()) {
                ids.extend(library::album_tracks(db, &uid, album, body.artist.as_deref())?.into_iter().map(|t| t.id));
            }
            if ids.is_empty() {
                return Err(AppError::BadRequest("track_ids or album required".into()));
            }
            let rep = enrich::lookup_tracks(db, &uid, &home, &ids).await?;
            let list = library::tracks(db, &uid, &TrackFilter { ids: Some(ids.join(",")), ..Default::default() })?;
            Ok(ok(json!({ "report": rep, "tracks": tracks_json(&list, &home) })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct TagsBody {
    pub track_id: String,
    /// Write what the online lookup found (the `found` fields).
    pub apply_found: bool,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub album_artist: Option<String>,
    pub genre: Option<String>,
    pub year: Option<i64>,
    pub track_no: Option<i64>,
    pub disc_no: Option<i64>,
}

/// Write tags into one of the user's files: the explicit request this
/// plugin never makes on its own.
pub async fn write_tags_for(
    ctx: &PluginCtx,
    uid: &str,
    home: &Path,
    body: &TagsBody,
) -> Result<library::Track, AppError> {
    let db = ctx.db();
    let t = library::track(db, uid, &body.track_id)?.ok_or_else(|| AppError::NotFound("track not found".into()))?;
    let path = PathBuf::from(&t.path);
    if !paths::folder_allowed(home, &path) {
        return Err(AppError::NotFound("track not found".into()));
    }
    let mut edits = tags::TagEdits {
        title: body.title.clone(),
        artist: body.artist.clone(),
        album: body.album.clone(),
        album_artist: body.album_artist.clone(),
        genre: body.genre.clone(),
        year: body.year,
        track_no: body.track_no,
        disc_no: body.disc_no,
        ..Default::default()
    };
    if body.apply_found {
        if let Some(found) = &t.found {
            let s = |k: &str| found.get(k).and_then(|v| v.as_str()).map(str::to_string);
            edits.title = edits.title.or(s("title"));
            edits.artist = edits.artist.or(s("artist"));
            edits.album = edits.album.or(s("album"));
            edits.year = edits.year.or(found.get("year").and_then(|v| v.as_i64()));
        }
    }
    if edits.is_empty() {
        return Err(AppError::BadRequest("nothing to write".into()));
    }
    let target = path.clone();
    tokio::task::spawn_blocking(move || tags::write_tags(&target, &edits))
        .await
        .map_err(|e| AppError::Internal(e.to_string()))?
        .map_err(|e| AppError::BadRequest(format!("could not write the tags: {e}")))?;
    library::reread(db, uid, home, &t.id).await?;
    library::track(db, uid, &t.id)?.ok_or_else(|| AppError::NotFound("track not found".into()))
}

fn tags_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let body: TagsBody = json_body(req).await?;
            let t = write_tags_for(&ctx, &uid, &home, &body).await?;
            Ok(ok(t.json(&home)))
        }
    })
}

/* ── now playing ─────────────────────────────────────────────── */

fn state_get() -> RouteHandler {
    bridged_route(move |req: Request| async move {
        let uid = user_id(&req)?;
        Ok(ok(state::current(&uid)))
    })
}

fn state_report() -> RouteHandler {
    bridged_route(move |req: Request| async move {
        let uid = user_id(&req)?;
        let axum::Json(v) = axum::Json::<Json>::from_request(req, &())
            .await
            .map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))?;
        state::report(&uid, &v);
        Ok(axum::Json(json!({ "success": true, "data": { "ok": true } })).into_response())
    })
}
