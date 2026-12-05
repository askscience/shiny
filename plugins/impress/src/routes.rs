//! Impress plugin REST routes, served through the plugin's `RouteSpec`s.
//! DB access via the SDK's synchronous `ctx.db()` (see `store.rs`).

use std::sync::Arc;

use axum::extract::FromRequest;
use axum::http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::response::Response;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::db::Value;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::odp;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_path, take_query, user_id, RouteHandler};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::{as_int, as_text, clean_title, filename_for_title};

use crate::model::{self, DeckSlide, MAX_SLIDES};
use crate::package;
use crate::store::{self, Format};

/// Largest imported deck accepted into memory.
const MAX_UPLOAD: usize = 128 * 1024 * 1024;

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "deck_list" => deck_list(ctx),
        "deck_create" => deck_create(ctx),
        "deck_get" => deck_get(ctx),
        "deck_save" => deck_save(ctx),
        "deck_patch" => deck_patch(ctx),
        "deck_delete" => deck_delete(ctx),
        "deck_export" => deck_export(ctx),
        "deck_import" => deck_import(ctx),
        "media_upload" => media_upload(ctx),
        "media_get" => media_get(ctx),
        _ => return None,
    })
}

fn json_body<T: serde::de::DeserializeOwned + Default>(v: Result<axum::Json<T>, axum::extract::rejection::JsonRejection>) -> Result<T, AppError> {
    v.map(|axum::Json(b)| b).map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))
}

fn canonical(slides: Vec<DeckSlide>) -> Vec<DeckSlide> {
    slides.into_iter().map(model::canonical_slide).collect()
}

/* ── handlers ───────────────────────────────────────────────── */

fn deck_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            // Only the list metadata: the slide count and the first slide
            // (kept by triggers, see migrations/002), never the slides JSON.
            let rows = ctx.db().query(
                "SELECT id, title, slide_count, theme, updated_at, cover FROM presentations \
                 WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 200",
                &[Value::text(&uid)],
            )?;
            let decks: Vec<Json> = rows
                .iter()
                .map(|r| {
                    let cover = serde_json::from_str::<DeckSlide>(&as_text(&r[5])).ok().map(model::canonical_slide);
                    json!({
                        "id": as_text(&r[0]),
                        "title": as_text(&r[1]),
                        "slide_count": (as_int(&r[2]).max(0) as usize).min(MAX_SLIDES),
                        "theme": as_text(&r[3]),
                        "updated_at": as_text(&r[4]),
                        "cover": cover,
                    })
                })
                .collect();
            Ok(ok(json!(decks)))
        }
    })
}

fn deck_create(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Create {
        title: Option<String>,
        theme: Option<String>,
        slides: Option<Vec<DeckSlide>>,
    }

    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: Create = json_body(axum::Json::<Create>::from_request(req, &()).await)?;
            let title = clean_title(body.title.as_deref().unwrap_or("Untitled"));
            let theme = odp::normalize_theme(body.theme.as_deref().unwrap_or("aurora"));
            let slides = canonical(body.slides.unwrap_or_default());
            let id = store::insert(&ctx, &uid, &title, &theme, &slides)?;
            Ok(ok(json!({ "id": id, "title": title, "theme": theme, "aspect": "16x9", "slides": slides, "updated_at": store::updated_at(&ctx, &uid, &id)? })))
        }
    })
}

fn deck_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let d = store::load(&ctx, &uid, &id)?;
            Ok(ok(json!({ "id": d.id, "title": d.title, "theme": d.theme, "aspect": d.aspect, "slides": d.slides, "updated_at": d.updated_at })))
        }
    })
}

fn deck_save(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Save {
        title: Option<String>,
        theme: Option<String>,
        slides: Option<Vec<DeckSlide>>,
    }

    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let body: Save = json_body(axum::Json::<Save>::from_request(req, &()).await)?;
            let slides = canonical(body.slides.unwrap_or_default());
            model::validate_slides(&slides)?;
            let current = ctx.db().query(
                "SELECT title, theme FROM presentations WHERE id = ?1 AND user_id = ?2",
                &[Value::text(&id), Value::text(&uid)],
            )?;
            let cur = current.first().ok_or_else(|| AppError::NotFound("Presentation not found".into()))?;
            let title = body.title.unwrap_or_else(|| as_text(&cur[0]));
            let theme = body.theme.unwrap_or_else(|| as_text(&cur[1]));
            store::save(&ctx, &uid, &id, &title, &theme, &slides)?;
            Ok(ok(json!({ "success": true, "updated_at": store::updated_at(&ctx, &uid, &id)? })))
        }
    })
}

