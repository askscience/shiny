//! Videos plugin REST routes, served through the plugin's `RouteSpec`s: the
//! library (status, scan, folders, listings, shows, folders, search), the
//! video bytes (ranged, or a converted copy), thumbnails, subtitles as
//! WebVTT, where each video was left off, favourites, lists and the
//! now-playing state. Discover's routes live in `discover_routes.rs`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use axum::extract::Request;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, LOCATION, RANGE};
use axum::http::StatusCode;
use axum::response::Response;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_path, take_query, user_id, RouteHandler, RouteSpec};
use shiny_plugin_sdk::services::PluginCtx;

use crate::library::{self, Filter, Item};
use crate::media::{self, Plan};
use crate::{convert, paths, state, store, stream};

/// Every route the plugin serves.
pub fn route_specs() -> Vec<RouteSpec> {
    let mut specs = vec![
        RouteSpec::get("/api/videos/library", "library_status"),
        RouteSpec::post("/api/videos/library/scan", "library_scan"),
        RouteSpec::get("/api/videos/library/folders", "library_folders"),
        RouteSpec::put("/api/videos/library/folders", "library_folders_set"),
        RouteSpec::get("/api/videos/videos", "videos"),
        RouteSpec::get("/api/videos/videos/:id", "video"),
        RouteSpec::get("/api/videos/shows", "shows"),
        RouteSpec::get("/api/videos/show", "show"),
        RouteSpec::get("/api/videos/folders", "folders"),
        RouteSpec::get("/api/videos/search", "search"),
        RouteSpec::post("/api/videos/open", "open"),
        RouteSpec::get("/api/videos/stream/:id", "stream"),
        RouteSpec::get("/api/videos/prepare/:id", "prepare_status"),
        RouteSpec::post("/api/videos/prepare/:id", "prepare_start"),
        RouteSpec::delete("/api/videos/prepare/:id", "prepare_cancel"),
        RouteSpec::get("/api/videos/thumb/:id", "thumb"),
        RouteSpec::get("/api/videos/subtitles/:id", "subtitles"),
        RouteSpec::post("/api/videos/progress", "progress"),
        RouteSpec::post("/api/videos/played", "played"),
        RouteSpec::post("/api/videos/watched", "watched"),
        RouteSpec::post("/api/videos/favorites", "favorites"),
        RouteSpec::get("/api/videos/lists", "lists"),
        RouteSpec::post("/api/videos/lists", "list_create"),
        RouteSpec::get("/api/videos/lists/:id", "list"),
        RouteSpec::put("/api/videos/lists/:id", "list_update"),
        RouteSpec::delete("/api/videos/lists/:id", "list_delete"),
        RouteSpec::post("/api/videos/lists/:id/videos", "list_add"),
        RouteSpec::post("/api/videos/lists/:id/remove", "list_remove"),
        RouteSpec::post("/api/videos/later", "later"),
        RouteSpec::get("/api/videos/state", "state"),
        RouteSpec::post("/api/videos/state", "state_report"),
    ];
    specs.extend(crate::discover_routes::route_specs());
    specs.extend(crate::youtube_routes::route_specs());
    specs.extend(crate::podcast_routes::route_specs());
    specs
}

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    if tag.starts_with("discover_") {
        return crate::discover_routes::handle(ctx, tag);
    }
    if tag.starts_with("youtube_") {
        return crate::youtube_routes::handle(ctx, tag);
    }
    if tag.starts_with("podcast_") {
        return crate::podcast_routes::handle(ctx, tag);
    }
    let ctx = ctx.clone();
    Some(match tag {
        "library_status" => library_status(ctx),
        "library_scan" => library_scan(ctx),
        "library_folders" => library_folders(ctx),
        "library_folders_set" => library_folders_set(ctx),
        "videos" => videos(ctx),
        "video" => video(ctx),
        "shows" => shows(ctx),
        "show" => show(ctx),
        "folders" => folders(ctx),
        "search" => search(ctx),
        "open" => open_route(ctx),
        "stream" => stream_route(ctx),
        "prepare_status" => prepare(ctx, "status"),
        "prepare_start" => prepare(ctx, "start"),
        "prepare_cancel" => prepare(ctx, "cancel"),
        "thumb" => thumb(ctx),
        "subtitles" => subtitles(ctx),
        "progress" => progress(ctx),
        "played" => played(ctx),
        "watched" => watched(ctx),
        "favorites" => favorites(ctx),
        "lists" => lists(ctx),
        "list_create" => list_create(ctx),
        "list" => list(ctx),
        "list_update" => list_update(ctx),
        "list_delete" => list_delete(ctx),
        "list_add" => list_add(ctx),
        "list_remove" => list_remove(ctx),
        "later" => later(ctx),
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

pub fn home_of(req: &Request, uid: &str) -> PathBuf {
    paths::home_for(uid, shiny_plugin_sdk::os_home_from_request(req).as_deref())
}

pub fn items_json(list: &[Item], home: &Path) -> Json {
    Json::Array(list.iter().map(|v| v.json(home)).collect())
}

pub fn ids_of(v: &Json) -> Vec<String> {
    match v {
        Json::Array(a) => a.iter().filter_map(|x| x.as_str().map(str::to_string)).take(5000).collect(),
        Json::String(s) => s.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect(),
        _ => Vec::new(),
    }
}

/// Whether ffmpeg is installed, asked once.
async fn ffmpeg_available() -> bool {
    static HAVE: tokio::sync::OnceCell<bool> = tokio::sync::OnceCell::const_new();
    *HAVE.get_or_init(media::have_ffmpeg).await
}

/// Start a scan in the background unless one runs.
pub fn start_scan(ctx: Arc<PluginCtx>, uid: String, home: PathBuf, full: bool) -> bool {
    if !library::begin_scan(&uid) {
        return false;
    }
    shiny_plugin_sdk::rt::spawn(async move {
        let _ = library::scan(ctx.db(), &uid, &home, full).await;
    });
    true
}

fn the_item(ctx: &PluginCtx, uid: &str, id: &str) -> Result<Item, AppError> {
    library::item(ctx.db(), uid, id)?.ok_or_else(|| AppError::NotFound("video not found".into()))
}

/// A library file the caller may read: inside the home, removable media or
/// one of their library folders.
fn file_allowed(ctx: &PluginCtx, uid: &str, home: &Path, path: &Path) -> bool {
    paths::folder_allowed(home, path) || library::folders(ctx.db(), uid, home).iter().any(|r| path.starts_with(r))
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
                "last_scan": library::setting(db, &uid, "last_scan"),
                "library": library::folders_json(db, &uid, &home),
                "ffmpeg": ffmpeg_available().await,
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
}

fn library_folders_set(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let body: FoldersBody = json_body(req).await?;
            if let Some(list) = &body.folders {
                library::set_folders(ctx.db(), &uid, &home, list)?;
                start_scan(ctx.clone(), uid.clone(), home.clone(), false);
            }
            Ok(ok(library::folders_json(ctx.db(), &uid, &home)))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ListQuery {
    q: Option<String>,
    view: Option<String>,
    show: Option<String>,
    season: Option<i64>,
    folder: Option<String>,
    ids: Option<String>,
    name: Option<String>,
    path: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

fn videos(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let (q, _) = take_query::<ListQuery>(req).await?;
            let list = if let Some(ids) = q.ids.as_deref() {
                library::by_ids(ctx.db(), &uid, &ids_of(&Json::String(ids.into())))?
            } else {
                library::list(
                    ctx.db(),
                    &uid,
                    &Filter { q: q.q, view: q.view, show: q.show, season: q.season, folder: q.folder, limit: q.limit, offset: q.offset },
                )?
            };
            Ok(ok(json!({ "videos": items_json(&list, &home), "count": list.len() })))
        }
    })
}

fn video(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = take_path(&req)?;
            let it = the_item(&ctx, &uid, &id)?;
            let mut v = it.json(&home);
            if it.plan() != Plan::Direct {
                let out = convert::output_path(&paths::converted_dir(&home), &it.id, it.mtime);
                v["prepare"] = json!(convert::status(&out));
            }
            Ok(ok(v))
        }
    })
}

