//! Word plugin REST routes — served through the plugin's `RouteSpec`s.
//!
//! Content is stored as `.odt`; the window exchanges HTML. Import reads
//! `.docx`/`.odt`/`.rtf`/`.md`/`.html`/`.txt`, export composes the document
//! with its [`Design`] and writes `.docx`/`.pdf`/`.odt`/`.md`/`.html`
//! (see `engine.rs`).
//!
//! DB access goes through the SDK's **synchronous** `ctx.db()` (no async
//! worker threads), so prepare/bind/step/finalize all run on the plugin's
//! single runtime thread.

use std::sync::Arc;

use axum::extract::FromRequest;
use axum::http::header::{CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::response::Response;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::db::Value;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::util::{as_text, clean_title, filename_for_title};
use shiny_plugin_sdk::routes::{bridged_route, RouteHandler, path_params_from_request, ok, user_id, take_query, take_path};
use shiny_plugin_sdk::services::PluginCtx;

use std::sync::{Mutex, OnceLock};

use crate::engine::{self, Design, Format, Preview};
use crate::extras::{self, Extras};
use crate::templates;
/// Largest imported document accepted into memory.
const MAX_UPLOAD: usize = 64 * 1024 * 1024;

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "doc_list" => doc_list(ctx),
        "doc_create" => doc_create(ctx),
        "doc_get" => doc_get(ctx),
        "doc_save" => doc_save(ctx),
        "doc_delete" => doc_delete(ctx),
        "doc_export" => doc_export(ctx),
        "doc_import" => doc_import(ctx),
        "doc_picture" => doc_picture(),
        "doc_design" => doc_design(ctx),
        "doc_pages" => doc_pages(ctx),
        "doc_opened" => doc_opened(ctx),
        "doc_page" => doc_page(ctx),
        "doc_font" => doc_font(),
        _ => return None,
    })
}

/* ── helpers ────────────────────────────────────────────────── */
fn as_blob(v: &Value) -> Vec<u8> {
    match v {
        Value::Blob(b) => b.clone(),
        _ => Vec::new(),
    }
}

/* ── handlers ───────────────────────────────────────────────── */

fn doc_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let rows = ctx.db().query(
                "SELECT id, title, updated_at FROM documents \
                 WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 200",
                &[Value::text(&uid)],
            )?;
            let docs: Vec<Json> = rows
                .iter()
                .map(|r| json!({ "id": as_text(&r[0]), "title": as_text(&r[1]), "updated_at": as_text(&r[2]) }))
                .collect();
            Ok(ok(json!(docs)))
        }
    })
}

fn doc_create(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Create {
        title: Option<String>,
        html: Option<String>,
        /// A starting document (`templates.rs`): its design comes with it.
        template: Option<String>,
        /// The language the window writes in, for the template's design.
        lang: Option<String>,
    }

    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let axum::Json(body) = axum::Json::<Create>::from_request(req, &())
                .await
                .map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))?;
            let title = clean_title(body.title.as_deref().unwrap_or("Untitled"));
            let html = body.html.unwrap_or_default();
            let design = match body.template.as_deref().filter(|t| !t.trim().is_empty()) {
                Some(t) => templates::find(t)
                    .ok_or_else(|| AppError::BadRequest(format!("Unknown template \"{t}\" — use one of: {}", templates::ids())))?
                    .design(body.lang.as_deref().unwrap_or("")),
                None => Design::default(),
            };
            let odt_bytes = engine::html_to_odt(&html)?;
            let id = uuid::Uuid::new_v4().to_string();

            ctx.db().execute(
                "INSERT INTO documents (id, user_id, title, odt, design, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'), datetime('now'))",
                &[Value::text(&id), Value::text(&uid), Value::text(&title), Value::blob(odt_bytes), Value::text(design.to_json())],
            )?;
            crate::search::refresh(&ctx, &uid, &id);

            Ok(ok(json!({ "id": id, "title": title, "updated_at": "now" })))
        }
    })
}

