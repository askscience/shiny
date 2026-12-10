//! HTTP routes for scanning. A scan runs in the background (a page can take
//! a minute); the window starts it, then reads `GET /api/scanprint/scan`
//! until it is done. One scan at a time per user; it can be cancelled.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};

use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Notify;

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, os_home_from_request, take_path, take_query, user_id, RouteHandler};

use crate::pages::{self, Format, Pages};
use crate::sane::{self, ModeKind, ScanError, ScanOptions, SourceKind};

/// Preview resolution: enough to place a crop, quick on any scanner.
const PREVIEW_DPI: u32 = 75;

#[derive(Default)]
struct Session {
    /// `preview` or `scan` while one runs.
    busy: Option<&'static str>,
    cancel: Option<Arc<Notify>>,
    error: Option<ScanError>,
    /// Pages the last scan added (the window scrolls to them).
    added: usize,
}

static SESSIONS: LazyLock<Mutex<HashMap<String, Session>>> = LazyLock::new(Default::default);
/// The options last read per device, so a scan need not read them again.
static OPTIONS: LazyLock<Mutex<HashMap<String, ScanOptions>>> = LazyLock::new(Default::default);
/// Pages files are touched by one request at a time.
static FILES: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);

pub fn handle(tag: &str) -> Option<RouteHandler> {
    match tag {
        "scanners" => Some(scanners_route()),
        "scan_options" => Some(options_route()),
        "scan_state" => Some(state_route()),
        "scan_preview" => Some(start_route(true)),
        "scan_page" => Some(start_route(false)),
        "scan_cancel" => Some(cancel_route()),
        "scan_image" => Some(image_route()),
        "scan_remove" => Some(remove_route()),
        "scan_move" => Some(move_route()),
        "scan_clear" => Some(clear_route()),
        "scan_save" => Some(save_route()),
        _ => None,
    }
}

fn home(req: &axum::extract::Request) -> PathBuf {
    os_home_from_request(req)
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn refused(e: ScanError) -> Response {
    let status = if e == ScanError::Busy { StatusCode::CONFLICT } else { StatusCode::BAD_REQUEST };
    (status, axum::Json(json!({ "success": false, "error": e.message(), "data": { "reason": e.code() } }))).into_response()
}

async fn body<T: serde::de::DeserializeOwned>(req: axum::extract::Request) -> Result<T, AppError> {
    let bytes = axum::body::to_bytes(req.into_body(), 16 * 1024)
        .await
        .map_err(|e| AppError::BadRequest(format!("could not read body: {e}")))?;
    serde_json::from_slice(&bytes).map_err(|e| AppError::BadRequest(format!("invalid body: {e}")))
}

fn internal(e: impl ToString) -> AppError {
    AppError::Internal(e.to_string())
}

/// `Documents/Scans` as the user reads it: relative to home.
fn folder_label(home: &std::path::Path) -> String {
    let dir = pages::scans_dir(home);
    dir.strip_prefix(home).map(|p| p.display().to_string()).unwrap_or_else(|_| dir.display().to_string())
}

/// The scan state the window draws.
fn state(user: &str, home: &std::path::Path) -> Result<Value, AppError> {
    let pages = Pages::open(home, user).map_err(internal)?;
    let s = SESSIONS.lock().unwrap();
    let session = s.get(user);
    Ok(json!({
        "busy": session.and_then(|s| s.busy),
        "error": session.and_then(|s| s.error).map(|e| json!({ "reason": e.code(), "message": e.message() })),
        "added": session.map(|s| s.added).unwrap_or(0),
        "preview": pages.preview(),
        "pages": pages.list(),
        "folder": folder_label(home),
    }))
}

/// GET /api/scanprint/scanners — `{scanners: [{device, label, kind}]}`.
/// Network scanners take a few seconds to answer.
fn scanners_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        user_id(&req)?;
        match sane::list().await {
            Ok(list) => {
                let labels = sane::distinct_labels(&list);
                Ok(ok(json!({
                    "available": true,
                    "scanners": list.iter().zip(labels).map(|(s, label)| json!({ "device": s.device, "label": label, "kind": s.kind })).collect::<Vec<_>>(),
                })))
            }
            Err(ScanError::Missing) => Ok(ok(json!({ "available": false, "scanners": [] }))),
            Err(e) => Ok(refused(e)),
        }
    })
}

