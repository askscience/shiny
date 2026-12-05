//! Reader REST routes (the window's API). Thin wrappers over
//! [`crate::store`], [`crate::library`] and [`crate::reading`].

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::FromRequest;
use axum::http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::response::Response;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_path, take_query, user_id, RouteHandler};
use shiny_plugin_sdk::services::PluginCtx;

use crate::book::{self, Format};
use crate::store::{self, BookRow, ListQuery};
use crate::{library, paths, reading};

/// Largest file accepted by the import route.
pub const MAX_IMPORT: usize = 200 * 1024 * 1024;

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "library" => library_list(ctx),
        "scan" => scan(ctx),
        "import" => import(ctx),
        "open_path" => open_path(ctx),
        "settings_get" => settings_get(ctx),
        "settings_put" => settings_put(ctx),
        "book_get" => book_get(ctx),
        "book_delete" => book_delete(ctx),
        "chapter" => chapter(ctx),
        "resource" => resource(ctx),
        "cover" => cover(ctx),
        "position" => position(ctx),
        "finished" => finished(ctx),
        "search" => search(ctx),
        "bookmarks_list" => bookmarks_list(ctx),
        "bookmark_add" => bookmark_add(ctx),
        "bookmark_delete" => bookmark_delete(ctx),
        "highlights_list" => highlights_list(ctx),
        "highlight_add" => highlight_add(ctx),
        "highlight_update" => highlight_update(ctx),
        "highlight_delete" => highlight_delete(ctx),
        "highlights_export" => highlights_export(ctx),
        "discover" => crate::routes_discover::browse(ctx),
        "discover_cover" => crate::routes_discover::cover(ctx),
        "discover_download" => crate::routes_discover::download(ctx),
        "discover_job" => crate::routes_discover::job(ctx),
        "catalogs_list" => crate::routes_discover::catalogs_list(ctx),
        "catalog_add" => crate::routes_discover::catalog_add(ctx),
        "catalog_update" => crate::routes_discover::catalog_update(ctx),
        "catalog_delete" => crate::routes_discover::catalog_delete(ctx),
        "arxiv_meta" => crate::routes_discover::arxiv_meta(ctx),
        "arxiv_follow" => crate::routes_discover::arxiv_follow(ctx),
        "reflow" => crate::routes_discover::reflow(ctx),
        _ => return None,
    })
}

async fn json_body<T: serde::de::DeserializeOwned + Default>(req: axum::extract::Request) -> Result<T, AppError> {
    let axum::Json(body) = axum::Json::<T>::from_request(req, &())
        .await
        .map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))?;
    Ok(body)
}

fn home_of(req: &axum::extract::Request, uid: &str) -> PathBuf {
    paths::home_for(uid, shiny_plugin_sdk::os_home_from_request(req).as_deref())
}

fn row(ctx: &PluginCtx, uid: &str, id: &str) -> Result<BookRow, AppError> {
    store::get(ctx.db(), uid, id)?.ok_or_else(|| AppError::NotFound("book not found".into()))
}

fn bytes_response(mime: &str, bytes: Vec<u8>, cache: &str) -> Result<Response, AppError> {
    Response::builder()
        .header(CONTENT_TYPE, mime)
        .header(CACHE_CONTROL, cache)
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'")
        .body(axum::body::Body::from(bytes))
        .map_err(|e| AppError::Internal(format!("response: {e}")))
}

/// The book as the reading view needs it.
pub fn book_payload(ctx: &PluginCtx, uid: &str, home: &Path, row: &BookRow, loaded: Option<&book::Loaded>) -> Result<Json, AppError> {
    let mut v = row.full_json();
    v["path"] = json!(paths::display(home, Path::new(&row.path)));
    v["home_path"] = json!(paths::home_relative(home, Path::new(&row.path)));
    if let Some(l) = loaded {
        let texts = if l.book.format == Format::Pdf && !l.book.is_reflowed() { None } else { Some(l.texts(&row.id)) };
        v["chapter_list"] = json!(l
            .book
            .chapters
            .iter()
            .enumerate()
            .map(|(i, c)| json!({ "index": i, "title": c.title, "length": texts.and_then(|t| t.get(i)).map(|t| t.len).unwrap_or(0) }))
            .collect::<Vec<_>>());
        v["toc"] = json!(l
            .book
            .toc
            .iter()
            .map(|e| json!({ "title": e.title, "chapter": e.chapter, "anchor": e.anchor.as_ref().map(|a| format!("{}{a}", crate::html::ID_PREFIX)), "level": e.level }))
            .collect::<Vec<_>>());
    }
    v["bookmarks"] = json!(store::bookmarks(ctx.db(), uid, &row.id)?);
    v["highlights"] = json!(store::highlights(ctx.db(), uid, Some(&row.id))?);
    Ok(v)
}