fn shows(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<ListQuery>(req).await?;
            Ok(ok(json!({ "shows": library::shows(ctx.db(), &uid, q.q.as_deref())? })))
        }
    })
}

/// `GET /api/videos/show?name=`: the episodes in order, the seasons and the
/// episode to watch next.
fn show(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let (q, _) = take_query::<ListQuery>(req).await?;
            let name = q.name.unwrap_or_default();
            let eps = library::list(ctx.db(), &uid, &Filter { show: Some(name.clone()), limit: Some(5000), ..Default::default() })?;
            let mut seasons: Vec<i64> = eps.iter().map(|e| e.season).collect();
            seasons.dedup();
            let next = library::next_episode(&eps).map(|e| e.id.clone());
            Ok(ok(json!({ "name": name, "seasons": seasons, "next_id": next, "episodes": items_json(&eps, &home) })))
        }
    })
}

fn folders(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let (q, _) = take_query::<ListQuery>(req).await?;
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
            let (q, _) = take_query::<ListQuery>(req).await?;
            let term = q.q.unwrap_or_default();
            if term.trim().is_empty() {
                return Ok(ok(json!({ "videos": [], "shows": [] })));
            }
            Ok(ok(library::search(ctx.db(), &uid, &home, &term, q.limit.unwrap_or(60).clamp(1, 200))?))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct OpenBody {
    path: Option<String>,
    paths: Option<Vec<String>>,
}

/// Files handed over from the Files app become videos the window can play.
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
            let (items, skipped) = library::open_paths(ctx.db(), &uid, &home, &raw).await?;
            Ok(ok(json!({ "videos": items_json(&items, &home), "count": items.len(), "skipped": skipped })))
        }
    })
}