fn doc_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let rows = ctx.db().query(
                "SELECT title, odt, updated_at, design FROM documents WHERE id = ?1 AND user_id = ?2",
                &[Value::text(&id), Value::text(&uid)],
            )?;
            let row = rows.first().ok_or_else(|| AppError::NotFound("Document not found".into()))?;
            let title = as_text(&row[0]);
            let odt = as_blob(&row[1]);
            let (html, extras) = blocking(move || engine::odt_to_html(&odt)).await?;
            let updated_at = as_text(&row[2]);
            let design = Design::from_json(&as_text(&row[3]));
            let page = engine::page_json(&design);
            Ok(ok(json!({
                "id": id, "title": title, "html": html, "updated_at": updated_at, "design": design, "page": page,
                "notes": extras.notes, "comments": extras.comments,
            })))
        }
    })
}

/// Run a document conversion off the plugin's single runtime thread, so a
/// long document being saved (every autosave converts it whole) does not hold
/// up the plugin's other requests. The closure only receives owned data,
/// never `ctx.db()`.
async fn blocking<T, F>(f: F) -> Result<T, AppError>
where
    F: FnOnce() -> Result<T, AppError> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| AppError::Internal(format!("document conversion task failed: {e}")))?
}

fn doc_save(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Save {
        title: Option<String>,
        html: Option<String>,
        /// The notes and comments the HTML's markers point to (`extras.rs`).
        notes: Vec<extras::Note>,
        comments: Vec<extras::Comment>,
    }

    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let axum::Json(body) = axum::Json::<Save>::from_request(req, &())
                .await
                .map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))?;
            let html = body.html.unwrap_or_default();
            let extras = Extras { notes: body.notes, comments: body.comments };

            let current = ctx.db().query(
                "SELECT title FROM documents WHERE id = ?1 AND user_id = ?2",
                &[Value::text(&id), Value::text(&uid)],
            )?;
            let title = match body.title {
                Some(t) => clean_title(&t),
                None => current
                    .first()
                    .map(|r| as_text(&r[0]))
                    .filter(|t| !t.is_empty())
                    .unwrap_or_else(|| "Untitled".into()),
            };
            let odt_bytes = blocking(move || engine::write(&engine::html_to_doc(&html), &extras)).await?;

            let changed = ctx.db().execute(
                "UPDATE documents SET title = ?1, odt = ?2, updated_at = datetime('now') \
                 WHERE id = ?3 AND user_id = ?4",
                &[Value::text(&title), Value::blob(odt_bytes), Value::text(&id), Value::text(&uid)],
            )?;
            if changed == 0 {
                return Err(AppError::NotFound("Document not found".into()));
            }
            crate::search::refresh(&ctx, &uid, &id);
            Ok(ok(json!({ "success": true })))
        }
    })
}

fn doc_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let changed = ctx.db().execute(
                "DELETE FROM documents WHERE id = ?1 AND user_id = ?2",
                &[Value::text(&id), Value::text(&uid)],
            )?;
            if changed == 0 {
                return Err(AppError::NotFound("Document not found".into()));
            }
            crate::search::gone(&uid, &id);
            Ok(ok(json!({ "success": true })))
        }
    })
}

fn doc_export(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ExportQuery {
        /// `odt` (default), `docx`, `pdf`, `md`, `html`, `rtf`, `txt`.
        format: Option<String>,
    }

    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let (q, _req) = take_query::<ExportQuery>(req).await?;
            let format = match q.format.as_deref().filter(|f| !f.trim().is_empty()) {
                None => Format::Odt,
                Some(f) => Format::parse(f).ok_or_else(|| AppError::BadRequest(format!("Unknown export format: {f}")))?,
            };
            let rows = ctx.db().query(
                "SELECT title, odt, design FROM documents WHERE id = ?1 AND user_id = ?2",
                &[Value::text(&id), Value::text(&uid)],
            )?;
            let row = rows.first().ok_or_else(|| AppError::NotFound("Document not found".into()))?;
            let title = as_text(&row[0]);
            let design = Design::from_json(&as_text(&row[2]));
            let odt = as_blob(&row[1]);
            let t = title.clone();
            let bytes = blocking(move || export_document(&t, &odt, &design, format)).await?;
            let filename = filename_for_title(&title, format.ext(), "document");
            Response::builder()
                .header(CONTENT_TYPE, format.mime())
                .header(CONTENT_DISPOSITION, format!("attachment; filename=\"{}\"", filename.replace('"', "")))
                .body(axum::body::Body::from(bytes))
                .map_err(|e| AppError::Internal(format!("Export failed: {e}")))
        }
    })
}

