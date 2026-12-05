//! Recorder REST routes (the window's API). Thin wrappers over
//! [`crate::ops`] and [`crate::store`].

use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::{FromRequest, Request};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::Response;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, os_home_from_request, take_path, take_query, user_id, RouteHandler};
use shiny_plugin_sdk::services::PluginCtx;

use crate::store::{self, ListQuery};
use crate::{files, media, ops, transcribe, whisper};

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "status" => status(ctx),
        "settings_get" => settings_get(ctx),
        "settings_put" => settings_put(ctx),
        "list" => list(ctx),
        "start" => start(ctx),
        "import" => import(ctx),
        "get" => get(ctx),
        "update" => update(ctx),
        "delete" => delete(ctx),
        "chunk" => chunk(ctx),
        "finish" => finish(ctx),
        "audio" => audio(ctx),
        "replace_audio" => replace_audio(ctx),
        "trim" => trim(ctx),
        "export" => export(ctx),
        "transcribe" => transcribe_route(ctx),
        _ => return None,
    })
}

fn home(req: &Request) -> PathBuf {
    files::home(os_home_from_request(req).as_deref())
}

async fn json_body<T: serde::de::DeserializeOwned + Default>(req: Request) -> Result<T, AppError> {
    let has_body = req.headers().get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).map(|v| v != "0").unwrap_or(true);
    if !has_body {
        return Ok(T::default());
    }
    let axum::Json(body) = axum::Json::<T>::from_request(req, &())
        .await
        .map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))?;
    Ok(body)
}

async fn raw_body(req: Request, limit: usize) -> Result<Vec<u8>, AppError> {
    axum::body::to_bytes(req.into_body(), limit)
        .await
        .map(|b| b.to_vec())
        .map_err(|e| AppError::BadRequest(format!("could not read the upload: {e}")))
}

/// The full JSON of a recording, with a running transcription's progress.
fn full(rec: &store::Recording, home: &std::path::Path) -> Json {
    let mut v = rec.full_json(home);
    if let Some(p) = transcribe::progress(&rec.id) {
        v["transcript_progress"] = json!(p);
    }
    v
}

fn settings_json(s: &store::Settings) -> Json {
    json!({ "folder": s.folder, "export_folder": s.export_folder, "auto_transcribe": s.auto_transcribe })
}

/* ── GET /api/recorder/status ───────────────────────────────── */

fn status(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let s = store::settings(ctx.db(), &uid)?;
            let (ffmpeg, whisper) = tokio::task::spawn_blocking(|| (media::has_ffmpeg(), whisper::available()))
                .await
                .unwrap_or((false, false));
            Ok(ok(json!({
                "ffmpeg": ffmpeg,
                "whisper": whisper,
                "formats": if ffmpeg { media::FORMATS.to_vec() } else { Vec::new() },
                "settings": settings_json(&s),
            })))
        }
    })
}

/* ── GET/PUT /api/recorder/settings ─────────────────────────── */

fn settings_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            Ok(ok(settings_json(&store::settings(ctx.db(), &uid)?)))
        }
    })
}

fn settings_put(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        folder: Option<String>,
        export_folder: Option<String>,
        auto_transcribe: Option<bool>,
    }
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: Body = json_body(req).await?;
            let mut s = store::settings(ctx.db(), &uid)?;
            if let Some(f) = b.folder {
                s.folder = files::clean_folder(&f, files::DEFAULT_FOLDER)?;
            }
            if let Some(f) = b.export_folder {
                s.export_folder = files::clean_folder(&f, files::DEFAULT_EXPORT_FOLDER)?;
            }
            if let Some(a) = b.auto_transcribe {
                s.auto_transcribe = a;
            }
            store::save_settings(ctx.db(), &uid, &s)?;
            Ok(ok(settings_json(&s)))
        }
    })
}

/* ── GET /api/recorder/recordings ───────────────────────────── */

fn list(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        q: Option<String>,
        tag: Option<String>,
        day: Option<String>,
        limit: Option<usize>,
    }
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let db = ctx.db();
            // Housekeeping without a timer: recordings left open by a crash.
            ops::recover_stale(db, 10).await;
            let day = q.day.as_deref().and_then(crate::tools::parse_day);
            let hits = store::list(db, &uid, &ListQuery { q: q.q, tag: q.tag, day, limit: q.limit })?;
            let rows: Vec<Json> = hits
                .iter()
                .map(|h| {
                    let mut v = h.rec.summary_json();
                    if let Some(p) = transcribe::progress(&h.rec.id) {
                        v["transcript_progress"] = json!(p);
                    }
                    if let Some(t) = &h.match_text {
                        v["match"] = json!(t);
                        v["match_at"] = json!(h.match_at);
                    }
                    v
                })
                .collect();
            Ok(ok(json!({ "recordings": rows, "count": rows.len() })))
        }
    })
}

/* ── POST /api/recorder/recordings ──────────────────────────── */