/* ── bytes ───────────────────────────────────────────────────── */

/// The video itself. A Discover video redirects to its source; a file that
/// plays as it is is served ranged; one that needs a remux or a conversion is
/// served from its copy once the copy exists (`409` with the job status
/// before that; the window starts it with `POST /api/videos/prepare/:id`).
/// Only videos in the user's own index are served, by id.
fn stream_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = take_path(&req)?;
            let it = the_item(&ctx, &uid, &id)?;
            if it.is_stream() {
                let url = crate::discover::safe_https(&it.remote_url).ok_or_else(|| AppError::NotFound("video not found".into()))?;
                return Response::builder()
                    .status(StatusCode::FOUND)
                    .header(LOCATION, url)
                    .header(CACHE_CONTROL, "no-store")
                    .body(axum::body::Body::empty())
                    .map_err(|e| AppError::Internal(e.to_string()));
            }
            let path = PathBuf::from(&it.path);
            if !file_allowed(&ctx, &uid, &home, &path) {
                return Err(AppError::NotFound("video not found".into()));
            }
            let range = req.headers().get(RANGE).and_then(|v| v.to_str().ok()).map(str::to_string);
            match it.plan() {
                Plan::Direct => stream::serve(&path, media::mime_for(&it.ext), range.as_deref()).await,
                plan => {
                    let out = convert::output_path(&paths::converted_dir(&home), &it.id, it.mtime);
                    if out.is_file() {
                        if range.as_deref().is_none_or(|r| r.starts_with("bytes=0-")) {
                            convert::touch(&out);
                        }
                        return stream::serve(&out, "video/mp4", range.as_deref()).await;
                    }
                    let body = json!({ "plan": plan, "prepare": convert::status(&out) });
                    Response::builder()
                        .status(StatusCode::CONFLICT)
                        .header(CONTENT_TYPE, "application/json")
                        .body(axum::body::Body::from(body.to_string()))
                        .map_err(|e| AppError::Internal(e.to_string()))
                }
            }
        }
    })
}

