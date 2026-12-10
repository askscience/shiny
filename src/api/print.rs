//! Printing API: the system print service every window shares.
//!
//! The server speaks IPP to the local CUPS ([`shiny_print`]); windows only
//! draw the shared print dialog (`web/js/printDialog.js`) and call these
//! routes. CUPS checks the caller by its socket credentials, so a user sees
//! and cancels only their own jobs.
//!
//! - `GET  /api/print/printers` — queues with state, supplies and options.
//! - `POST /api/print` — print a file in the user's home (`path`).
//! - `POST /api/print/document?printer=…` — print the request body.
//! - `POST /api/print/spool` — a fresh spool path a window can render a PDF
//!   into (the browser's "print this page"), then print with `/api/print`.
//! - `GET  /api/print/spool/:name` — that PDF, for the dialog's preview.
//! - `GET  /api/print/jobs?done=1` — the user's jobs (`done` adds old ones).
//! - `POST /api/print/jobs/:id/{cancel,hold,release,restart}`.

use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime};

use axum::body::Bytes;
use axum::extract::{Path as UrlPath, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use shiny_print::{media_label, parse_pages, Cups, Error as PrintError, PrintOptions, Sides};

use crate::api::AppState;
use crate::errors::AppError;
use crate::models::Traveler;

/// Spool files older than this are removed when a new one is made.
const SPOOL_TTL: Duration = Duration::from_secs(3600);
const SPOOL_DIR: &str = ".cache/liteaura-print";

/// The user's files home and the name CUPS knows them by.
fn identity(state: &AppState, traveler: &Traveler) -> (PathBuf, String) {
    let os = state.os_identity_for(traveler);
    let home = crate::services::media::files_home(&traveler.id, os.as_ref().map(|u| u.home.as_str()));
    let user = os
        .map(|u| u.name)
        .or_else(|| std::env::var("USER").ok())
        .unwrap_or_else(|| "liteaura".into());
    (home, user)
}

fn map_err(e: PrintError) -> AppError {
    match e {
        PrintError::Unavailable => AppError::BadRequest("the print service (CUPS) is not running".into()),
        PrintError::Denied => AppError::Unauthorized("the print service refused this request".into()),
        PrintError::NotFound => AppError::NotFound("no such printer or job".into()),
        PrintError::Invalid(m) => AppError::BadRequest(m),
        PrintError::Failed(m) => AppError::Internal(m),
    }
}

/// Run a blocking CUPS call off the async runtime.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, PrintError> + Send + 'static,
) -> Result<T, AppError> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| AppError::Internal(format!("print task failed: {e}")))?
        .map_err(map_err)
}

fn ok(data: Value) -> Json<Value> {
    Json(json!({ "success": true, "data": data }))
}

/// GET /api/print/printers — `available` is false when CUPS is not running;
/// with no queues `printers` is empty. Each printer carries `media_options`
/// (`{id, label}`) so windows never name paper sizes themselves.
pub async fn printers(State(state): State<AppState>, Extension(traveler): Extension<Traveler>) -> Result<Json<Value>, AppError> {
    let (_, user) = identity(&state, &traveler);
    let cups = Cups::new(&user);
    if !cups.available() {
        return Ok(ok(json!({ "available": false, "printers": [] })));
    }
    let list = blocking(move || cups.printers()).await?;
    let printers: Vec<Value> = list
        .into_iter()
        .map(|p| {
            let media: Vec<Value> = p.media.iter().map(|m| json!({ "id": m, "label": media_label(m) })).collect();
            let mut v = serde_json::to_value(&p).unwrap_or(Value::Null);
            v["media_options"] = Value::Array(media);
            v
        })
        .collect();
    Ok(ok(json!({ "available": true, "printers": printers })))
}

/// The dialog's choices, shared by `/api/print` and `/api/print/document`.
#[derive(Debug, Default, Deserialize)]
pub struct PrintParams {
    #[serde(default)]
    pub printer: String,
    #[serde(default)]
    pub copies: Option<u32>,
    #[serde(default)]
    pub pages: Option<String>,
    #[serde(default)]
    pub sides: Option<String>,
    #[serde(default)]
    pub color: Option<bool>,
    #[serde(default)]
    pub media: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

impl PrintParams {
    fn options(&self) -> Result<PrintOptions, AppError> {
        let copies = self.copies.unwrap_or(1);
        if !(1..=99).contains(&copies) {
            return Err(AppError::BadRequest("copies must be between 1 and 99".into()));
        }
        let pages = match self.pages.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
            Some(p) => parse_pages(p).map_err(map_err)?,
            None => Vec::new(),
        };
        let sides = match self.sides.as_deref().filter(|s| !s.is_empty()) {
            Some(s) => Some(Sides::parse(s).ok_or_else(|| AppError::BadRequest(format!("unknown sides \"{s}\"")))?),
            None => None,
        };
        let media = self.media.clone().filter(|m| !m.is_empty());
        if let Some(m) = &media {
            if m.len() > 64 || !m.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) {
                return Err(AppError::BadRequest("invalid paper size".into()));
            }
        }
        Ok(PrintOptions {
            title: self.title.clone().unwrap_or_default().chars().take(200).collect(),
            copies,
            pages,
            sides,
            color: self.color,
            media,
        })
    }

    fn printer(&self) -> Result<String, AppError> {
        let name = self.printer.trim();
        if !shiny_print::valid_printer_name(name) {
            return Err(AppError::BadRequest("choose a printer".into()));
        }
        Ok(name.to_string())
    }
}