#[derive(Deserialize)]
struct DeviceQuery {
    device: String,
}

async fn device_options(device: &str) -> Result<ScanOptions, ScanError> {
    if let Some(o) = OPTIONS.lock().unwrap().get(device) {
        return Ok(o.clone());
    }
    let o = sane::options(device).await?;
    OPTIONS.lock().unwrap().insert(device.to_string(), o.clone());
    Ok(o)
}

/// GET /api/scanprint/scan/options?device= — modes, sources, resolutions
/// and the bed size.
fn options_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        user_id(&req)?;
        let (q, _) = take_query::<DeviceQuery>(req).await?;
        if !sane::valid_device(&q.device) {
            return Ok(refused(ScanError::Invalid));
        }
        // Asked again (the window opened anew), read the scanner again.
        OPTIONS.lock().unwrap().remove(&q.device);
        match device_options(&q.device).await {
            Ok(o) => Ok(ok(json!({ "options": o }))),
            Err(e) => Ok(refused(e)),
        }
    })
}

/// GET /api/scanprint/scan — `{busy, error, added, preview, pages, folder}`.
fn state_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        let user = user_id(&req)?;
        let home = home(&req);
        Ok(ok(state(&user, &home)?))
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ScanBody {
    device: String,
    /// Kinds, as `GET …/scan/options` names them.
    mode: Option<ModeKind>,
    source: Option<SourceKind>,
    resolution: Option<u32>,
    /// `[x, y, w, h]`, fractions of the bed (the preview).
    area: Option<[f64; 4]>,
}

/// POST /api/scanprint/scan/preview and /api/scanprint/scan/page — start a
/// preview (the whole bed, low resolution) or a scan (one page from the
/// glass, every page from a feeder). Answers the state, `busy` set.
fn start_route(preview: bool) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        let user = user_id(&req)?;
        let home = home(&req);
        let b: ScanBody = body(req).await?;
        if !sane::valid_device(&b.device) {
            return Ok(refused(ScanError::Invalid));
        }
        let opts = match device_options(&b.device).await {
            Ok(o) => o,
            Err(e) => return Ok(refused(e)),
        };
        let pick_mode = |kind: Option<ModeKind>| {
            let want = kind.unwrap_or(ModeKind::Color);
            opts.modes.iter().find(|c| c.kind == want).or_else(|| opts.modes.first()).map(|c| (c.value.clone(), c.kind))
        };
        let (mode, kind) = match pick_mode(if preview { Some(ModeKind::Color) } else { b.mode }) {
            Some((v, k)) => (Some(v), k),
            None => (None, b.mode.unwrap_or(ModeKind::Color)),
        };
        let source = b.source.and_then(|k| opts.sources.iter().find(|c| c.kind == k)).or_else(|| opts.sources.first());
        let feeder = source.map(|c| c.kind != SourceKind::Flatbed).unwrap_or(false);
        let resolution = if preview {
            opts.resolutions.iter().copied().find(|d| *d >= PREVIEW_DPI).or_else(|| opts.resolutions.last().copied()).unwrap_or(0)
        } else {
            b.resolution.filter(|r| opts.resolutions.is_empty() || opts.resolutions.contains(r)).unwrap_or(opts.resolution)
        };
        let request = sane::Request {
            device: b.device.clone(),
            // A preview is of the glass: a feeder would pull a page through.
            source: if preview { opts.sources.iter().find(|c| c.kind == SourceKind::Flatbed).map(|c| c.value.clone()) } else { source.map(|c| c.value.clone()) },
            mode,
            resolution,
            area: if preview || feeder { None } else { b.area },
            batch: !preview && feeder,
        };
        if preview && !opts.sources.is_empty() && request.source.is_none() {
            // Only a feeder: nothing to preview.
            return Ok(refused(ScanError::Invalid));
        }

        let cancel = Arc::new(Notify::new());
        {
            let mut s = SESSIONS.lock().unwrap();
            let session = s.entry(user.clone()).or_default();
            if session.busy.is_some() {
                return Ok(refused(ScanError::Busy));
            }
            session.busy = Some(if preview { "preview" } else { "scan" });
            session.cancel = Some(cancel.clone());
            session.error = None;
            session.added = 0;
        }
        let (u, h) = (user.clone(), home.clone());
        tokio::spawn(async move {
            let outcome = run_scan(&u, &h, &request, &opts, preview, kind, &cancel).await;
            let mut s = SESSIONS.lock().unwrap();
            let session = s.entry(u).or_default();
            session.busy = None;
            session.cancel = None;
            match outcome {
                Ok(added) => session.added = added,
                Err(ScanError::Cancelled) => {}
                Err(e) => session.error = Some(e),
            }
        });
        Ok(ok(state(&user, &home)?))
    })
}