/* ── GET /api/reader/library ─────────────────────────────── */

fn library_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        q: Option<String>,
        sort: Option<String>,
        filter: Option<String>,
        rescan: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let (q, _req) = take_query::<Q>(req).await?;
            let db = ctx.db();
            let mut report = None;
            if q.rescan.is_some() || library::scan_due(&uid) {
                report = Some(library::scan(db, &uid, &home).await?);
            }
            let books: Vec<Json> = store::list(db, &uid, &ListQuery { q: q.q, sort: q.sort, filter: q.filter, limit: None })?
                .iter()
                .map(|b| {
                    let mut v = b.summary_json();
                    v["home_path"] = json!(paths::home_relative(&home, Path::new(&b.path)));
                    v
                })
                .collect();
            let folders: Vec<String> = paths::library_folders(&home).iter().map(|f| paths::display(&home, f)).collect();
            Ok(ok(json!({
                "books": books,
                "count": books.len(),
                "folders": folders,
                "scan": report.map(|r| json!({ "found": r.found, "added": r.added, "updated": r.updated, "missing": r.missing })),
            })))
        }
    })
}

/* ── POST /api/reader/scan ───────────────────────────────── */

fn scan(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let r = library::scan(ctx.db(), &uid, &home).await?;
            Ok(ok(json!({ "found": r.found, "added": r.added, "updated": r.updated, "missing": r.missing })))
        }
    })
}

/* ── POST /api/reader/import (raw body, x-file-name) ─────── */

fn unpercent(s: &str) -> String {
    book::percent_decode(s)
}

fn import(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let name = req.headers().get("x-file-name").and_then(|v| v.to_str().ok()).map(unpercent).unwrap_or_else(|| "book.epub".into());
            let name = paths::safe_name(&name);
            let format = Format::from_path(Path::new(&name)).ok_or_else(|| AppError::BadRequest("the reader opens EPUB, PDF, TXT, MD and CBZ files".into()))?;
            let bytes = axum::body::to_bytes(req.into_body(), MAX_IMPORT + 1)
                .await
                .map_err(|_| AppError::BadRequest("the file is too large (200 MB max)".into()))?;
            if bytes.is_empty() {
                return Err(AppError::BadRequest("the file is empty".into()));
            }
            let dir = paths::books_dir(&home);
            tokio::fs::create_dir_all(&dir).await.map_err(|e| AppError::Internal(format!("cannot create {}: {e}", dir.display())))?;
            let target = paths::unique_in(&dir, &name);
            tokio::fs::write(&target, &bytes).await.map_err(|e| AppError::Internal(format!("cannot save the book: {e}")))?;
            match library::index_file(ctx.db(), &uid, &target).await {
                Ok(b) => {
                    let mut v = b.summary_json();
                    v["path"] = json!(paths::display(&home, &target));
                    v["pdf"] = json!(format == Format::Pdf);
                    Ok(ok(v))
                }
                Err(e) => {
                    // Not a readable book: do not leave the copy behind.
                    let _ = tokio::fs::remove_file(&target).await;
                    Err(e)
                }
            }
        }
    })
}

/* ── POST /api/reader/open-path ──────────────────────────── */

fn open_path(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        path: String,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let b: Body = json_body(req).await?;
            let path = paths::resolve(&home, &b.path).map_err(AppError::BadRequest)?;
            let row = library::index_file(ctx.db(), &uid, &path).await?;
            store::touch(ctx.db(), &uid, &row.id)?;
            Ok(ok(row.summary_json()))
        }
    })
}

/* ── Settings ────────────────────────────────────────────── */

fn settings_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            Ok(ok(store::settings(ctx.db(), &uid)?))
        }
    })
}

fn settings_put(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let patch: Json = json_body(req).await?;
            Ok(ok(store::save_settings(ctx.db(), &uid, &patch)?))
        }
    })
}

/* ── GET /api/reader/books/:id ───────────────────────────── */

fn book_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = take_path(&req)?;
            let r = row(&ctx, &uid, &id)?;
            if r.format == "pdf" && crate::reflow::cached_package(Path::new(&r.path)).is_none() {
                // Not reflowed yet: the window offers reflow (or the PDF app).
                let mut v = book_payload(&ctx, &uid, &home, &r, None)?;
                v["reflowed"] = json!(false);
                return Ok(ok(v));
            }
            let loaded = library::load_with_texts(ctx.db(), &uid, &r).await?;
            store::touch(ctx.db(), &uid, &r.id)?;
            let r = row(&ctx, &uid, &id)?;
            let mut v = book_payload(&ctx, &uid, &home, &r, Some(&loaded))?;
            v["reflowed"] = json!(loaded.book.is_reflowed());
            if let Some((done, total)) = crate::reflow::partial(Path::new(&r.path)).filter(|_| loaded.book.is_reflowed()) {
                v["reflow_pages"] = json!({ "done": done, "total": total });
            }
            Ok(ok(v))
        }
    })
}

