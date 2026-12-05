//! Feeds REST routes (the window's API). Thin wrappers over [`crate::store`]
//! and [`crate::service`].

use std::path::Path;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::FromRequest;
use axum::http::header::{ACCEPT_RANGES, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, RANGE};
use axum::http::StatusCode;
use axum::response::Response;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, os_home_from_request, take_path, take_query, user_id, RouteHandler};
use shiny_plugin_sdk::services::PluginCtx;

use crate::service::{self, Subscribed};
use crate::store::{self, FeedPatch, ItemQuery, Mark, SettingsPatch};

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "feeds_overview" => feeds_overview(ctx),
        "feeds_subscribe" => feeds_subscribe(ctx),
        "feeds_suggestions" => feeds_suggestions(ctx),
        "feeds_refresh" => feeds_refresh(ctx),
        "feeds_opml_export" => feeds_opml_export(ctx),
        "feeds_opml_import" => feeds_opml_import(ctx),
        "feeds_settings_get" => feeds_settings_get(ctx),
        "feeds_settings_put" => feeds_settings_put(ctx),
        "folder_create" => folder_create(ctx),
        "folder_update" => folder_update(ctx),
        "folder_delete" => folder_delete(ctx),
        "sub_get" => sub_get(ctx),
        "sub_update" => sub_update(ctx),
        "sub_delete" => sub_delete(ctx),
        "items_list" => items_list(ctx),
        "items_mark" => items_mark(ctx),
        "items_mark_all" => items_mark_all(ctx),
        "item_get" => item_get(ctx),
        "item_extract" => item_extract(ctx),
        "item_position" => item_position(ctx),
        "item_download" => item_download(ctx),
        "item_download_delete" => item_download_delete(ctx),
        "item_file" => item_file(ctx),
        "queue_get" => queue_get(ctx),
        "queue_op" => queue_op(ctx),
        "notifications" => notifications(ctx),
        "image_proxy" => image_proxy(ctx),
        _ => return None,
    })
}

async fn json_body<T: serde::de::DeserializeOwned + Default>(req: axum::extract::Request) -> Result<T, AppError> {
    let axum::Json(body) = axum::Json::<T>::from_request(req, &())
        .await
        .map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))?;
    Ok(body)
}

/// The overview the window draws its sidebar from.
pub fn overview(db: &shiny_plugin_sdk::db::Db, uid: &str) -> Result<Json, AppError> {
    let counts = store::feed_counts(db, uid)?;
    let feeds: Vec<Json> = store::feeds(db, uid)?
        .iter()
        .map(|f| {
            let (unread, total) = counts.get(&f.id).copied().unwrap_or((0, 0));
            f.json(unread, total)
        })
        .collect();
    let folders: Vec<Json> = store::folders(db, uid)?.iter().map(|f| f.json()).collect();
    Ok(json!({
        "feeds": feeds,
        "folders": folders,
        "counts": store::view_counts(db, uid)?,
        "settings": store::settings(db, uid).json(),
        "search": if store::fts_enabled(db) { "fts" } else { "like" },
    }))
}

/* ── Subscriptions ──────────────────────────────────────────── */

fn feeds_overview(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            Ok(ok(overview(ctx.db(), &uid)?))
        }
    })
}

fn feeds_subscribe(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        url: String,
        folder: Option<String>,
        folder_id: Option<String>,
        title: Option<String>,
        pick_first: bool,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: Body = json_body(req).await?;
            if b.url.trim().is_empty() {
                return Err(AppError::BadRequest("url required".into()));
            }
            let db = ctx.db();
            let folder = b.folder_id.or(b.folder).filter(|s| !s.trim().is_empty());
            match service::subscribe(db, &uid, &b.url, folder.as_deref(), b.title, b.pick_first).await? {
                Subscribed::Feed { feed, existed } => {
                    let counts = store::feed_counts(db, &uid)?;
                    let (u, t) = counts.get(&feed.id).copied().unwrap_or((0, 0));
                    Ok(ok(json!({ "feed": feed.json(u, t), "existed": existed })))
                }
                Subscribed::Choices(list) => Ok(ok(json!({
                    "choices": list.iter().map(|c| json!({ "url": c.url, "title": c.title })).collect::<Vec<_>>()
                }))),
            }
        }
    })
}

fn feeds_suggestions(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        lang: String,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let feeds = store::feeds(ctx.db(), &uid)?;
            let list: Vec<Json> = crate::suggest::starters(&q.lang)
                .into_iter()
                .map(|mut s| {
                    let url = s["url"].as_str().unwrap_or("").to_string();
                    s["subscribed"] = json!(feeds.iter().any(|f| f.url == url));
                    s
                })
                .collect();
            Ok(ok(json!({ "suggestions": list })))
        }
    })
}