/// The stored content composed with its design, written as `format`. A plain
/// design exported as `.odt` is the stored file itself.
pub fn export_document(title: &str, odt: &[u8], design: &Design, format: Format) -> Result<Vec<u8>, AppError> {
    if format == Format::Odt && design.is_plain() {
        return Ok(odt.to_vec());
    }
    let (content, extras) = engine::read(odt)?;
    engine::export_content(&content, &extras, title, design, format)
}

/// The window opened this document: it becomes the agent's default target.
fn doc_opened(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let changed = ctx.db().execute(
                "UPDATE documents SET opened_at = datetime('now') WHERE id = ?1 AND user_id = ?2",
                &[Value::text(&id), Value::text(&uid)],
            )?;
            if changed == 0 {
                return Err(AppError::NotFound("Document not found".into()));
            }
            Ok(ok(json!({ "success": true })))
        }
    })
}

/* ── Preview ────────────────────────────────────────────────── */

/// Composed and laid-out documents, keyed by id, valid for one
/// (updated_at, design) pair: listing the pages and fetching each one lay
/// the document out once.
type PreviewCache = Mutex<Vec<(String, String, Arc<Preview>)>>;
static PREVIEWS: OnceLock<PreviewCache> = OnceLock::new();
const PREVIEW_CACHE: usize = 4;

fn preview_for(ctx: &PluginCtx, uid: &str, id: &str) -> Result<Arc<Preview>, AppError> {
    let rows = ctx.db().query(
        "SELECT title, odt, design, updated_at FROM documents WHERE id = ?1 AND user_id = ?2",
        &[Value::text(id), Value::text(uid)],
    )?;
    let row = rows.first().ok_or_else(|| AppError::NotFound("Document not found".into()))?;
    let title = as_text(&row[0]);
    let design_json = as_text(&row[2]);
    let key = format!("{}|{}|{}", as_text(&row[3]), title, design_json);
    let cache = PREVIEWS.get_or_init(|| Mutex::new(Vec::new()));
    if let Some(hit) = cache.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(i, k, _)| i == id && *k == key) {
        return Ok(hit.2.clone());
    }
    let content = engine::odt_to_doc(&as_blob(&row[1]))?;
    let preview = Arc::new(Preview::new(&content, &title, &Design::from_json(&design_json)));
    let mut c = cache.lock().unwrap_or_else(|e| e.into_inner());
    c.retain(|(i, _, _)| i != id);
    c.insert(0, (id.to_string(), key, preview.clone()));
    c.truncate(PREVIEW_CACHE);
    Ok(preview)
}

fn doc_pages(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let preview = preview_for(&ctx, &uid, &id)?;
            let pages: Vec<Json> = preview.pages().into_iter().map(|(w, h)| json!({ "w": w, "h": h })).collect();
            Ok(ok(json!({ "count": pages.len(), "pages": pages })))
        }
    })
}