/* ── DELETE /api/reader/books/:id[?file=1] ───────────────── */

fn book_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        file: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let id = take_path(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let r = row(&ctx, &uid, &id)?;
            let delete_file = matches!(q.file.as_deref(), Some("1") | Some("true"));
            if delete_file {
                let p = PathBuf::from(&r.path);
                if !paths::allowed(&home, &p) {
                    return Err(AppError::BadRequest("this file is outside your home".into()));
                }
                if p.exists() {
                    tokio::fs::remove_file(&p).await.map_err(|e| AppError::Internal(format!("cannot delete the file: {e}")))?;
                }
            }
            store::remove(ctx.db(), &uid, &id, delete_file)?;
            Ok(ok(json!({ "book_id": id, "removed": true, "file_deleted": delete_file })))
        }
    })
}

/* ── GET /api/reader/books/:id/chapter?i= ────────────────── */

fn chapter(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        i: Option<usize>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let r = row(&ctx, &uid, &id)?;
            let loaded = library::load_row(&r).await?;
            let i = q.i.unwrap_or(0);
            let ch = loaded.book.chapters.get(i).ok_or_else(|| AppError::NotFound("no such chapter".into()))?;
            let l2 = loaded.clone();
            let bid = id.clone();
            let html = tokio::task::spawn_blocking(move || l2.book.chapter_html(i, &bid))
                .await
                .map_err(|e| AppError::Internal(format!("chapter: {e}")))?
                .map_err(AppError::BadRequest)?;
            let css: Vec<String> = ch.css.iter().map(|c| book::resource_url(&id, c)).collect();
            Ok(ok(json!({
                "index": i,
                "count": loaded.book.chapters.len(),
                "title": ch.title,
                "html": html,
                "css": css,
                "format": loaded.book.format.name(),
            })))
        }
    })
}

/* ── GET /api/reader/books/:id/res?p= ────────────────────── */

fn resource(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        p: String,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let r = row(&ctx, &uid, &id)?;
            let loaded = library::load_row(&r).await?;
            let p = q.p.clone();
            let (mime, bytes) = tokio::task::spawn_blocking(move || loaded.book.resource(&p))
                .await
                .map_err(|e| AppError::Internal(format!("resource: {e}")))?
                .map_err(AppError::NotFound)?;
            bytes_response(&mime, bytes, "private, max-age=3600")
        }
    })
}

/* ── GET /api/reader/books/:id/cover ─────────────────────── */

fn cover(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let r = row(&ctx, &uid, &id)?;
            let path = PathBuf::from(&r.path);
            let found = tokio::task::spawn_blocking(move || book::load(&path).ok().and_then(|l| l.book.cover_bytes()))
                .await
                .map_err(|e| AppError::Internal(format!("cover: {e}")))?;
            let (mime, bytes) = found.ok_or_else(|| AppError::NotFound("this book has no cover".into()))?;
            // The URL carries the file's mtime, so a cached cover stays right.
            bytes_response(&mime, bytes, "private, max-age=604800")
        }
    })
}

/* ── PUT /api/reader/books/:id/position ──────────────────── */

fn position(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        chapter: i64,
        offset: i64,
        fraction: f64,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b: Body = json_body(req).await?;
            let r = row(&ctx, &uid, &id)?;
            let loaded = library::load_with_texts(ctx.db(), &uid, &r).await?;
            let chapter = b.chapter.clamp(0, loaded.book.chapters.len().saturating_sub(1) as i64);
            let progress = loaded.progress(&id, chapter as usize, b.fraction);
            let r = store::set_position(ctx.db(), &uid, &id, &store::Position { chapter, offset: b.offset, fraction: b.fraction, progress })?;
            Ok(ok(json!({ "progress": r.progress, "location": r.location(), "finished": r.finished })))
        }
    })
}

/* ── POST /api/reader/books/:id/finished ─────────────────── */

fn finished(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        finished: Option<bool>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b: Body = json_body(req).await?;
            let r = store::set_finished(ctx.db(), &uid, &id, b.finished.unwrap_or(true))?;
            Ok(ok(r.summary_json()))
        }
    })
}

/* ── GET /api/reader/books/:id/search?q= ─────────────────── */