/// Autosave of the changed slides only. `count` is the slide count the
/// client's changes are based on: when the stored deck has another count
/// (an AI edit, another window) the answer is `{ stale: true }` and the
/// client saves the whole deck instead.
fn deck_patch(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize)]
    struct Change {
        index: usize,
        slide: DeckSlide,
    }
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Patch {
        title: Option<String>,
        theme: Option<String>,
        count: Option<usize>,
        changes: Vec<Change>,
    }

    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let body: Patch = json_body(axum::Json::<Patch>::from_request(req, &()).await)?;
            let mut deck = store::load(&ctx, &uid, &id)?;
            if body.count.is_some_and(|c| c != deck.slides.len()) || body.changes.iter().any(|c| c.index >= deck.slides.len()) {
                return Ok(ok(json!({ "stale": true })));
            }
            for c in body.changes {
                deck.slides[c.index] = model::canonical_slide(c.slide);
            }
            let title = body.title.unwrap_or(deck.title);
            let theme = body.theme.unwrap_or(deck.theme);
            store::save(&ctx, &uid, &id, &title, &theme, &deck.slides)?;
            Ok(ok(json!({ "success": true, "updated_at": store::updated_at(&ctx, &uid, &id)? })))
        }
    })
}

fn deck_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let changed = ctx.db().execute(
                "DELETE FROM presentations WHERE id = ?1 AND user_id = ?2",
                &[Value::text(&id), Value::text(&uid)],
            )?;
            if changed == 0 {
                return Err(AppError::NotFound("Presentation not found".into()));
            }
            Ok(ok(json!({ "success": true })))
        }
    })
}

fn deck_export(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        format: Option<String>,
    }

    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let format = Format::parse(q.format.as_deref().unwrap_or("odp")).ok_or_else(|| AppError::BadRequest("format must be odp or pptx".into()))?;
            let deck = store::load(&ctx, &uid, &id)?;
            let bytes = store::export(&ctx, &uid, &deck, format)?;
            let filename = filename_for_title(&deck.title, format.ext(), "presentation");
            Response::builder()
                .header(CONTENT_TYPE, format.mime())
                .header(CONTENT_DISPOSITION, format!("attachment; filename=\"{}\"", filename.replace('"', "")))
                .body(axum::body::Body::from(bytes))
                .map_err(|e| AppError::Internal(format!("Export failed: {e}")))
        }
    })
}

fn deck_import(ctx: Arc<PluginCtx>) -> RouteHandler {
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
            let stem = original_name
                .as_deref()
                .map(|n| n.rsplit_once('.').map(|(s, _)| s).unwrap_or(n).to_string())
                .unwrap_or_else(|| "Imported presentation".into());
            let title = q.name.unwrap_or(stem);
            let (id, title, count) = store::import(&ctx, &uid, &data, &title)?;
            Ok(ok(json!({ "id": id, "title": title, "count": count })))
        }
    })
}

/// Store a picture for a deck; the window then places `src` on a slide.
fn media_upload(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let deck_id = take_path(&req)?;
            // The deck must be the user's.
            store::updated_at(&ctx, &uid, &deck_id).ok().filter(|u| !u.is_empty()).ok_or_else(|| AppError::NotFound("Presentation not found".into()))?;
            let (data, name) = shiny_plugin_sdk::read_upload_file(req, package::MAX_PICTURE + 1024).await?;
            let pic = package::picture_from_bytes(data)?;
            let id = store::store_picture(&ctx, &uid, &deck_id, &pic, name.as_deref().unwrap_or(""))?;
            Ok(ok(json!({ "id": id, "src": format!("media:{id}"), "mime": pic.mime, "width": pic.width, "height": pic.height })))
        }
    })
}

fn media_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let pic = store::picture(&ctx, &uid, &id)?;
            Response::builder()
                .header(CONTENT_TYPE, pic.mime)
                // A media id never changes its bytes.
                .header(CACHE_CONTROL, "private, max-age=31536000, immutable")
                .body(axum::body::Body::from(pic.bytes))
                .map_err(|e| AppError::Internal(format!("picture: {e}")))
        }
    })
}