fn doc_page(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct PageQuery {
        scale: Option<f32>,
    }

    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let params = path_params_from_request(&req).ok_or_else(|| AppError::BadRequest("no path parameter found".into()))?;
            let get = |k: &str| params.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
            let id = get("id").ok_or_else(|| AppError::BadRequest("missing document id".into()))?;
            let n: usize = get("n")
                .and_then(|v| v.parse().ok())
                .filter(|n| *n >= 1)
                .ok_or_else(|| AppError::BadRequest("page must be a number from 1".into()))?;
            let (q, _req) = take_query::<PageQuery>(req).await?;
            let preview = preview_for(&ctx, &uid, &id)?;
            let png = preview.page_png(n - 1, q.scale.unwrap_or(1.5))?;
            Response::builder()
                .header(CONTENT_TYPE, "image/png")
                .header("Cache-Control", "private, no-store")
                .body(axum::body::Body::from(png))
                .map_err(|e| AppError::Internal(format!("Preview failed: {e}")))
        }
    })
}

/// The fonts WordCraft bundles (OFL), for the window's page: public, same
/// origin, immutable.
fn doc_font() -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        let name = take_path(&req)?;
        let bytes = engine::font_file(&name).ok_or_else(|| AppError::NotFound("No such font".into()))?;
        Response::builder()
            .header(CONTENT_TYPE, "font/ttf")
            .header("Cache-Control", "public, max-age=31536000, immutable")
            .body(axum::body::Body::from(bytes))
            .map_err(|e| AppError::Internal(format!("Font failed: {e}")))
    })
}

fn doc_design(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let axum::Json(design) = axum::Json::<Design>::from_request(req, &())
                .await
                .map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))?;
            design.validate()?;
            let changed = ctx.db().execute(
                "UPDATE documents SET design = ?1, updated_at = datetime('now') WHERE id = ?2 AND user_id = ?3",
                &[Value::text(design.to_json()), Value::text(&id), Value::text(&uid)],
            )?;
            if changed == 0 {
                return Err(AppError::NotFound("Document not found".into()));
            }
            let page = engine::page_json(&design);
            Ok(ok(json!({ "success": true, "design": design, "page": page })))
        }
    })
}

/// Largest picture accepted for insertion.
const MAX_PICTURE: usize = 32 * 1024 * 1024;

/// A picture to insert: the uploaded file as the `<img>` the editor takes,
/// prepared by the same rules as the AI's pictures (`engine::picture_html`:
/// small PNG/JPEG kept, the rest scaled to 1600 px and re-encoded — PNG when
/// it has transparency — at most the text width).
fn doc_picture() -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        let _uid = user_id(&req)?;
        let (data, original_name) = shiny_plugin_sdk::read_upload_file(req, MAX_PICTURE).await?;
        let alt = original_name
            .as_deref()
            .map(|n| n.rsplit_once('.').map(|(s, _)| s).unwrap_or(n).to_string())
            .unwrap_or_default();
        let html = blocking(move || engine::picture_html(&data, &alt, 100.0)).await?;
        Ok(ok(json!({ "html": html })))
    })
}

fn doc_import(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ImportQuery {
        name: Option<String>,
    }

    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, req) = take_query::<ImportQuery>(req).await?;
            let (data, original_name) = shiny_plugin_sdk::read_upload_file(req, MAX_UPLOAD).await?;

            let file_name = original_name.clone().unwrap_or_default();
            let stem = original_name
                .as_deref()
                .map(|n| n.rsplit_once('.').map(|(s, _)| s).unwrap_or(n))
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("Imported document");
            let title = clean_title(q.name.as_deref().unwrap_or(stem));

            // Any readable format becomes .odt content; an .odt is kept as is.
            let (doc, extras) = engine::import(&file_name, &data)?;
            let is_odt = Format::parse(file_name.rsplit_once('.').map(|(_, e)| e).unwrap_or("")) == Some(Format::Odt);
            let odt_bytes = if is_odt { data } else { engine::write(&doc, &extras)? };
            let id = uuid::Uuid::new_v4().to_string();
            ctx.db().execute(
                "INSERT INTO documents (id, user_id, title, odt, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, datetime('now'), datetime('now'))",
                &[Value::text(&id), Value::text(&uid), Value::text(&title), Value::blob(odt_bytes)],
            )?;
            crate::search::refresh(&ctx, &uid, &id);

            Ok(ok(json!({ "id": id, "title": title })))
        }
    })
}