async fn run_scan(
    user: &str,
    home: &std::path::Path,
    req: &sane::Request,
    opts: &ScanOptions,
    preview: bool,
    kind: ModeKind,
    cancel: &Notify,
) -> Result<usize, ScanError> {
    let work = {
        let _g = FILES.lock().await;
        Pages::open(home, user).and_then(|p| p.work_dir()).map_err(|_| ScanError::Failed)?
    };
    let files = sane::scan(req, opts, &work, cancel).await?;
    let _g = FILES.lock().await;
    let mut pages = Pages::open(home, user).map_err(|_| ScanError::Failed)?;
    let r = if preview {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        pages.set_preview(&files[0], &req.device, stamp).map(|_| 0)
    } else {
        pages.add(&files, req.resolution, kind).map(|v| v.len())
    };
    let _ = std::fs::remove_dir_all(&work);
    r.map_err(|_| ScanError::Failed)
}

/// POST /api/scanprint/scan/cancel — stop the running scan.
fn cancel_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        let user = user_id(&req)?;
        let home = home(&req);
        if let Some(c) = SESSIONS.lock().unwrap().get(&user).and_then(|s| s.cancel.clone()) {
            c.notify_one();
        }
        Ok(ok(state(&user, &home)?))
    })
}

/// GET /api/scanprint/scan/image/:name — `preview`, a page's thumbnail
/// (`p-3`) or the page itself (`p-3-full`).
fn image_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        let user = user_id(&req)?;
        let name = take_path(&req)?;
        if !pages::valid_name(&name) {
            return Err(AppError::NotFound("no such image".into()));
        }
        let home = home(&req);
        let pages = Pages::open(&home, &user).map_err(internal)?;
        let (path, mime) = pages.image_path(&name).ok_or_else(|| AppError::NotFound("no such image".into()))?;
        let bytes = tokio::fs::read(&path).await.map_err(|_| AppError::NotFound("no such image".into()))?;
        Response::builder()
            .header(CONTENT_TYPE, mime)
            .header(CACHE_CONTROL, "private, no-cache")
            .header("x-content-type-options", "nosniff")
            .body(axum::body::Body::from(bytes))
            .map_err(internal)
    })
}

/// DELETE /api/scanprint/scan/pages/:name
fn remove_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        let user = user_id(&req)?;
        let name = take_path(&req)?;
        let home = home(&req);
        let _g = FILES.lock().await;
        let mut pages = Pages::open(&home, &user).map_err(internal)?;
        if !pages.remove(&name) {
            return Err(AppError::NotFound("no such page".into()));
        }
        drop(pages);
        Ok(ok(state(&user, &home)?))
    })
}

#[derive(Deserialize)]
struct MoveBody {
    to: usize,
}