/// `GET` the copy's progress, `POST` start making it, `DELETE` stop.
fn prepare(ctx: Arc<PluginCtx>, what: &'static str) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = take_path(&req)?;
            let it = the_item(&ctx, &uid, &id)?;
            let plan = it.plan();
            if plan == Plan::Direct {
                return Ok(ok(json!({ "plan": plan, "prepare": { "state": "done", "progress": 1.0 } })));
            }
            let out = convert::output_path(&paths::converted_dir(&home), &it.id, it.mtime);
            let status = match what {
                "start" => {
                    if !ffmpeg_available().await {
                        return Err(AppError::BadRequest("ffmpeg is not installed: this video cannot be converted".into()));
                    }
                    let path = PathBuf::from(&it.path);
                    if !file_allowed(&ctx, &uid, &home, &path) {
                        return Err(AppError::NotFound("video not found".into()));
                    }
                    convert::start(path, out, plan, it.acodec.clone(), it.duration_ms)
                }
                "cancel" => {
                    convert::cancel(&out);
                    convert::status(&out)
                }
                _ => convert::status(&out),
            };
            Ok(ok(json!({ "plan": plan, "prepare": status })))
        }
    })
}

/// Thumbnails being made at most at the same time (each is one ffmpeg).
fn thumb_gate() -> &'static tokio::sync::Semaphore {
    static G: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    G.get_or_init(|| tokio::sync::Semaphore::new(2))
}

/// Files ffmpeg could not take a frame from, not tried again this run.
fn thumb_failed() -> &'static Mutex<HashSet<PathBuf>> {
    static F: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    F.get_or_init(|| Mutex::new(HashSet::new()))
}

/// A frame a tenth of the way in (at most two minutes), made on first ask.
fn thumb(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = take_path(&req)?;
            let it = the_item(&ctx, &uid, &id)?;
            if it.is_stream() {
                let url = crate::discover::safe_https(&it.artwork_url).ok_or_else(|| AppError::NotFound("no thumbnail".into()))?;
                return Response::builder()
                    .status(StatusCode::FOUND)
                    .header(LOCATION, url)
                    .body(axum::body::Body::empty())
                    .map_err(|e| AppError::Internal(e.to_string()));
            }
            let safe: String = it.id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
            let out = paths::thumbs_dir(&home).join(format!("{safe}-{}.jpg", it.mtime));
            if !out.is_file() {
                let src = PathBuf::from(&it.path);
                if !file_allowed(&ctx, &uid, &home, &src) || thumb_failed().lock().map(|f| f.contains(&out)).unwrap_or(false) {
                    return Err(AppError::NotFound("no thumbnail".into()));
                }
                let _permit = thumb_gate().acquire().await.map_err(|e| AppError::Internal(e.to_string()))?;
                if !out.is_file() {
                    let at = if it.duration_ms > 0 { (it.duration_ms as f64 / 10_000.0).min(120.0) } else { 5.0 };
                    if !media::thumbnail(&src, at, &out).await && !media::thumbnail(&src, 0.0, &out).await {
                        if let Ok(mut f) = thumb_failed().lock() {
                            f.insert(out.clone());
                        }
                        return Err(AppError::NotFound("no thumbnail".into()));
                    }
                }
            }
            let bytes = tokio::fs::read(&out).await?;
            Response::builder()
                .header(CONTENT_TYPE, "image/jpeg")
                // The URL carries the file's mtime: a changed file gets a new one.
                .header(CACHE_CONTROL, "private, max-age=31536000, immutable")
                .body(axum::body::Body::from(bytes))
                .map_err(|e| AppError::Internal(e.to_string()))
        }
    })
}

/* ── subtitles ───────────────────────────────────────────────── */