fn feeds_refresh(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        feed_id: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: Body = json_body(req).await.unwrap_or_default();
            let db = ctx.db();
            let mut result = service::refresh_now(db, &uid, b.feed_id.as_deref().filter(|s| !s.is_empty())).await?;
            result["overview"] = overview(db, &uid)?;
            Ok(ok(result))
        }
    })
}

fn feeds_opml_export(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let text = service::export_opml(ctx.db(), &uid)?;
            Response::builder()
                .header(CONTENT_TYPE, "text/x-opml; charset=utf-8")
                .header(CONTENT_DISPOSITION, "attachment; filename=\"feeds.opml\"")
                .header(CACHE_CONTROL, "no-store")
                .body(Body::from(text))
                .map_err(|e| AppError::Internal(e.to_string()))
        }
    })
}

fn feeds_opml_import(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let is_json = req.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.contains("json"));
            let bytes = axum::body::to_bytes(req.into_body(), 8 * 1024 * 1024)
                .await
                .map_err(|e| AppError::BadRequest(format!("could not read the upload: {e}")))?;
            let text = if is_json {
                let v: Json = serde_json::from_slice(&bytes).map_err(|e| AppError::BadRequest(e.to_string()))?;
                v.get("opml").and_then(|x| x.as_str()).unwrap_or("").to_string()
            } else {
                crate::parse::decode(&bytes, None)
            };
            let db = ctx.db();
            let (added, skipped) = service::import_opml(db, &uid, &text)?;
            Ok(ok(json!({ "added": added, "skipped": skipped, "overview": overview(db, &uid)? })))
        }
    })
}

fn feeds_settings_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            Ok(ok(store::settings(ctx.db(), &uid).json()))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct SettingsBody {
    pub refresh_minutes: Option<i64>,
    pub keep_days: Option<i64>,
    pub keep_items: Option<i64>,
    pub speed: Option<f64>,
    pub mark_on_scroll: Option<bool>,
    pub proxy_images: Option<bool>,
}

impl SettingsBody {
    pub fn patch(&self) -> SettingsPatch {
        SettingsPatch {
            refresh_minutes: self.refresh_minutes,
            keep_days: self.keep_days,
            keep_items: self.keep_items,
            speed: self.speed,
            mark_on_scroll: self.mark_on_scroll,
            proxy_images: self.proxy_images,
        }
    }
}

fn feeds_settings_put(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: SettingsBody = json_body(req).await?;
            let s = store::save_settings(ctx.db(), &uid, &b.patch())?;
            service::wake();
            Ok(ok(s.json()))
        }
    })
}

/* ── Folders ────────────────────────────────────────────────── */

#[derive(Deserialize, Default)]
#[serde(default)]
struct NameBody {
    name: String,
}

fn folder_create(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: NameBody = json_body(req).await?;
            let f = store::folder_named(ctx.db(), &uid, &b.name)?.ok_or_else(|| AppError::BadRequest("name required".into()))?;
            Ok(ok(f.json()))
        }
    })
}

fn folder_update(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b: NameBody = json_body(req).await?;
            store::rename_folder(ctx.db(), &uid, &id, &b.name)?;
            Ok(ok(json!({ "folder_id": id, "name": b.name.trim() })))
        }
    })
}

fn folder_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            store::delete_folder(ctx.db(), &uid, &id)?;
            Ok(ok(json!({ "deleted": id })))
        }
    })
}

/* ── One subscription ───────────────────────────────────────── */

fn sub_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let db = ctx.db();
            let f = store::feed(db, &uid, &id)?;
            let (u, t) = store::feed_counts(db, &uid)?.get(&f.id).copied().unwrap_or((0, 0));
            Ok(ok(f.json(u, t)))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct FeedBody {
    pub title: Option<String>,
    /// "" = top level.
    pub folder_id: Option<String>,
    pub folder: Option<String>,
    pub notify: Option<bool>,
    pub full_text: Option<bool>,
    pub keep_days: Option<i64>,
    pub keep_items: Option<i64>,
    pub url: Option<String>,
}