/// POST /api/scanprint/scan/pages/:name/move — `{to}`: the new position.
fn move_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        let user = user_id(&req)?;
        let name = take_path(&req)?;
        let home = home(&req);
        let b: MoveBody = body(req).await?;
        let _g = FILES.lock().await;
        let mut pages = Pages::open(&home, &user).map_err(internal)?;
        if !pages.move_to(&name, b.to) {
            return Err(AppError::NotFound("no such page".into()));
        }
        drop(pages);
        Ok(ok(state(&user, &home)?))
    })
}

/// DELETE /api/scanprint/scan/pages — forget every page.
fn clear_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        let user = user_id(&req)?;
        let home = home(&req);
        let _g = FILES.lock().await;
        Pages::open(&home, &user).map_err(internal)?.clear();
        Ok(ok(state(&user, &home)?))
    })
}

#[derive(Deserialize)]
struct SaveBody {
    format: Format,
    /// The file name without extension; "Scan <date> <time>" when empty.
    #[serde(default)]
    name: String,
    /// The local date and time for the default name, as the window has it.
    #[serde(default)]
    stamp: String,
}

/// POST /api/scanprint/scan/save — `{format, name?, stamp?}` → `{files,
/// folder}` (paths relative to home). The pages are forgotten once saved.
fn save_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        let user = user_id(&req)?;
        let home = home(&req);
        let b: SaveBody = body(req).await?;
        let stamp: String = b.stamp.chars().filter(|c| c.is_ascii_digit() || *c == '-' || *c == ' ').take(19).collect();
        let base = pages::clean_base(&b.name).unwrap_or_else(|| {
            let s = stamp.trim();
            if s.is_empty() { "Scan".to_string() } else { format!("Scan {s}") }
        });
        let _g = FILES.lock().await;
        let mut pages = Pages::open(&home, &user).map_err(internal)?;
        let folder = pages::scans_dir(&home);
        let (h, f) = (home.clone(), folder.clone());
        let made = {
            let snapshot = Pages::open(&home, &user).map_err(internal)?;
            tokio::task::spawn_blocking(move || snapshot.save(&f, &base, b.format))
                .await
                .map_err(internal)?
                .map_err(AppError::BadRequest)?
        };
        pages.clear();
        let rel = |p: &PathBuf| p.strip_prefix(&h).map(|r| r.display().to_string()).unwrap_or_else(|_| p.display().to_string());
        Ok(ok(json!({
            "files": made.iter().map(rel).collect::<Vec<_>>(),
            "folder": rel(&folder),
        })))
    })
}

/// What [`scan_now`] made: the files, relative to home, and the scanner used.
pub struct Scanned {
    pub files: Vec<String>,
    pub scanner: String,
}