fn search(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        q: String,
        limit: Option<usize>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let r = row(&ctx, &uid, &id)?;
            let loaded = library::load_with_texts(ctx.db(), &uid, &r).await?;
            let limit = q.limit.unwrap_or(200).clamp(1, 1000);
            let query = q.q.clone();
            let bid = id.clone();
            let hits = tokio::task::spawn_blocking(move || reading::search(&loaded, &bid, &query, limit))
                .await
                .map_err(|e| AppError::Internal(format!("search: {e}")))?;
            Ok(ok(json!({ "query": q.q, "hits": hits, "count": hits.len() })))
        }
    })
}

/* ── Bookmarks ───────────────────────────────────────────── */

fn bookmarks_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            row(&ctx, &uid, &id)?;
            Ok(ok(json!({ "bookmarks": store::bookmarks(ctx.db(), &uid, &id)? })))
        }
    })
}

fn bookmark_add(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        chapter: i64,
        offset: i64,
        fraction: f64,
        label: String,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b: Body = json_body(req).await?;
            let r = row(&ctx, &uid, &id)?;
            let loaded = library::load_with_texts(ctx.db(), &uid, &r).await?;
            let ch = b.chapter.clamp(0, loaded.book.chapters.len().saturating_sub(1) as i64) as usize;
            let excerpt = loaded.texts(&id).get(ch).map(|t| reading::excerpt_at(t, b.offset.max(0) as usize, 120)).unwrap_or_default();
            let progress = loaded.progress(&id, ch, b.fraction);
            let label = if b.label.trim().is_empty() { loaded.book.chapters[ch].title.clone() } else { b.label };
            Ok(ok(store::add_bookmark(ctx.db(), &uid, &id, ch as i64, b.offset, progress, &label, &excerpt)?))
        }
    })
}

fn bookmark_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            if !store::delete_bookmark(ctx.db(), &uid, &id)? {
                return Err(AppError::NotFound("bookmark not found".into()));
            }
            Ok(ok(json!({ "bookmark_id": id, "deleted": true })))
        }
    })
}

/* ── Highlights ──────────────────────────────────────────── */

fn highlights_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            row(&ctx, &uid, &id)?;
            Ok(ok(json!({ "highlights": store::highlights(ctx.db(), &uid, Some(&id))? })))
        }
    })
}

fn highlight_add(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        chapter: i64,
        start: i64,
        end: i64,
        quote: String,
        note: String,
        color: String,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b: Body = json_body(req).await?;
            row(&ctx, &uid, &id)?;
            let h = store::add_highlight(
                ctx.db(),
                &uid,
                &id,
                &store::NewHighlight { chapter: b.chapter, start: b.start, end: b.end, quote: &b.quote, note: &b.note, color: &b.color },
            )?;
            Ok(ok(h))
        }
    })
}

fn highlight_update(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        note: Option<String>,
        color: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b: Body = json_body(req).await?;
            Ok(ok(store::update_highlight(ctx.db(), &uid, &id, b.note.as_deref(), b.color.as_deref())?))
        }
    })
}

fn highlight_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            if !store::delete_highlight(ctx.db(), &uid, &id)? {
                return Err(AppError::NotFound("highlight not found".into()));
            }
            Ok(ok(json!({ "highlight_id": id, "deleted": true })))
        }
    })
}

/// Markdown export of a book's highlights, and its file name.
pub async fn export_for(ctx: &PluginCtx, uid: &str, r: &BookRow) -> Result<(String, String), AppError> {
    let titles: Vec<String> = match library::load_row(r).await {
        Ok(l) => l.book.chapters.iter().map(|c| c.title.clone()).collect(),
        Err(_) => Vec::new(),
    };
    let md = store::export_markdown(r, &store::highlights(ctx.db(), uid, Some(&r.id))?, &titles);
    let name = shiny_plugin_sdk::util::filename_for_title(&format!("{} highlights", r.title), "md", "highlights");
    Ok((md, name))
}

fn highlights_export(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let r = row(&ctx, &uid, &id)?;
            let (md, name) = export_for(&ctx, &uid, &r).await?;
            let ascii: String = name.chars().map(|c| if c.is_ascii() && c != '"' { c } else { '_' }).collect();
            Response::builder()
                .header(CONTENT_TYPE, "text/markdown; charset=utf-8")
                .header(CONTENT_DISPOSITION, format!("attachment; filename=\"{ascii}\""))
                .header("x-reader-filename", book::percent_encode(&name))
                .header(CACHE_CONTROL, "no-store")
                .body(axum::body::Body::from(md))
                .map_err(|e| AppError::Internal(format!("export: {e}")))
        }
    })
}