impl FeedBody {
    pub fn patch(&self, db: &shiny_plugin_sdk::db::Db, uid: &str) -> Result<FeedPatch, AppError> {
        let folder_id = match (&self.folder_id, &self.folder) {
            (Some(id), _) => Some(Some(id.clone()).filter(|s| !s.is_empty())),
            (None, Some(name)) if name.trim().is_empty() => Some(None),
            (None, Some(name)) => Some(store::folder_named(db, uid, name)?.map(|f| f.id)),
            _ => None,
        };
        let url = match &self.url {
            Some(u) => Some(crate::fetch::check_url(u).map_err(AppError::BadRequest)?.to_string()),
            None => None,
        };
        Ok(FeedPatch {
            title: self.title.clone(),
            folder_id,
            notify: self.notify,
            full_text: self.full_text,
            keep_days: self.keep_days,
            keep_items: self.keep_items,
            url,
        })
    }
}

fn sub_update(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b: FeedBody = json_body(req).await?;
            let db = ctx.db();
            let f = store::update_feed(db, &uid, &id, &b.patch(db, &uid)?)?;
            if b.url.is_some() {
                store::make_due(db, &uid, Some(&f.id))?;
                service::wake();
            }
            let (u, t) = store::feed_counts(db, &uid)?.get(&f.id).copied().unwrap_or((0, 0));
            Ok(ok(f.json(u, t)))
        }
    })
}

fn sub_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let files = store::delete_feed(ctx.db(), &uid, &id)?;
            for f in &files {
                let _ = tokio::fs::remove_file(f).await;
            }
            Ok(ok(json!({ "deleted": id, "removed_files": files.len() })))
        }
    })
}

/* ── Items ──────────────────────────────────────────────────── */

fn items_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        view: String,
        feed_id: Option<String>,
        folder_id: Option<String>,
        q: Option<String>,
        limit: i64,
        offset: i64,
        oldest_first: Option<bool>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let db = ctx.db();
            let list = store::items(
                db,
                &uid,
                &ItemQuery {
                    view: q.view.clone(),
                    feed_id: q.feed_id,
                    folder_id: q.folder_id,
                    q: q.q,
                    limit: if q.limit <= 0 { 60 } else { q.limit },
                    offset: q.offset,
                    since: None,
                    oldest_first: q.oldest_first.unwrap_or(false),
                },
            )?;
            let items: Vec<Json> = list.iter().map(|i| i.summary_json()).collect();
            Ok(ok(json!({ "items": items, "count": items.len(), "offset": q.offset, "counts": store::view_counts(db, &uid)? })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct MarkBody {
    item_ids: Vec<String>,
    read: Option<bool>,
    starred: Option<bool>,
    played: Option<bool>,
}

fn items_mark(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: MarkBody = json_body(req).await?;
            let db = ctx.db();
            let changed = store::mark(db, &uid, &b.item_ids, &Mark { read: b.read, starred: b.starred, played: b.played })?;
            Ok(ok(json!({ "changed": changed, "counts": store::view_counts(db, &uid)? })))
        }
    })
}

fn items_mark_all(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        feed_id: Option<String>,
        folder_id: Option<String>,
        before: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: Body = json_body(req).await?;
            let db = ctx.db();
            let changed = store::mark_all_read(db, &uid, b.feed_id.as_deref(), b.folder_id.as_deref(), b.before.as_deref())?;
            Ok(ok(json!({ "changed": changed, "counts": store::view_counts(db, &uid)? })))
        }
    })
}

fn item_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let db = ctx.db();
            let proxy = store::settings(db, &uid).proxy_images;
            let item = store::item(db, &uid, &id)?;
            service::note_opened(&uid, &item.id);
            Ok(ok(item.full_json(proxy)))
        }
    })
}

fn item_extract(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let db = ctx.db();
            let it = service::extract_item(db, &uid, &id).await?;
            Ok(ok(it.full_json(store::settings(db, &uid).proxy_images)))
        }
    })
}

fn item_position(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        position: f64,
        duration: Option<f64>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b: Body = json_body(req).await?;
            Ok(ok(store::set_position(ctx.db(), &uid, &id, b.position, b.duration)?.summary_json()))
        }
    })
}

fn item_download(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let home = os_home_from_request(&req);
            Ok(ok(service::start_download(ctx.clone(), &uid, &id, home.as_deref())?.summary_json()))
        }
    })
}

fn item_download_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            Ok(ok(service::delete_download(ctx.db(), &uid, &id).await?.summary_json()))
        }
    })
}

fn item_file(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let range = req.headers().get(RANGE).and_then(|v| v.to_str().ok()).map(str::to_string);
            let it = store::item(ctx.db(), &uid, &id)?;
            if it.download_state != "done" || it.download_path.is_empty() {
                return Err(AppError::NotFound("the episode is not downloaded".into()));
            }
            let mime = if it.enclosure_type.is_empty() { "audio/mpeg" } else { it.enclosure_type.as_str() };
            serve_file(Path::new(&it.download_path), mime, range.as_deref()).await
        }
    })
}