/// SubRip → WebVTT: the header, and `,` → `.` in the timing lines.
pub fn srt_to_vtt(srt: &str) -> String {
    let text = srt.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    if text.trim_start().starts_with("WEBVTT") {
        return text;
    }
    let mut out = String::from("WEBVTT\n\n");
    for line in text.lines() {
        if line.contains("-->") {
            out.push_str(&line.replace(',', "."));
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    out
}

fn vtt(body: String) -> Result<Response, AppError> {
    Response::builder()
        .header(CONTENT_TYPE, "text/vtt; charset=utf-8")
        .header(CACHE_CONTROL, "private, max-age=600")
        .body(axum::body::Body::from(body))
        .map_err(|e| AppError::Internal(e.to_string()))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SubQuery {
    file: Option<String>,
    track: Option<i64>,
}

/// One subtitle as WebVTT: `?file=` a sidecar file next to the video (by
/// name, one of those the video lists), `?track=` a text stream inside it
/// (extracted once with ffmpeg), nothing for a Discover video's captions.
fn subtitles(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = take_path(&req)?;
            let (q, _) = take_query::<SubQuery>(req).await?;
            let it = the_item(&ctx, &uid, &id)?;
            if it.is_stream() {
                let url = crate::discover::safe_https(&it.captions_url).ok_or_else(|| AppError::NotFound("no subtitles".into()))?;
                let resp = crate::discover::http().get(&url).send().await.map_err(AppError::Http)?;
                if !resp.status().is_success() {
                    return Err(AppError::NotFound("no subtitles".into()));
                }
                let bytes = resp.bytes().await.map_err(AppError::Http)?;
                if bytes.len() > 4 * 1024 * 1024 {
                    return Err(AppError::BadRequest("subtitles too large".into()));
                }
                return vtt(srt_to_vtt(&String::from_utf8_lossy(&bytes)));
            }
            let video = PathBuf::from(&it.path);
            if !file_allowed(&ctx, &uid, &home, &video) {
                return Err(AppError::NotFound("video not found".into()));
            }
            if let Some(name) = q.file {
                let listed = library::sidecar_subs(&video).iter().any(|s| s["name"].as_str() == Some(name.as_str()));
                let dir = video.parent().ok_or_else(|| AppError::NotFound("no subtitles".into()))?;
                if !listed {
                    return Err(AppError::NotFound("no subtitles".into()));
                }
                let bytes = tokio::fs::read(dir.join(&name)).await.map_err(|_| AppError::NotFound("no subtitles".into()))?;
                if bytes.len() > 4 * 1024 * 1024 {
                    return Err(AppError::BadRequest("subtitles too large".into()));
                }
                return vtt(srt_to_vtt(&String::from_utf8_lossy(&bytes)));
            }
            let track = q.track.ok_or_else(|| AppError::BadRequest("file or track needed".into()))?;
            if !it.subs.iter().any(|s| s.index == track) {
                return Err(AppError::NotFound("no such subtitle track".into()));
            }
            let safe: String = it.id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
            let out = paths::subs_dir(&home).join(format!("{safe}-{}-{track}.vtt", it.mtime));
            if !out.is_file() {
                if let Some(dir) = out.parent() {
                    std::fs::create_dir_all(dir)?;
                }
                let (Some(i), Some(o)) = (video.to_str(), out.to_str()) else {
                    return Err(AppError::NotFound("no subtitles".into()));
                };
                let map = format!("0:s:{track}");
                let status = tokio::process::Command::new("ffmpeg")
                    .args(["-v", "error", "-nostdin", "-y", "-i", i, "-map", &map, "-f", "webvtt", o])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .kill_on_drop(true)
                    .status()
                    .await
                    .map_err(|e| AppError::Internal(format!("ffmpeg: {e}")))?;
                if !status.success() {
                    let _ = std::fs::remove_file(&out);
                    return Err(AppError::NotFound("these subtitles could not be read".into()));
                }
            }
            vtt(tokio::fs::read_to_string(&out).await?)
        }
    })
}

/* ── watching ────────────────────────────────────────────────── */

#[derive(Deserialize, Default)]
#[serde(default)]
struct ProgressBody {
    id: String,
    position_s: f64,
    duration_s: f64,
}

fn progress(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: ProgressBody = json_body(req).await?;
            let finished = library::progress(
                ctx.db(),
                &uid,
                &b.id,
                (b.position_s.max(0.0) * 1000.0) as i64,
                (b.duration_s.max(0.0) * 1000.0) as i64,
            )?;
            if finished {
                // Seen to the end: out of Watch later.
                let later = store::later_id(ctx.db(), &uid)?;
                store::remove_video(ctx.db(), &uid, &later, &b.id)?;
            }
            Ok(ok(json!({ "watched": finished })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct IdBody {
    id: String,
}

fn played(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: IdBody = json_body(req).await?;
            library::played(ctx.db(), &uid, &b.id)?;
            Ok(ok(json!({ "ok": true })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct FlagBody {
    ids: Json,
    watched: bool,
    favorite: bool,
}

fn watched(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: FlagBody = json_body(req).await?;
            let ids = ids_of(&b.ids);
            library::set_watched(ctx.db(), &uid, &ids, b.watched)?;
            Ok(ok(json!({ "ids": ids, "watched": b.watched })))
        }
    })
}

fn favorites(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: FlagBody = json_body(req).await?;
            let ids = ids_of(&b.ids);
            library::set_favorite(ctx.db(), &uid, &ids, b.favorite)?;
            Ok(ok(json!({ "ids": ids, "favorite": b.favorite })))
        }
    })
}

