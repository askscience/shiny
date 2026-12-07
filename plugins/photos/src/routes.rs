//! Photos REST routes (`/api/photos/*`), served through the plugin's
//! `RouteSpec`s. See docs/routes.md for the full list.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::Request;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, RANGE};
use axum::response::Response;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_path, take_query, user_id, RouteHandler, RouteSpec};
use shiny_plugin_sdk::services::PluginCtx;

use crate::store::Filter;
use crate::{library, media, ops, paths, places, store, stream, thumbs};

pub fn specs() -> Vec<RouteSpec> {
    let mut specs = vec![
        RouteSpec::get("/api/photos/library", "library"),
        RouteSpec::post("/api/photos/library/scan", "scan"),
        RouteSpec::get("/api/photos/library/folders", "folders"),
        RouteSpec::post("/api/photos/library/folders", "folders_set"),
        RouteSpec::get("/api/photos/items", "items"),
        RouteSpec::get("/api/photos/items/:id", "item"),
        RouteSpec::get("/api/photos/thumb/:id", "thumb"),
        RouteSpec::get("/api/photos/file/:id", "file"),
        RouteSpec::post("/api/photos/favorite", "favorite"),
        RouteSpec::post("/api/photos/rotate", "rotate"),
        RouteSpec::post("/api/photos/trash", "trash"),
        RouteSpec::post("/api/photos/restore", "restore"),
        RouteSpec::post("/api/photos/delete", "delete"),
        RouteSpec::post("/api/photos/trash/empty", "empty_trash"),
        RouteSpec::get("/api/photos/places", "places"),
        RouteSpec::get("/api/photos/cameras", "cameras"),
        RouteSpec::get("/api/photos/albums", "albums"),
        RouteSpec::post("/api/photos/albums", "album_create"),
        RouteSpec::put("/api/photos/albums/:id", "album_update"),
        RouteSpec::delete("/api/photos/albums/:id", "album_delete"),
        RouteSpec::post("/api/photos/albums/:id/add", "album_add"),
        RouteSpec::post("/api/photos/albums/:id/remove", "album_remove"),
        RouteSpec::post("/api/photos/export", "export"),
    ];
    // The photo editor (formerly the Image plugin) keeps its own paths.
    specs.extend(crate::editor::route_specs());
    specs
}

/* ── helpers ─────────────────────────────────────────────────── */

