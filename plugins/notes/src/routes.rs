//! Notes REST routes (the window's API). Thin wrappers over [`crate::store`].

use std::sync::Arc;

use axum::extract::FromRequest;
use axum::http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::response::Response;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_path, take_query, user_id, RouteHandler};
use shiny_plugin_sdk::services::PluginCtx;

use crate::store::{self, ListQuery, NewNote, Patch};
use crate::text;

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "notes_list" => notes_list(ctx),
        "notes_create" => notes_create(ctx),
        "notes_tags" => notes_tags(ctx),
        "notes_import" => notes_import(ctx),
        "notes_empty_trash" => notes_empty_trash(ctx),
        "note_get" => note_get(ctx),
        "note_update" => note_update(ctx),
        "note_delete" => note_delete(ctx),
        "note_restore" => note_restore(ctx),
        "note_export" => note_export(ctx),
        "note_attach" => note_attach(ctx),
        "file_get" => file_get(ctx),
        _ => return None,
    })
}

async fn json_body<T: serde::de::DeserializeOwned + Default>(req: axum::extract::Request) -> Result<T, AppError> {
    let axum::Json(body) = axum::Json::<T>::from_request(req, &())
        .await
        .map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))?;
    Ok(body)
}

/* ── GET /api/notes ─────────────────────────────────────────── */

fn notes_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        view: Option<String>,
        tag: Option<String>,
        q: Option<String>,
        limit: Option<i64>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let db = ctx.db();
            // Housekeeping that needs no timer: old trash goes when listed.
            let _ = store::purge_expired(db);
            let hits = store::list(db, &uid, &ListQuery { view: q.view.clone(), tag: q.tag, q: q.q, limit: q.limit })?;
            let notes: Vec<Json> = hits
                .iter()
                .map(|h| {
                    let mut v = h.note.summary_json();
                    if let Some(s) = &h.snippet {
                        v["snippet"] = json!(s);
                    }
                    v
                })
                .collect();
            Ok(ok(json!({
                "notes": notes,
                "count": notes.len(),
                "view": store::View::parse(q.view.as_deref()).name(),
                "counts": store::view_counts(db, &uid)?,
                "search": if store::fts_enabled(db) { "fts" } else { "like" },
            })))
        }
    })
}

/* ── POST /api/notes ────────────────────────────────────────── */

fn notes_create(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        title: Option<String>,
        body: Option<String>,
        tags: Option<Json>,
        color: Option<String>,
        pinned: Option<bool>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: Body = json_body(req).await?;
            let note = store::create(
                ctx.db(),
                &uid,
                NewNote {
                    title: b.title.unwrap_or_default(),
                    body: b.body.unwrap_or_default(),
                    extra_tags: text::tags_from_value(b.tags.as_ref()),
                    color: b.color.unwrap_or_default(),
                    pinned: b.pinned.unwrap_or(false),
                },
            )?;
            Ok(ok(note.full_json()))
        }
    })
}

/* ── GET /api/notes/tags ────────────────────────────────────── */

fn notes_tags(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let tags: Vec<Json> = store::tag_counts(ctx.db(), &uid)?
                .into_iter()
                .map(|(tag, count)| json!({ "tag": tag, "count": count }))
                .collect();
            Ok(ok(json!({ "tags": tags })))
        }
    })
}

/* ── POST /api/notes/import ─────────────────────────────────── */

fn notes_import(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        name: Option<String>,
        text: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: Body = json_body(req).await?;
            let name = b.name.unwrap_or_else(|| "note.md".into());
            let note = store::import_text(ctx.db(), &uid, &name, &b.text.unwrap_or_default())?;
            Ok(ok(note.full_json()))
        }
    })
}

/* ── POST /api/notes/empty-trash ────────────────────────────── */

fn notes_empty_trash(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let n = store::empty_trash(ctx.db(), &uid)?;
            Ok(ok(json!({ "deleted": n })))
        }
    })
}

/* ── GET /api/notes/:id ─────────────────────────────────────── */