fn start(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        title: Option<String>,
        mime: Option<String>,
    }
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home(&req);
            let b: Body = json_body(req).await?;
            let rec = ops::start(ctx.db(), &home, &uid, b.title.as_deref(), b.mime.as_deref().unwrap_or("audio/webm"))?;
            Ok(ok(full(&rec, &home)))
        }
    })
}

/* ── POST /api/recorder/import?title=&mime=&duration= ───────── */

#[derive(Deserialize, Default)]
#[serde(default)]
struct UploadQ {
    title: Option<String>,
    mime: Option<String>,
    duration: Option<f64>,
    start: Option<f64>,
    end: Option<f64>,
    seq: Option<i64>,
    t: Option<f64>,
    lang: Option<String>,
}

fn import(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home(&req);
            let (q, req) = take_query::<UploadQ>(req).await?;
            let mime = q.mime.clone().or_else(|| req.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string));
            let bytes = raw_body(req, ops::MAX_FILE).await?;
            let rec = ops::import(ctx.db(), &home, &uid, q.title.as_deref(), mime.as_deref().unwrap_or("audio/webm"), bytes, q.duration.unwrap_or(0.0), None).await?;
            maybe_auto_transcribe(&ctx, &uid, &rec, q.lang);
            Ok(ok(full(&store::must_get(ctx.db(), &uid, &rec.id)?, &home)))
        }
    })
}

fn maybe_auto_transcribe(ctx: &Arc<PluginCtx>, uid: &str, rec: &store::Recording, lang: Option<String>) {
    let auto = store::settings(ctx.db(), uid).map(|s| s.auto_transcribe).unwrap_or(false);
    if auto && media::has_ffmpeg() && rec.duration >= 0.5 {
        let _ = transcribe::start(ctx.clone(), uid, rec, transcribe::lang_code(lang.as_deref()), None);
    }
}

/* ── GET /api/recorder/recordings/:id ───────────────────────── */

fn get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let rec = store::must_get(ctx.db(), &uid, &id)?;
            Ok(ok(full(&rec, &home(&req))))
        }
    })
}

/* ── PUT /api/recorder/recordings/:id ───────────────────────── */

fn update(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        title: Option<String>,
        tags: Option<Json>,
        peaks: Option<Json>,
    }
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let home = home(&req);
            let b: Body = json_body(req).await?;
            let db = ctx.db();
            store::must_get(db, &uid, &id)?;
            if let Some(t) = b.title.as_deref() {
                ops::rename(db, &uid, &id, t)?;
            }
            if b.tags.is_some() {
                store::set_tags(db, &uid, &id, &crate::transcript::tags_from_value(b.tags.as_ref()))?;
            }
            if let Some(p) = b.peaks.as_ref().and_then(crate::transcript::clean_peaks) {
                store::set_peaks(db, &uid, &id, &p)?;
            }
            Ok(ok(full(&store::must_get(db, &uid, &id)?, &home)))
        }
    })
}

/* ── DELETE /api/recorder/recordings/:id ────────────────────── */

fn delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            Ok(ok(ops::delete(ctx.db(), &home(&req), &uid, &id)?))
        }
    })
}

/* ── POST /api/recorder/recordings/:id/chunk?seq=&t= ────────── */

fn chunk(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let (q, req) = take_query::<UploadQ>(req).await?;
            let seq = q.seq.ok_or_else(|| AppError::BadRequest("seq required".into()))?;
            let bytes = raw_body(req, ops::MAX_CHUNK).await?;
            Ok(ok(ops::append_chunk(ctx.db(), &uid, &id, seq, q.t.unwrap_or(0.0), &bytes)?))
        }
    })
}

/* ── POST /api/recorder/recordings/:id/finish ───────────────── */

fn finish(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        duration: Option<f64>,
        peaks: Option<Json>,
        lang: Option<String>,
    }
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let home = home(&req);
            let b: Body = json_body(req).await?;
            let rec = ops::finish(ctx.db(), &uid, &id, b.duration.unwrap_or(0.0), b.peaks.as_ref()).await?;
            maybe_auto_transcribe(&ctx, &uid, &rec, b.lang);
            Ok(ok(full(&store::must_get(ctx.db(), &uid, &id)?, &home)))
        }
    })
}

/* ── GET /api/recorder/recordings/:id/audio ─────────────────── */

/// The largest slice of the file one ranged response carries; the player
/// asks again for the rest.
const RANGE_SLICE: u64 = 4 * 1024 * 1024;

pub fn parse_range(h: &HeaderMap, len: u64) -> Option<(u64, u64)> {
    let v = h.get(header::RANGE)?.to_str().ok()?.strip_prefix("bytes=")?;
    let (a, b) = v.split(',').next()?.split_once('-')?;
    let (start, end) = if a.trim().is_empty() {
        let n: u64 = b.trim().parse().ok()?;
        (len.saturating_sub(n), len.checked_sub(1)?)
    } else {
        let s: u64 = a.trim().parse().ok()?;
        let e = if b.trim().is_empty() { len.checked_sub(1)? } else { b.trim().parse::<u64>().ok()?.min(len.checked_sub(1)?) };
        (s, e)
    };
    (start <= end && end < len).then_some((start, end))
}