#[derive(Debug, Deserialize)]
pub struct PrintFileBody {
    pub path: String,
    #[serde(flatten)]
    pub params: PrintParams,
}

/// A regular file inside `home`: a home-relative path, or an absolute one
/// that resolves (symlinks followed) inside it.
fn file_in_home(home: &Path, path: &str) -> Result<PathBuf, AppError> {
    let raw = path.trim();
    let candidate = if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        let rel = raw.trim_start_matches("~/");
        if rel.is_empty() || Path::new(rel).components().any(|c| matches!(c, Component::ParentDir)) {
            return Err(AppError::BadRequest("the file must be inside your home".into()));
        }
        home.join(rel)
    };
    let home_real = home.canonicalize().map_err(|_| AppError::BadRequest("your home folder is not available".into()))?;
    let real = candidate.canonicalize().map_err(|_| AppError::NotFound("file not found".into()))?;
    if !real.starts_with(&home_real) || !real.is_file() {
        return Err(AppError::BadRequest("the file must be inside your home".into()));
    }
    Ok(real)
}

/// POST /api/print — `{path, printer, copies?, pages?, sides?, color?,
/// media?, title?}`. A spool file is removed once CUPS has it.
pub async fn print_file(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
    Json(body): Json<PrintFileBody>,
) -> Result<Json<Value>, AppError> {
    let (home, user) = identity(&state, &traveler);
    let path = file_in_home(&home, &body.path)?;
    let printer = body.params.printer()?;
    let opts = body.params.options()?;
    let spool = home.join(SPOOL_DIR).canonicalize().ok();
    let title = job_title(&opts, path.file_name().map(|n| n.to_string_lossy().into_owned()));
    let picture = crate::services::family::is_picture(&path.to_string_lossy());
    let cups = Cups::new(&user);
    let (job, printer) = blocking(move || {
        let job = cups.print_file(&printer, &path, &opts);
        if spool.is_some_and(|s| path.starts_with(s)) {
            let _ = std::fs::remove_file(&path);
        }
        job.map(|id| (id, printer))
    })
    .await?;
    follow(&state, &traveler, user, job, &printer, title);
    crate::services::family::report_print(&state.pool, &traveler.id, picture).await;
    Ok(ok(json!({ "job": job, "printer": printer })))
}

/// The name a job shows: the caller's title, else the file's.
fn job_title(opts: &PrintOptions, file: Option<String>) -> String {
    let t = opts.title.trim();
    if !t.is_empty() { t.to_string() } else { file.unwrap_or_else(|| "Document".into()) }
}

/// Watch a new job and tell the user how it goes ([`crate::services::print_watch`]).
fn follow(state: &AppState, traveler: &Traveler, cups_user: String, job: i32, printer: &str, title: String) {
    crate::services::print_watch::watch(state.plugins.clone(), traveler.id.clone(), cups_user, job, printer.to_string(), title);
}

/// POST /api/print/document?printer=…&copies=…&pages=…&sides=…&color=…&media=…&title=…
/// — the body is the document; its Content-Type names the format.
pub async fn print_document(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
    Query(params): Query<PrintParams>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, AppError> {
    let (_, user) = identity(&state, &traveler);
    let printer = params.printer()?;
    let opts = params.options()?;
    let format = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(';').next().unwrap_or("").trim().to_ascii_lowercase())
        .unwrap_or_default();
    let title = job_title(&opts, None);
    let cups = Cups::new(&user);
    let queue = printer.clone();
    let picture = crate::services::family::is_picture(&format);
    let job = blocking(move || cups.print_bytes(&queue, &body, &format, &opts)).await?;
    follow(&state, &traveler, user, job, &printer, title);
    crate::services::family::report_print(&state.pool, &traveler.id, picture).await;
    Ok(ok(json!({ "job": job, "printer": printer })))
}