/// Scan and save in one go, for the assistant: the scanner named (by its
/// device or a part of its name) or the first one, the whole glass or every
/// page in the feeder, saved into Documents/Scans. The window's unsaved pages
/// are left alone; while it runs the window shows the scanner busy.
#[allow(clippy::too_many_arguments)]
pub async fn scan_now(
    user: &str,
    home: &std::path::Path,
    scanner: Option<&str>,
    mode: Option<ModeKind>,
    source: Option<SourceKind>,
    resolution: Option<u32>,
    format: Format,
    name: Option<&str>,
    stamp: &str,
) -> Result<Scanned, ScanError> {
    let list = sane::list().await?;
    let labels = sane::distinct_labels(&list);
    let want = scanner.map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
    let pick = match &want {
        Some(w) => list
            .iter()
            .zip(&labels)
            .find(|(s, l)| s.device.to_lowercase() == *w || l.to_lowercase() == *w)
            .or_else(|| list.iter().zip(&labels).find(|(_, l)| l.to_lowercase().contains(w.as_str()))),
        None => list.iter().zip(&labels).next(),
    };
    let (device, label) = pick.map(|(s, l)| (s.device.clone(), l.clone())).ok_or(ScanError::NoScanner)?;
    let opts = device_options(&device).await?;
    let mode_choice = {
        let want = mode.unwrap_or(ModeKind::Color);
        opts.modes.iter().find(|c| c.kind == want).or_else(|| opts.modes.first()).cloned()
    };
    let src = source.and_then(|k| opts.sources.iter().find(|c| c.kind == k)).or_else(|| opts.sources.first()).cloned();
    let feeder = src.as_ref().map(|c| c.kind != SourceKind::Flatbed).unwrap_or(false);
    let resolution = resolution.filter(|r| opts.resolutions.is_empty() || opts.resolutions.contains(r)).unwrap_or(opts.resolution);
    let request = sane::Request {
        device,
        source: src.map(|c| c.value),
        mode: mode_choice.as_ref().map(|c| c.value.clone()),
        resolution,
        area: None,
        batch: feeder,
    };
    let kind = mode_choice.map(|c| c.kind).unwrap_or(ModeKind::Color);

    let cancel = Arc::new(Notify::new());
    {
        let mut s = SESSIONS.lock().unwrap();
        let session = s.entry(user.to_string()).or_default();
        if session.busy.is_some() {
            return Err(ScanError::Busy);
        }
        session.busy = Some("scan");
        session.cancel = Some(cancel.clone());
        session.error = None;
    }
    let outcome = async {
        let work = Pages::open(home, user).map_err(|_| ScanError::Failed)?.dir().join("assistant");
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).map_err(|_| ScanError::Failed)?;
        let made = sane::scan(&request, &opts, &work, &cancel).await;
        let saved = made.and_then(|files| {
            let pages: Vec<(PathBuf, pages::Page)> = files
                .into_iter()
                .enumerate()
                .map(|(i, f)| {
                    let (w, h) = image::image_dimensions(&f).unwrap_or((0, 0));
                    let page = pages::Page { name: format!("a-{i}"), width: w, height: h, dpi: request.resolution, mode: kind };
                    (f, page)
                })
                .collect();
            let stamp: String = stamp.chars().filter(|c| c.is_ascii_digit() || *c == '-' || *c == ' ').take(19).collect();
            let base = name.and_then(pages::clean_base).unwrap_or_else(|| {
                if stamp.trim().is_empty() { "Scan".to_string() } else { format!("Scan {}", stamp.trim()) }
            });
            pages::write(&pages, &pages::scans_dir(home), &base, format).map_err(|_| ScanError::Failed)
        });
        let _ = std::fs::remove_dir_all(&work);
        saved
    }
    .await;
    {
        let mut s = SESSIONS.lock().unwrap();
        let session = s.entry(user.to_string()).or_default();
        session.busy = None;
        session.cancel = None;
    }
    let files = outcome?;
    let rel = |p: &PathBuf| p.strip_prefix(home).map(|r| r.display().to_string()).unwrap_or_else(|_| p.display().to_string());
    Ok(Scanned { files: files.iter().map(rel).collect(), scanner: label })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Needs SANE's test backend alone:
    /// `SANE_CONFIG_DIR=/tmp/sanetest cargo test -p shiny-scanprint-plugin -- --ignored scan_now`
    /// (see docs/scan.md). Never run against real scanners.
    #[tokio::test]
    #[ignore]
    async fn scan_now_saves_a_pdf() {
        assert!(std::env::var("SANE_CONFIG_DIR").is_ok(), "point SANE_CONFIG_DIR at a test-only config");
        let home = std::env::temp_dir().join(format!("scanprint-scan-now-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let s = scan_now("u1", &home, None, Some(ModeKind::Gray), None, Some(75), Format::Pdf, Some("Letter"), "").await.unwrap();
        assert_eq!(s.files, ["Documents/Scans/Letter.pdf"]);
        assert!(std::fs::read(home.join("Documents/Scans/Letter.pdf")).unwrap().starts_with(b"%PDF"));
        let busy = SESSIONS.lock().unwrap().get("u1").and_then(|s| s.busy);
        assert!(busy.is_none());
        let _ = std::fs::remove_dir_all(home);
    }
}
