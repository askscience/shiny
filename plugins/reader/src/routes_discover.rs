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

use crate::discover::{self, arxiv, net, store as cats, Query};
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
        author: Option<String>,
        field: Option<String>,
        category: Option<String>,
        sort: Option<String>,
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
                author: q.author.unwrap_or_default(),
                field: q.field.unwrap_or_default(),
                category: q.category.filter(|c| !c.trim().is_empty()),
                sort: q.sort.unwrap_or_default(),
                limit: 0,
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
        /// arXiv: the PDF only (not the HTML version, not reflowed).
        pdf: bool,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let b: Body = json_body(req).await?;
            if let Some(paper) = arxiv_target(b.id.as_deref(), b.url.as_deref()) {
                return start_arxiv_job(ctx.clone(), uid, home, paper, b.pdf);
            }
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

/// The arXiv id a download names (`arxiv:<id>` or an arxiv.org address).
pub fn arxiv_target(id: Option<&str>, url: Option<&str>) -> Option<String> {
    if let Some(i) = id.map(str::trim).filter(|s| !s.is_empty()) {
        return i.strip_prefix("arxiv:").and_then(arxiv::parse_id).map(|(id, v)| format!("{id}{}", v.unwrap_or_default()));
    }
    let u = url.map(str::trim).filter(|s| !s.is_empty())?;
    let parsed = net::check_url(u).ok()?;
    if !arxiv::is_arxiv_host(&parsed) {
        return None;
    }
    arxiv::parse_id(u).map(|(id, v)| format!("{id}{}", v.unwrap_or_default()))
}

fn error_text(e: AppError) -> String {
    match e {
        AppError::BadRequest(m) | AppError::NotFound(m) | AppError::Internal(m) => m,
        other => other.to_string(),
    }
}

/// Save an arXiv paper in the background; the window follows the job.
fn start_arxiv_job(ctx: Arc<PluginCtx>, uid: String, home: std::path::PathBuf, paper: String, pdf_only: bool) -> Result<Response, AppError> {
    let item_id = format!("arxiv:{}", arxiv::parse_id(&paper).map(|(i, _)| i).unwrap_or_default());
    let job_id = discover::job_start(&uid, &item_id, "");
    let jid = job_id.clone();
    let owner = uid.clone();
    tokio::spawn(async move {
        let pid = jid.clone();
        let sid = jid.clone();
        let progress = move |received: u64, total: Option<u64>| {
            discover::job_update(&pid, |j| {
                j.received = received;
                j.total = total;
            });
        };
        let stage = move |s: &str| {
            discover::job_update(&sid, |j| {
                j.stage = s.to_string();
                j.received = 0;
                j.total = None;
            });
        };
        let result = arxiv::save(ctx.db(), &uid, &home, &paper, pdf_only, &stage, &progress).await;
        discover::job_update(&jid, |j| {
            j.finished_at = Some(std::time::Instant::now());
            match result {
                Ok((row, already)) => {
                    j.state = "done".into();
                    j.already = already;
                    j.title = row.title.clone();
                    j.book = Some(book_json(&home, &row));
                }
                Err(e) => {
                    j.state = "error".into();
                    j.error = Some(error_text(e));
                }
            }
        });
    });
    let job = discover::job(&owner, &job_id).ok_or_else(|| AppError::Internal("download job lost".into()))?;
    Ok(ok(serde_json::to_value(job).unwrap_or(Json::Null)))
}

/* ── GET /api/reader/arxiv, PUT /api/reader/arxiv/follows ── */

pub fn arxiv_meta(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            Ok(ok(json!({ "categories": arxiv::categories_json(), "follows": arxiv::follows(ctx.db(), &uid)? })))
        }
    })
}

pub fn arxiv_follow(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        category: String,
        follow: Option<bool>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: Body = json_body(req).await?;
            let follows = arxiv::set_follow(ctx.db(), &uid, &b.category, b.follow.unwrap_or(true))?;
            Ok(ok(json!({ "follows": follows })))
        }
    })
}

/* ── POST /api/reader/books/:id/reflow ───────────────────── */

/// Reflow a PDF of the library in the background (a job like a download).
pub fn reflow(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = take_path(&req)?;
            let row = crate::store::get(ctx.db(), &uid, &id)?.ok_or_else(|| AppError::NotFound("book not found".into()))?;
            if row.format != "pdf" {
                return Err(AppError::BadRequest("only PDFs are reflowed".into()));
            }
            let path = std::path::PathBuf::from(&row.path);
            if !path.exists() {
                return Err(AppError::NotFound(format!("the file {} is gone", row.file_name())));
            }
            let job_id = discover::job_start(&uid, &id, &row.title);
            discover::job_update(&job_id, |j| j.stage = "reflow".into());
            let jid = job_id.clone();
            let owner = uid.clone();
            tokio::spawn(async move {
                let pid = jid.clone();
                let progress = move |done: u64, total: Option<u64>| {
                    discover::job_update(&pid, |j| {
                        j.received = done;
                        j.total = total;
                    });
                };
                let result = match crate::reflow::convert_async(path.clone(), &progress).await {
                    Ok(_) => crate::library::refresh_file(ctx.db(), &uid, &path).await,
                    Err(e) => Err(AppError::BadRequest(e)),
                };
                discover::job_update(&jid, |j| {
                    j.finished_at = Some(std::time::Instant::now());
                    match result {
                        Ok(row) => {
                            j.state = "done".into();
                            j.book = Some(book_json(&home, &row));
                        }
                        Err(e) => {
                            j.state = "error".into();
                            j.error = Some(error_text(e));
                        }
                    }
                });
            });
            let job = discover::job(&owner, &job_id).ok_or_else(|| AppError::Internal("reflow job lost".into()))?;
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