pub async fn json_body<T: DeserializeOwned + Default>(req: Request) -> Result<T, AppError> {
    let bytes = axum::body::to_bytes(req.into_body(), 4 * 1024 * 1024)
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

fn path_id(req: &Request) -> Result<i64, AppError> {
    take_path(req)?.parse().map_err(|_| AppError::BadRequest("invalid id".into()))
}

/// `[1, 2]`, `"1,2"` or a single number → ids.
pub fn ids_of(v: &Json) -> Vec<i64> {
    match v {
        Json::Array(a) => a.iter().filter_map(|x| x.as_i64().or_else(|| x.as_str()?.trim().parse().ok())).take(10_000).collect(),
        Json::String(s) => s.split(',').filter_map(|x| x.trim().parse().ok()).take(10_000).collect(),
        Json::Number(n) => n.as_i64().into_iter().collect(),
        _ => Vec::new(),
    }
}

/// Start a scan in the background (unless one runs) and, after it, the
/// place-name pass when online names are on.
pub fn start_scan(ctx: Arc<PluginCtx>, uid: String, home: PathBuf, full: bool) -> bool {
    if !library::begin_scan(&uid) {
        return false;
    }
    shiny_plugin_sdk::rt::spawn(async move {
        let db = ctx.db();
        let _ = library::scan(db, &uid, &home, full).await;
        let _ = ops::prune_trash(db, &uid, &home);
        if library::online_places(db, &uid) {
            places::fill(db, 400).await;
        }
    });
    true
}

/// Start a scan when the last one is older than `max_age` seconds.
pub fn scan_if_stale(ctx: Arc<PluginCtx>, uid: &str, home: &Path, max_age: i64) -> bool {
    let last = library::setting(ctx.db(), uid, "last_scan").and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
    if library::now_secs() - last < max_age {
        return false;
    }
    start_scan(ctx, uid.to_string(), home.to_path_buf(), false)
}

pub fn status_json(ctx: &PluginCtx, uid: &str, home: &Path) -> Result<Json, AppError> {
    let db = ctx.db();
    Ok(json!({
        "summary": store::summary(db, uid)?,
        "scan": library::scan_status(uid),
        "last_scan": library::setting(db, uid, "last_scan").and_then(|s| s.parse::<i64>().ok()),
        "places_pending": places::pending_count(db),
        "naming_places": places::is_running(),
        "library": library::folders_json(db, uid, home),
        "decoders": { "ffmpeg": media::has_ffmpeg(), "ffprobe": media::has_ffprobe() },
    }))
}

macro_rules! route {
    ($ctx:expr, |$c:ident, $req:ident| $body:block) => {{
        let ctx = $ctx.clone();
        bridged_route(move |$req: Request| {
            let $c = ctx.clone();
            async move $body
        })
    }};
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct IdsBody {
    ids: Json,
    id: Option<i64>,
    on: Option<bool>,
    turns: Option<i64>,
    folder: Option<String>,
}

impl IdsBody {
    fn all_ids(&self) -> Vec<i64> {
        let mut v = ids_of(&self.ids);
        v.extend(self.id);
        v
    }
}

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    Some(match tag {
        "library" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            // Opening the window keeps the library fresh.
            scan_if_stale(c.clone(), &uid, &home, 15 * 60);
            Ok(ok(status_json(&c, &uid, &home)?))
        }),
        "scan" => route!(ctx, |c, req| {
            #[derive(Deserialize, Default)]
            #[serde(default)]
            struct B { full: bool }
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let b: B = json_body(req).await?;
            let started = start_scan(c.clone(), uid.clone(), home, b.full);
            Ok(ok(json!({ "started": started, "scan": library::scan_status(&uid) })))
        }),
        "folders" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            Ok(ok(library::folders_json(c.db(), &uid, &home)))
        }),
        "folders_set" => route!(ctx, |c, req| {
            #[derive(Deserialize, Default)]
            #[serde(default)]
            struct B { add: Option<String>, remove: Option<String>, include_drives: Option<bool>, online_places: Option<bool> }
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let b: B = json_body(req).await?;
            let db = c.db();
            let mut rescan = false;
            if let Some(a) = b.add.as_deref() {
                library::add_folder(db, &uid, &home, a)?;
                rescan = true;
            }
            if let Some(r) = b.remove.as_deref() {
                library::remove_folder(db, &uid, &home, r)?;
            }
            if let Some(v) = b.include_drives {
                library::set_setting(db, &uid, "include_drives", if v { "1" } else { "0" })?;
                rescan = true;
            }
            if let Some(v) = b.online_places {
                library::set_setting(db, &uid, "online_places", if v { "1" } else { "0" })?;
                if v {
                    shiny_plugin_sdk::rt::spawn({
                        let c = c.clone();
                        async move {
                            places::fill(c.db(), 400).await;
                        }
                    });
                }
            }
            if rescan {
                start_scan(c.clone(), uid.clone(), home.clone(), false);
            }
            Ok(ok(library::folders_json(db, &uid, &home)))
        }),
        "items" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let (mut f, _) = take_query::<Filter>(req).await?;
            let db = c.db();
            if f.view.as_deref() == Some("trash") {
                ops::prune_trash(db, &uid, &home)?;
            }
            places::prepare(db, &uid, &mut f).await;
            let items = store::list(db, &uid, &f)?;
            Ok(ok(json!({ "count": items.len(), "items": items })))
        }),
        "item" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = path_id(&req)?;
            Ok(ok(store::item_json(c.db(), &uid, &home, id)?))
        }),
        "thumb" => route!(ctx, |c, req| {
            #[derive(Deserialize, Default)]
            #[serde(default)]
            struct Q { size: Option<u32> }
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = path_id(&req)?;
            let (q, _) = take_query::<Q>(req).await?;
            let it = store::require(c.db(), &uid, id)?;
            let kind = if it.is_video() { media::Kind::Video } else { media::Kind::Photo };
            let src = thumbs::Source {
                id,
                path: PathBuf::from(it.file_path()),
                ext: it.ext.clone(),
                kind,
                mtime: it.mtime,
                orientation: it.orientation,
                rotation: it.rotation,
                duration_ms: it.duration_ms,
            };
            let bytes = thumbs::get(&paths::thumbs_dir(&home), src, q.size.unwrap_or(256))
                .await?
                .ok_or_else(|| AppError::NotFound("no preview for this file".into()))?;
            Response::builder()
                .header(CONTENT_TYPE, "image/jpeg")
                // The URL carries the file's version: a change gets a new URL.
                .header(CACHE_CONTROL, "private, max-age=604800")
                .body(axum::body::Body::from(bytes))
                .map_err(|e| AppError::Internal(e.to_string()))
        }),
        "file" => route!(ctx, |c, req| {
            #[derive(Deserialize, Default)]
            #[serde(default)]
            struct Q { download: Option<String> }
            let uid = user_id(&req)?;
            let id = path_id(&req)?;
            let range = req.headers().get(RANGE).and_then(|v| v.to_str().ok()).map(str::to_string);
            let (q, _) = take_query::<Q>(req).await?;
            let it = store::require(c.db(), &uid, id)?;
            let download = q.download.as_deref().filter(|d| !d.is_empty() && *d != "0").map(|_| it.name.as_str());
            stream::serve(Path::new(it.file_path()), media::mime_for(&it.ext), range.as_deref(), download).await
        }),
        "favorite" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let b: IdsBody = json_body(req).await?;
            let on = b.on.unwrap_or(true);
            let n = store::set_favorite(c.db(), &uid, &b.all_ids(), on)?;
            Ok(ok(json!({ "changed": n, "favorite": on })))
        }),
        "rotate" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let b: IdsBody = json_body(req).await?;
            let id = b.id.ok_or_else(|| AppError::BadRequest("id required".into()))?;
            let r = ops::rotate(c.db(), &uid, &home, id, b.turns.unwrap_or(1)).await?;
            Ok(ok(json!({ "result": r, "item": store::item_json(c.db(), &uid, &home, id)? })))
        }),
        "trash" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let b: IdsBody = json_body(req).await?;
            let n = ops::trash(c.db(), &uid, &home, &b.all_ids())?;
            Ok(ok(json!({ "trashed": n })))
        }),
        "restore" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let b: IdsBody = json_body(req).await?;
            let restored = ops::restore(c.db(), &uid, &home, &b.all_ids())?;
            Ok(ok(json!({ "restored": restored.len(), "paths": restored })))
        }),
        "delete" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let b: IdsBody = json_body(req).await?;
            let n = ops::delete_forever(c.db(), &uid, &home, &b.all_ids())?;
            Ok(ok(json!({ "deleted": n })))
        }),
        "empty_trash" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let n = ops::empty_trash(c.db(), &uid, &home)?;
            Ok(ok(json!({ "deleted": n })))
        }),
        "places" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            Ok(ok(store::places(c.db(), &uid)?))
        }),
        "cameras" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            Ok(ok(json!({ "cameras": store::cameras(c.db(), &uid)? })))
        }),
        "albums" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            Ok(ok(json!({ "albums": store::albums(c.db(), &uid)? })))
        }),
        "album_create" => route!(ctx, |c, req| {
            #[derive(Deserialize, Default)]
            #[serde(default)]
            struct B { name: String, ids: Json }
            let uid = user_id(&req)?;
            let b: B = json_body(req).await?;
            let db = c.db();
            let id = store::create_album(db, &uid, &b.name)?;
            let added = store::album_add(db, &uid, id, &ids_of(&b.ids))?;
            Ok(ok(json!({ "album_id": id, "added": added })))
        }),
        "album_update" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let id = path_id(&req)?;
            let b: Json = json_body(req).await?;
            let db = c.db();
            if let Some(name) = b.get("name").and_then(|n| n.as_str()) {
                store::rename_album(db, &uid, id, name)?;
            }
            if let Some(cover) = b.get("cover_id") {
                store::set_cover(db, &uid, id, cover.as_i64())?;
            }
            Ok(ok(json!({ "album_id": id })))
        }),
        "album_delete" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let id = path_id(&req)?;
            store::delete_album(c.db(), &uid, id)?;
            Ok(ok(json!({ "album_id": id, "deleted": true })))
        }),
        "album_add" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let id = path_id(&req)?;
            let b: IdsBody = json_body(req).await?;
            let n = store::album_add(c.db(), &uid, id, &b.all_ids())?;
            Ok(ok(json!({ "album_id": id, "added": n })))
        }),
        "album_remove" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let id = path_id(&req)?;
            let b: IdsBody = json_body(req).await?;
            let n = store::album_remove(c.db(), &uid, id, &b.all_ids())?;
            Ok(ok(json!({ "album_id": id, "removed": n })))
        }),
        "export" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let b: IdsBody = json_body(req).await?;
            let ids = b.all_ids();
            if ids.is_empty() {
                return Err(AppError::BadRequest("ids required".into()));
            }
            let f = Filter { ids: Some(ids.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",")), ..Default::default() };
            let items = store::list_full(c.db(), &uid, &home, &f, 5000)?;
            if let Some(folder) = b.folder.as_deref().filter(|s| !s.trim().is_empty()) {
                let (shown, n) = ops::export_to_folder(&home, &items, folder)?;
                return Ok(ok(json!({ "folder": shown, "copied": n })));
            }
            let zip = tokio::task::spawn_blocking(move || ops::export_zip(&items))
                .await
                .map_err(|e| AppError::Internal(e.to_string()))??;
            Response::builder()
                .header(CONTENT_TYPE, "application/zip")
                .header(axum::http::header::CONTENT_DISPOSITION, stream::attachment("Photos.zip"))
                .body(axum::body::Body::from(zip))
                .map_err(|e| AppError::Internal(e.to_string()))
        }),
        // Everything else is the editor's (`image_*` tags).
        _ => return crate::editor::routes::handle(ctx, tag),
    })
}