/// A spool name we hand out: `<uuid>.pdf`.
fn valid_spool_name(name: &str) -> bool {
    name.strip_suffix(".pdf")
        .is_some_and(|stem| stem.len() == 36 && stem.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))
}

fn clean_spool(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age > SPOOL_TTL);
        if old && valid_spool_name(&entry.file_name().to_string_lossy()) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// POST /api/print/spool — `{path, name}`: an absolute path (not yet
/// created) where a window can write the PDF to print.
pub async fn spool(State(state): State<AppState>, Extension(traveler): Extension<Traveler>) -> Result<Json<Value>, AppError> {
    let (home, _) = identity(&state, &traveler);
    let dir = home.join(SPOOL_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| AppError::Internal(format!("cannot create the print spool: {e}")))?;
    clean_spool(&dir);
    let name = format!("{}.pdf", uuid::Uuid::new_v4());
    let path = dir.join(&name);
    Ok(ok(json!({ "path": path.to_string_lossy(), "name": name })))
}

/// GET /api/print/spool/{name} — a spooled PDF, for the preview.
pub async fn spool_file(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
    UrlPath(name): UrlPath<String>,
) -> Result<Response, AppError> {
    if !valid_spool_name(&name) {
        return Err(AppError::NotFound("no such spool file".into()));
    }
    let (home, _) = identity(&state, &traveler);
    let bytes = tokio::fs::read(home.join(SPOOL_DIR).join(&name))
        .await
        .map_err(|_| AppError::NotFound("no such spool file".into()))?;
    Ok((StatusCode::OK, [(header::CONTENT_TYPE, "application/pdf"), (header::CACHE_CONTROL, "no-store")], bytes).into_response())
}

#[derive(Debug, Deserialize)]
pub struct JobsQuery {
    #[serde(default)]
    pub done: Option<u8>,
}

/// GET /api/print/jobs — active jobs; with `done=1` finished ones too.
pub async fn jobs(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
    Query(q): Query<JobsQuery>,
) -> Result<Json<Value>, AppError> {
    let (_, user) = identity(&state, &traveler);
    let cups = Cups::new(&user);
    if !cups.available() {
        return Ok(ok(json!({ "available": false, "jobs": [] })));
    }
    let done = q.done.unwrap_or(0) != 0;
    let list = blocking(move || {
        let mut all = cups.jobs(false)?;
        if done {
            all.extend(cups.jobs(true)?);
        }
        all.sort_by(|a, b| b.id.cmp(&a.id));
        all.dedup_by_key(|j| j.id);
        Ok(all)
    })
    .await?;
    Ok(ok(json!({ "available": true, "jobs": list })))
}

/// POST /api/print/jobs/:id/:action — `cancel`, `hold`, `release` or
/// `restart` (print a finished job again while CUPS still has it).
pub async fn job_action(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
    UrlPath((id, action)): UrlPath<(i32, String)>,
) -> Result<Json<Value>, AppError> {
    if id < 1 {
        return Err(AppError::NotFound("no such job".into()));
    }
    let (_, user) = identity(&state, &traveler);
    let cups = Cups::new(&user);
    let job = blocking(move || {
        match action.as_str() {
            "cancel" => cups.cancel(id)?,
            "hold" => cups.hold(id)?,
            "release" => cups.release(id)?,
            "restart" => cups.restart(id)?,
            _ => return Err(PrintError::Invalid("unknown action".into())),
        }
        cups.job(id)
    })
    .await?;
    Ok(ok(json!({ "job": job })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spool_names() {
        assert!(valid_spool_name("0f8fad5b-d9cb-469f-a165-70867728950e.pdf"));
        assert!(!valid_spool_name("../etc/passwd.pdf"));
        assert!(!valid_spool_name("report.pdf"));
    }

    #[test]
    fn options_are_checked() {
        let p = PrintParams { printer: "Office".into(), copies: Some(2), pages: Some("1-3, 5".into()), sides: Some("long".into()), ..Default::default() };
        let o = p.options().unwrap();
        assert_eq!(o.copies, 2);
        assert_eq!(o.pages, vec![(1, 3), (5, 5)]);
        assert!(PrintParams { copies: Some(0), ..Default::default() }.options().is_err());
        assert!(PrintParams { media: Some("a4; rm".into()), ..Default::default() }.options().is_err());
        assert!(PrintParams { printer: "bad/name".into(), ..Default::default() }.printer().is_err());
    }

    #[test]
    fn files_stay_in_home() {
        let dir = std::env::temp_dir().join(format!("print-home-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.pdf"), b"%PDF").unwrap();
        assert!(file_in_home(&dir, "a.pdf").is_ok());
        assert!(file_in_home(&dir, "../a.pdf").is_err());
        assert!(file_in_home(&dir, "/etc/hostname").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