fn note_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let note = store::get(ctx.db(), &uid, &id)?.ok_or_else(|| AppError::NotFound("note not found".into()))?;
            Ok(ok(note.full_json()))
        }
    })
}

/* ── PUT /api/notes/:id ─────────────────────────────────────── */

fn note_update(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        title: Option<String>,
        body: Option<String>,
        tags: Option<Json>,
        color: Option<String>,
        pinned: Option<bool>,
        archived: Option<bool>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b: Body = json_body(req).await?;
            let note = store::update(
                ctx.db(),
                &uid,
                &id,
                Patch {
                    title: b.title,
                    body: b.body,
                    extra_tags: b.tags.as_ref().map(|v| text::tags_from_value(Some(v))),
                    color: b.color,
                    pinned: b.pinned,
                    archived: b.archived,
                },
            )?;
            Ok(ok(note.full_json()))
        }
    })
}

/* ── DELETE /api/notes/:id[?permanent=1] ────────────────────── */

fn note_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        permanent: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let permanent = matches!(q.permanent.as_deref(), Some("1") | Some("true") | Some("yes"));
            let db = ctx.db();
            if permanent {
                if !store::purge(db, &uid, &id)? {
                    return Err(AppError::NotFound("note not found".into()));
                }
                Ok(ok(json!({ "note_id": id, "deleted": true })))
            } else {
                let note = store::trash(db, &uid, &id)?;
                Ok(ok(note.summary_json()))
            }
        }
    })
}

/* ── POST /api/notes/:id/restore ────────────────────────────── */

fn note_restore(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let note = store::restore(ctx.db(), &uid, &id)?;
            Ok(ok(note.full_json()))
        }
    })
}

/* ── GET /api/notes/:id/export ──────────────────────────────── */

fn note_export(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let db = ctx.db();
            let note = store::get(db, &uid, &id)?.ok_or_else(|| AppError::NotFound("note not found".into()))?;
            let md = store::export_markdown(db, &uid, &note)?;
            let name = store::export_name(&note);
            let ascii: String = name.chars().map(|c| if c.is_ascii() && c != '"' { c } else { '_' }).collect();
            Response::builder()
                .header(CONTENT_TYPE, "text/markdown; charset=utf-8")
                .header(CONTENT_DISPOSITION, format!("attachment; filename=\"{ascii}\""))
                .header("x-notes-filename", percent(&name))
                .header(CACHE_CONTROL, "no-store")
                .body(axum::body::Body::from(md))
                .map_err(|e| AppError::Internal(format!("export: {e}")))
        }
    })
}

fn percent(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.~ ()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/* ── POST /api/notes/:id/attachments (raw body) ─────────────── */

fn note_attach(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let mime = req.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
            let name = req
                .headers()
                .get("x-file-name")
                .and_then(|v| v.to_str().ok())
                .map(unpercent)
                .unwrap_or_else(|| "picture".into());
            let bytes = axum::body::to_bytes(req.into_body(), store::MAX_ATTACHMENT + 1)
                .await
                .map_err(|_| AppError::BadRequest("the picture is too large (20 MB max)".into()))?;
            let v = store::add_attachment(ctx.db(), &uid, &id, &name, &mime, bytes.to_vec())?;
            Ok(ok(v))
        }
    })
}

fn unpercent(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/* ── GET /api/notes/files/:id ───────────────────────────────── */

fn file_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let (mime, _name, bytes) = store::get_attachment(ctx.db(), &uid, &id)?;
            Response::builder()
                .header(CONTENT_TYPE, mime)
                // A stored picture never changes: the id is new for new bytes.
                .header(CACHE_CONTROL, "private, max-age=31536000, immutable")
                .header("x-content-type-options", "nosniff")
                .body(axum::body::Body::from(bytes))
                .map_err(|e| AppError::Internal(format!("picture: {e}")))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_round_trip() {
        let n = "Città 100% (1).png";
        assert_eq!(unpercent(&percent(n)), n);
        assert_eq!(unpercent("bad%zz%4"), "bad%zz%4");
    }
}
