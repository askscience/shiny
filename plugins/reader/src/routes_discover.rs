//! Discover routes: browse sources, proxied covers, downloads with progress,
//! and the user's OPDS catalogues. Thin wrappers over [`crate::discover`].

use std::path::Path;
use std::sync::Arc;

use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::response::Response;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_path, take_query, user_id, RouteHandler};
use shiny_plugin_sdk::services::PluginCtx;

use crate::discover::{self, store as cats, Query};
use crate::paths;

fn home_of(req: &axum::extract::Request, uid: &str) -> std::path::PathBuf {
    paths::home_for(uid, shiny_plugin_sdk::os_home_from_request(req).as_deref())
}

async fn json_body<T: serde::de::DeserializeOwned + Default>(req: axum::extract::Request) -> Result<T, AppError> {
    use axum::extract::FromRequest;
    let axum::Json(body) = axum::Json::<T>::from_request(req, &())
        .await
        .map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))?;
    Ok(body)
}

/// The language of a request: `lang` when given (empty = every language),
/// else `Accept-Language`, else English.
fn request_lang(req: &axum::extract::Request, explicit: Option<&str>) -> String {
    if let Some(l) = explicit {
        return if l == "all" || l.is_empty() { String::new() } else { discover::lang_code(l) };
    }
    let header = req.headers().get("accept-language").and_then(|v| v.to_str().ok()).unwrap_or("");
    let code = discover::lang_code(header.split(',').next().unwrap_or(""));
    if code.is_empty() { "en".into() } else { code }
}

/// A book in the library as the window wants it after a download.
pub fn book_json(home: &Path, row: &crate::store::BookRow) -> Json {
    let mut v = row.summary_json();
    v["home_path"] = json!(paths::home_relative(home, Path::new(&row.path)));
    v["path"] = json!(paths::display(home, Path::new(&row.path)));
    v
}

/* ── GET /api/reader/discover ────────────────────────────── */

pub fn browse(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        source: Option<String>,
        catalog: Option<String>,
        list: Option<String>,
        q: Option<String>,
        lang: Option<String>,
        page: Option<u32>,
        url: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, req) = take_query::<Q>(req).await?;
            let lang = request_lang(&req, q.lang.as_deref());
            let query = Query {
                source: q.source.unwrap_or_else(|| "gutenberg".into()),
                catalog: q.catalog,
                list: q.list,
                query: q.q.unwrap_or_default(),
                lang,
                page: q.page.unwrap_or(1),
                url: q.url,
            };
            let res = discover::browse(ctx.db(), &uid, &query).await?;
            Ok(ok(discover::results_json(ctx.db(), &uid, &res)?))
        }
    })
}

/* ── GET /api/reader/discover/cover?u=&c= ────────────────── */

pub fn cover(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        u: String,
        c: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let (bytes, mime) = discover::cover(ctx.db(), &uid, &q.u, q.c.as_deref()).await?;
            Response::builder()
                .header(CONTENT_TYPE, mime)
                .header(CACHE_CONTROL, "private, max-age=86400")
                .header("x-content-type-options", "nosniff")
                .header("content-security-policy", "default-src 'none'")
                .body(axum::body::Body::from(bytes))
                .map_err(|e| AppError::Internal(format!("response: {e}")))
        }
    })
}

/* ── POST /api/reader/discover/download ──────────────────── */

pub fn download(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        id: Option<String>,
        url: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let b: Body = json_body(req).await?;
            let target = discover::resolve_target(ctx.db(), &uid, b.id.as_deref(), b.url.as_deref()).await?;
            let job_id = discover::job_start(&uid, &target.item.id, &target.item.title);
            let jid = job_id.clone();
            let task_ctx = ctx.clone();
            let owner = uid.clone();
            tokio::spawn(async move {
                let progress_id = jid.clone();
                let progress = move |received: u64, total: Option<u64>| {
                    discover::job_update(&progress_id, |j| {
                        j.received = received;
                        j.total = total;
                    });
                };
                let result = discover::download(task_ctx.db(), &uid, &home, target, &progress).await;
                discover::job_update(&jid, |j| {
                    j.finished_at = Some(std::time::Instant::now());
                    match result {
                        Ok((row, already)) => {
                            j.state = "done".into();
                            j.already = already;
                            j.book = Some(book_json(&home, &row));
                        }
                        Err(e) => {
                            j.state = "error".into();
                            j.error = Some(match e {
                                AppError::BadRequest(m) | AppError::NotFound(m) | AppError::Internal(m) => m,
                                other => other.to_string(),
                            });
                        }
                    }
                });
            });
            let job = discover::job(&owner, &job_id).ok_or_else(|| AppError::Internal("download job lost".into()))?;
            Ok(ok(serde_json::to_value(job).unwrap_or(Json::Null)))
        }
    })
}

/* ── GET /api/reader/discover/jobs/:id ───────────────────── */

pub fn job(_ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        let uid = user_id(&req)?;
        let id = take_path(&req)?;
        let job = discover::job(&uid, &id).ok_or_else(|| AppError::NotFound("no such download".into()))?;
        Ok(ok(serde_json::to_value(job).unwrap_or(Json::Null)))
    })
}

/* ── Catalogues ──────────────────────────────────────────── */

pub fn catalogs_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let list: Vec<Json> = cats::list(ctx.db(), &uid)?.iter().map(|c| c.public_json()).collect();
            Ok(ok(json!({ "catalogs": list })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct CatalogBody {
    url: String,
    title: Option<String>,
    username: Option<String>,
    password: Option<String>,
}

pub fn catalog_add(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: CatalogBody = json_body(req).await?;
            let c = discover::add_catalog(ctx.db(), &uid, &b.url, b.title.as_deref().unwrap_or(""), b.username.as_deref().unwrap_or(""), b.password.as_deref().unwrap_or("")).await?;
            Ok(ok(c.public_json()))
        }
    })
}

pub fn catalog_update(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b: CatalogBody = json_body(req).await?;
            cats::get(ctx.db(), &uid, &id)?.ok_or_else(|| AppError::NotFound("catalogue not found".into()))?;
            let c = cats::update(ctx.db(), &uid, &id, b.title.as_deref(), b.username.as_deref(), b.password.as_deref())?;
            Ok(ok(c.public_json()))
        }
    })
}

pub fn catalog_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            if !cats::remove(ctx.db(), &uid, &id)? {
                return Err(AppError::NotFound("catalogue not found".into()));
            }
            Ok(ok(json!({ "catalog_id": id, "removed": true })))
        }
    })
}