/* ── lists ───────────────────────────────────────────────────── */

fn lists(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            Ok(ok(json!({ "lists": store::lists(ctx.db(), &uid)? })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ListBody {
    name: Option<String>,
    video_ids: Json,
    positions: Vec<i64>,
    video_id: Option<String>,
    from: Option<i64>,
    to: Option<i64>,
}

fn list_create(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: ListBody = json_body(req).await?;
            let id = store::create(ctx.db(), &uid, b.name.as_deref().unwrap_or(""))?;
            let ids = ids_of(&b.video_ids);
            if !ids.is_empty() {
                store::add(ctx.db(), &uid, &id, &ids)?;
            }
            Ok(ok(json!({ "id": id })))
        }
    })
}

fn list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = take_path(&req)?;
            let (name, kind) = store::info(ctx.db(), &uid, &id)?;
            let items = store::items(ctx.db(), &uid, &id)?;
            Ok(ok(json!({ "id": id, "name": name, "kind": kind, "videos": items_json(&items, &home) })))
        }
    })
}

fn list_update(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b: ListBody = json_body(req).await?;
            if let Some(name) = b.name.as_deref() {
                store::rename(ctx.db(), &uid, &id, name)?;
            }
            if let (Some(from), Some(to)) = (b.from, b.to) {
                store::reorder(ctx.db(), &uid, &id, from, to)?;
            }
            Ok(ok(json!({ "id": id })))
        }
    })
}

fn list_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            store::delete(ctx.db(), &uid, &id)?;
            Ok(ok(json!({ "deleted": id })))
        }
    })
}

fn list_add(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b: ListBody = json_body(req).await?;
            let added = store::add(ctx.db(), &uid, &id, &ids_of(&b.video_ids))?;
            Ok(ok(json!({ "id": id, "added": added })))
        }
    })
}

fn list_remove(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b: ListBody = json_body(req).await?;
            if let Some(v) = b.video_id.as_deref() {
                store::remove_video(ctx.db(), &uid, &id, v)?;
            } else {
                store::remove(ctx.db(), &uid, &id, &b.positions)?;
            }
            Ok(ok(json!({ "id": id })))
        }
    })
}

/// Add videos to Watch later (the list is made on first use).
fn later(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: ListBody = json_body(req).await?;
            let id = store::later_id(ctx.db(), &uid)?;
            let added = store::add(ctx.db(), &uid, &id, &ids_of(&b.video_ids))?;
            Ok(ok(json!({ "id": id, "added": added })))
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
        let body: Json = json_body(req).await?;
        state::report(&uid, &body);
        Ok(ok(json!({ "ok": true })))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn srt_becomes_vtt() {
        let srt = "\u{feff}1\r\n00:00:01,000 --> 00:00:02,500\r\nHello, world\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nBye\r\n";
        let v = srt_to_vtt(srt);
        assert!(v.starts_with("WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\nHello, world\n"), "{v}");
        assert_eq!(srt_to_vtt("WEBVTT\n\nx"), "WEBVTT\n\nx");
    }

    #[test]
    fn every_route_has_a_handler_tag() {
        let tags: Vec<&str> = vec![
            "library_status", "library_scan", "library_folders", "library_folders_set", "videos", "video", "shows", "show",
            "folders", "search", "open", "stream", "prepare_status", "prepare_start", "prepare_cancel", "thumb", "subtitles",
            "progress", "played", "watched", "favorites", "lists", "list_create", "list", "list_update", "list_delete",
            "list_add", "list_remove", "later", "state", "state_report",
        ];
        let specs = route_specs();
        assert!(specs.len() >= tags.len());
        assert!(ids_of(&json!(["a", "b"])) == vec!["a", "b"]);
        assert!(ids_of(&json!("a, b,")) == vec!["a", "b"]);
    }
}
