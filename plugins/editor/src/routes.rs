//! Editor REST routes, served through the plugin's `RouteSpec`s.
//!
//! The window reads and writes files here (inside the home sandbox), checks
//! open files for changes made outside the editor, and keeps its tab session
//! and recent list.

use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, os_home_from_request, take_query, user_id, RouteHandler};
use shiny_plugin_sdk::services::PluginCtx;

use crate::fsx::{self, Encoding, Eol};
use crate::store;

/// Largest request body (a save of a file at the size cap, JSON-escaped).
const MAX_BODY: usize = 48 * 1024 * 1024;

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "file_read" => file_read(ctx),
        "file_write" => file_write(ctx),
        "stat" => stat(),
        "recent_list" => recent_list(ctx),
        "recent_forget" => recent_forget(ctx),
        "session_get" => session_get(ctx),
        "session_put" => session_put(ctx),
        "pending" => pending(ctx),
        _ => return None,
    })
}

/// Read a JSON body without axum's 2 MB extractor default.
async fn json_body<T: DeserializeOwned>(req: axum::extract::Request) -> Result<T, AppError> {
    let bytes = axum::body::to_bytes(req.into_body(), MAX_BODY)
        .await
        .map_err(|_| AppError::BadRequest("the request is too large".into()))?;
    serde_json::from_slice(&bytes).map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))
}

fn file_name(rel: &str) -> String {
    rel.rsplit('/').next().unwrap_or(rel).to_string()
}

fn file_read(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        path: String,
        /// Record the file in the recent list (an open, not a reload).
        track: Option<u8>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let os_home = os_home_from_request(&req);
            let (q, _req) = take_query::<Q>(req).await?;
            let home = fsx::ensure_home(&uid, os_home.as_deref()).await?;
            let path = fsx::resolve(&home, &q.path).await?;
            let file = fsx::read_text(&path).await?;
            let rel = fsx::rel_display(&home, &path);
            if q.track.unwrap_or(0) == 1 {
                store::touch_recent(ctx.db(), &uid, &rel)?;
            }
            Ok(ok(json!({
                "path": rel,
                "name": file_name(&rel),
                "content": file.decoded.content,
                "eol": file.decoded.eol.as_str(),
                "encoding": file.decoded.encoding.as_str(),
                "mtime": file.mtime,
                "size": file.size,
            })))
        }
    })
}

fn file_write(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        path: String,
        content: String,
        eol: Option<String>,
        encoding: Option<String>,
        /// The mtime the window loaded; a different one on disk is a conflict.
        base_mtime: Option<i64>,
        /// Write even if the file changed on disk / already exists.
        overwrite: bool,
        /// The path this buffer was saved under before (save as).
        previous_path: Option<String>,
        create_dirs: bool,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let os_home = os_home_from_request(&req);
            let body: Body = json_body(req).await?;
            let home = fsx::ensure_home(&uid, os_home.as_deref()).await?;
            let path = fsx::resolve(&home, &body.path).await?;
            let rel = fsx::rel_display(&home, &path);
            let on_disk = tokio::fs::metadata(&path).await.ok();
            if let Some(meta) = &on_disk {
                if meta.is_dir() {
                    return Err(AppError::BadRequest("that is a folder, not a file".into()));
                }
                let mtime = fsx::mtime_ms(meta);
                let changed = match body.base_mtime {
                    Some(base) => base != mtime,
                    // A new buffer (or save as) onto an existing file.
                    None => true,
                };
                if changed && !body.overwrite {
                    return Ok(ok(json!({
                        "conflict": if body.base_mtime.is_some() { "changed" } else { "exists" },
                        "path": rel,
                        "mtime": mtime,
                    })));
                }
            }
            let eol = body.eol.as_deref().map(Eol::parse).unwrap_or_else(fsx::default_eol);
            let encoding = body.encoding.as_deref().map(Encoding::parse).unwrap_or(Encoding::Utf8);
            let written = fsx::write_text(&path, &body.content, eol, encoding, body.create_dirs).await?;
            match body.previous_path.as_deref().filter(|p| *p != rel) {
                Some(prev) => store::rename_path(ctx.db(), &uid, prev, &rel)?,
                None => store::touch_recent(ctx.db(), &uid, &rel)?,
            }
            Ok(ok(json!({
                "path": rel,
                "name": file_name(&rel),
                "mtime": written.mtime,
                "size": written.size,
                "encoding": written.encoding.as_str(),
                "eol": eol.as_str(),
                "created": written.created,
            })))
        }
    })
}

fn stat() -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        paths: Vec<String>,
    }
    bridged_route(move |req: axum::extract::Request| async move {
        let uid = user_id(&req)?;
        let os_home = os_home_from_request(&req);
        let body: Body = json_body(req).await?;
        let home = fsx::ensure_home(&uid, os_home.as_deref()).await?;
        let mut out = Vec::new();
        for raw in body.paths.iter().take(64) {
            let entry = match fsx::resolve(&home, raw).await {
                Ok(path) => match tokio::fs::metadata(&path).await {
                    Ok(meta) if meta.is_file() => json!({
                        "path": raw, "exists": true, "mtime": fsx::mtime_ms(&meta), "size": meta.len(),
                    }),
                    _ => json!({ "path": raw, "exists": false }),
                },
                Err(_) => json!({ "path": raw, "exists": false }),
            };
            out.push(entry);
        }
        Ok(ok(json!({ "files": out })))
    })
}

fn recent_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let items = store::recent(ctx.db(), &uid, store::RECENT_KEEP)?;
            Ok(ok(json!({ "recent": items })))
        }
    })
}

fn recent_forget(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        path: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let removed = store::forget_recent(ctx.db(), &uid, q.path.as_deref().filter(|p| !p.is_empty()))?;
            Ok(ok(json!({ "removed": removed })))
        }
    })
}

fn session_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let tabs = store::load_session(ctx.db(), &uid, true)?;
            Ok(ok(json!({ "tabs": tabs })))
        }
    })
}

fn session_put(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        tabs: Vec<store::TabIn>,
        active: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: Body = json_body(req).await?;
            store::save_session(ctx.db(), &uid, &body.tabs, body.active.as_deref())?;
            Ok(ok(json!({ "saved": body.tabs.len() })))
        }
    })
}

fn pending(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let items: Vec<Json> = store::drain_pending(ctx.db(), &uid)?;
            Ok(ok(json!({ "open": items })))
        }
    })
}