fn audio(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            use std::io::{Read, Seek, SeekFrom};
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let rec = store::must_get(ctx.db(), &uid, &id)?;
            let path = PathBuf::from(&rec.path);
            let len = std::fs::metadata(&path).map_err(|_| AppError::NotFound("the audio file is missing".into()))?.len();
            let range = parse_range(req.headers(), len).map(|(s, e)| (s, e.min(s + RANGE_SLICE - 1)));
            let (start, end) = range.unwrap_or((0, len.saturating_sub(1)));
            let count = if len == 0 { 0 } else { end - start + 1 };
            let mut buf = vec![0u8; count as usize];
            if count > 0 {
                let mut f = std::fs::File::open(&path)?;
                f.seek(SeekFrom::Start(start))?;
                f.read_exact(&mut buf)?;
            }
            let mut b = Response::builder()
                .header(header::CONTENT_TYPE, files::mime_for_path(&path))
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_LENGTH, count)
                .header(header::CACHE_CONTROL, "no-store");
            b = if range.is_some() {
                b.status(StatusCode::PARTIAL_CONTENT).header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
            } else {
                b.status(StatusCode::OK)
            };
            b.body(axum::body::Body::from(buf)).map_err(|e| AppError::Internal(e.to_string()))
        }
    })
}

/* ── PUT /api/recorder/recordings/:id/audio?start=&end=&duration= */

fn replace_audio(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let home = home(&req);
            let (q, req) = take_query::<UploadQ>(req).await?;
            let mime = q.mime.clone().or_else(|| req.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string)).unwrap_or_else(|| "audio/wav".into());
            let bytes = raw_body(req, ops::MAX_FILE).await?;
            let rec = ops::replace_audio(ctx.db(), &home, &uid, &id, &mime, &bytes, q.start.unwrap_or(0.0), q.end.unwrap_or(0.0), q.duration.unwrap_or(0.0))?;
            Ok(ok(full(&rec, &home)))
        }
    })
}

/* ── POST /api/recorder/recordings/:id/trim ─────────────────── */

fn trim(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        start: Option<f64>,
        end: Option<f64>,
    }
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let home = home(&req);
            let b: Body = json_body(req).await?;
            let rec = ops::trim(ctx.db(), &home, &uid, &id, b.start.unwrap_or(0.0), b.end.unwrap_or(0.0)).await?;
            Ok(ok(full(&rec, &home)))
        }
    })
}

/* ── POST /api/recorder/recordings/:id/export ───────────────── */

fn export(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        format: Option<String>,
        folder: Option<String>,
    }
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let home = home(&req);
            let b: Body = json_body(req).await?;
            Ok(ok(ops::export(ctx.db(), &home, &uid, &id, b.format.as_deref(), b.folder.as_deref()).await?))
        }
    })
}

/* ── POST /api/recorder/recordings/:id/transcribe ───────────── */

/// JSON `{ lang? }` lets the server decode the file (ffmpeg); a body of
/// 16 kHz mono s16le PCM (`application/octet-stream`, `?lang=`) is audio the
/// window decoded itself.
fn transcribe_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        lang: Option<String>,
    }
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let home = home(&req);
            let (q, req) = take_query::<UploadQ>(req).await?;
            let is_pcm = req
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.starts_with("application/octet-stream"));
            let (lang, pcm) = if is_pcm {
                (q.lang, Some(raw_body(req, ops::MAX_FILE * 2).await?))
            } else {
                let b: Body = json_body(req).await?;
                (b.lang.or(q.lang), None)
            };
            if pcm.as_ref().is_some_and(|p| p.len() < 3200) {
                return Err(AppError::BadRequest("the recording is too short to transcribe".into()));
            }
            let rec = store::must_get(ctx.db(), &uid, &id)?;
            transcribe::start(ctx.clone(), &uid, &rec, transcribe::lang_code(lang.as_deref()), pcm)?;
            Ok(ok(full(&store::must_get(ctx.db(), &uid, &id)?, &home)))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(v: &str) -> HeaderMap {
        let mut m = HeaderMap::new();
        m.insert(header::RANGE, v.parse().unwrap());
        m
    }

    #[test]
    fn ranges_are_parsed_and_clamped() {
        assert_eq!(parse_range(&h("bytes=0-"), 100), Some((0, 99)));
        assert_eq!(parse_range(&h("bytes=10-20"), 100), Some((10, 20)));
        assert_eq!(parse_range(&h("bytes=90-200"), 100), Some((90, 99)));
        assert_eq!(parse_range(&h("bytes=-10"), 100), Some((90, 99)));
        assert_eq!(parse_range(&h("bytes=100-"), 100), None);
        assert_eq!(parse_range(&h("bytes=0-"), 0), None);
        assert_eq!(parse_range(&HeaderMap::new(), 100), None);
    }
}