/* ── Queue ──────────────────────────────────────────────────── */

fn queue_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let q: Vec<Json> = store::queue(ctx.db(), &uid)?.iter().map(|i| i.summary_json()).collect();
            Ok(ok(json!({ "queue": q })))
        }
    })
}

fn queue_op(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        op: String,
        item_id: Option<String>,
        index: Option<i64>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: Body = json_body(req).await?;
            let q: Vec<Json> = store::queue_op(ctx.db(), &uid, &b.op, b.item_id.as_deref(), b.index)?.iter().map(|i| i.summary_json()).collect();
            Ok(ok(json!({ "queue": q })))
        }
    })
}

/* ── Notifications and images ───────────────────────────────── */

fn notifications(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let list: Vec<Json> = store::take_notifications(ctx.db(), &uid)?
                .iter()
                .map(|i| json!({ "item_id": i.id, "feed_id": i.feed_id, "feed_title": i.feed_title, "title": i.title }))
                .collect();
            Ok(ok(json!({ "items": list })))
        }
    })
}

fn image_proxy(_ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        u: String,
    }
    bridged_route(move |req: axum::extract::Request| async move {
        let _uid = user_id(&req)?;
        let (q, _req) = take_query::<Q>(req).await?;
        let (bytes, ct) = crate::fetch::fetch_image(&q.u).await.map_err(AppError::NotFound)?;
        Response::builder()
            .header(CONTENT_TYPE, ct)
            .header(CACHE_CONTROL, "private, max-age=86400")
            .header("x-content-type-options", "nosniff")
            .body(Body::from(bytes))
            .map_err(|e| AppError::Internal(e.to_string()))
    })
}

/* ── Ranged file serving (the music plugin's approach) ──────── */

/// Largest window per ranged request; the player asks for the next one.
const RANGE_CHUNK: u64 = 2 * 1024 * 1024;

/// `bytes=a-b`, `bytes=a-`, `bytes=-n` against `len` bytes, inclusive.
pub fn parse_range(header: &str, len: u64) -> Option<(u64, u64)> {
    if len == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?.split(',').next()?.trim();
    let (a, b) = spec.split_once('-')?;
    let (start, end) = if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        if n == 0 {
            return None;
        }
        (len.saturating_sub(n), len - 1)
    } else {
        let start: u64 = a.parse().ok()?;
        let end = if b.is_empty() { len - 1 } else { b.parse::<u64>().ok()?.min(len - 1) };
        (start, end)
    };
    (start <= end && start < len).then_some((start, end))
}

/// Serve a file in bounded windows (a body stream opened on the plugin
/// runtime cannot be polled by the host, so each window is read whole).
pub async fn serve_file(path: &Path, content_type: &str, range: Option<&str>) -> Result<Response, AppError> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let meta = tokio::fs::metadata(path).await.map_err(|_| AppError::NotFound("file not found".into()))?;
    let len = meta.len();
    let build = |status: StatusCode| {
        Response::builder()
            .status(status)
            .header(CONTENT_TYPE, content_type)
            .header(ACCEPT_RANGES, "bytes")
            .header(CACHE_CONTROL, "private, max-age=3600")
    };
    let header = range.unwrap_or("bytes=0-");
    let Some((start, end)) = parse_range(header, len) else {
        return build(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(CONTENT_RANGE, format!("bytes */{len}"))
            .body(Body::empty())
            .map_err(|e| AppError::Internal(e.to_string()));
    };
    let end = end.min(start + RANGE_CHUNK - 1);
    let mut file = tokio::fs::File::open(path).await?;
    file.seek(std::io::SeekFrom::Start(start)).await?;
    let mut buf = vec![0u8; (end - start + 1) as usize];
    file.read_exact(&mut buf).await?;
    let whole = start == 0 && end + 1 == len && range.is_none();
    let mut b = build(if whole { StatusCode::OK } else { StatusCode::PARTIAL_CONTENT }).header(CONTENT_LENGTH, buf.len().to_string());
    if !whole {
        b = b.header(CONTENT_RANGE, format!("bytes {start}-{end}/{len}"));
    }
    b.body(Body::from(buf)).map_err(|e| AppError::Internal(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-", 1000), Some((0, 999)));
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=1000-", 1000), None);
    }

    #[tokio::test]
    async fn serves_windows() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.mp3");
        std::fs::write(&p, vec![7u8; 5000]).unwrap();
        let r = serve_file(&p, "audio/mpeg", Some("bytes=10-19")).await.unwrap();
        assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(r.headers()[CONTENT_RANGE], "bytes 10-19/5000");
        let r = serve_file(&p, "audio/mpeg", None).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
    }
}
