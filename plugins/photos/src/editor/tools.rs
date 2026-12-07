//! Photos editor tools (formerly the Image plugin): list/get/edit/export/delete images.
//!
//! Images live in the plugin-owned `images` table; the tools write through the
//! plugin's own SQLite pool (`ctx.pool()`), and apply edits via `crate::editor::ops`.

use async_trait::async_trait;
use serde_json::{json, Value};
use sqlx::SqlitePool;

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::editor::doc;

type MetaRow = (String, String, i64, i64, String); // id, title, width, height, updated_at

fn meta_json(r: &MetaRow) -> Value {
    json!({
        "image_id": r.0,
        "title": r.1,
        "width": r.2,
        "height": r.3,
        "updated_at": r.4,
    })
}

/// Resolve an `image_id` param to a real id (accepts UUID or exact title).
async fn resolve_image_id(
    pool: &SqlitePool,
    user_id: &str,
    id_or_title: Option<String>,
) -> Result<Option<String>, AppError> {
    let Some(v) = id_or_title.filter(|s| !s.trim().is_empty()) else {
        return Ok(None);
    };
    let v = v.trim();

    let by_id: Option<String> = sqlx::query_scalar(
        "SELECT id FROM images WHERE id = ?1 AND user_id = ?2",
    )
    .bind(v)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    if by_id.is_some() {
        return Ok(by_id);
    }

    let by_title: Option<String> = sqlx::query_scalar(
        "SELECT id FROM images WHERE lower(title) = lower(?1) AND user_id = ?2 \
         ORDER BY updated_at DESC LIMIT 1",
    )
    .bind(v)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(by_title)
}

/// `resolve_image_id`, or (with no `image_id` at all) the user's most
/// recently updated image, as `image_get` / `image_edit` promise the AI.
/// Never used for `image_delete`: a delete always names its image.
async fn resolve_or_latest(
    pool: &SqlitePool,
    user_id: &str,
    id_or_title: Option<String>,
) -> Result<Option<String>, AppError> {
    if id_or_title.as_deref().is_some_and(|s| !s.trim().is_empty()) {
        return resolve_image_id(pool, user_id, id_or_title).await;
    }
    Ok(sqlx::query_scalar(
        "SELECT id FROM images WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 1",
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await?)
}

/// Normalize the operations the LLM emits into an ordered list.
fn operations_param(req: &ToolRequest<'_>) -> Result<Vec<Value>, AppError> {
    if let Some(arr) = req.params.get("operations").and_then(|v| v.as_array()) {
        return Ok(arr.clone());
    }
    if let Some(obj) = req.params.get("operation") {
        return Ok(vec![obj.clone()]);
    }
    Err(AppError::BadRequest(
        "operations required: pass an array like [{\"op\":\"brightness\",\"amount\":20}]".into(),
    ))
}

/* ── image_list ─────────────────────────────────────────────── */

pub struct ImageList;

#[async_trait]
impl Tool for ImageList {
    fn name(&self) -> &str { "image_list" }
    fn aliases(&self) -> &[&str] { &["list_images", "images"] }
    fn step_label(&self) -> &str { "Listing images…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `image_list`: List the user's images. params: `{}`; returns `images` (each with `image_id`, `title`, `width`, `height`, `updated_at`) and `count`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Found {n} images")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let rows = sqlx::query_as::<_, MetaRow>(
            "SELECT id, title, width, height, updated_at FROM images \
             WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 100",
        )
        .bind(req.traveler_id)
        .fetch_all(ctx.pool().await)
        .await?;

        let images: Vec<Value> = rows.iter().map(meta_json).collect();
        Ok(ActionOutcome::ok("image_list", json!({ "images": images, "count": images.len() })))
    }
}

/* ── image_get ──────────────────────────────────────────────── */

pub struct ImageGet;

#[async_trait]
impl Tool for ImageGet {
    fn name(&self) -> &str { "image_get" }
    fn aliases(&self) -> &[&str] { &["get_image", "image_info"] }
    fn step_label(&self) -> &str { "Reading image…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `image_get`: Read one image: `image_id`, `title`, `width`, `height` (pixels, the coordinate space of crop/text/draw ops), the live `look` and `adjust` dials, the editable `objects` (text boxes, strokes, shapes, each with `id`, `kind` and `bbox` [x,y,w,h]) and `history` (`pos`, `length`, `can_undo`, `can_redo`, `labels`). params: `{ image_id?: string, fonts?: bool }`; `fonts:true` adds the installed font names for text. Without `image_id` reads the most recently used image.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("Image");
        format!("Read \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let image_id = resolve_or_latest(ctx.pool().await, req.traveler_id, req.params.param_str("image_id"))
            .await?
            .ok_or_else(|| AppError::NotFound("Image not found".into()))?;
        let fonts = req.params.param_bool("fonts").unwrap_or(false);
        let mut meta = crate::editor::routes::meta_json(ctx.db(), req.traveler_id, &image_id, fonts)?;
        if let Some(m) = meta.as_object_mut() {
            m.remove("looks");
            if fonts {
                // Names only: the model needs nothing else to pick a font.
                let names: Vec<Value> = m
                    .get("fonts")
                    .and_then(|f| f.get("fonts"))
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|f| f.get("name").cloned()).collect())
                    .unwrap_or_default();
                let default = m.get("fonts").and_then(|f| f.get("default")).cloned().unwrap_or(Value::Null);
                m.insert("fonts".into(), json!({ "names": names, "default": default }));
            }
            // Strokes can carry thousands of points: the model needs the box.
            if let Some(objs) = m.get_mut("objects").and_then(|v| v.as_array_mut()) {
                for o in objs.iter_mut() {
                    if let Some(om) = o.as_object_mut() {
                        if let Some(n) = om.get("points").and_then(|p| p.as_array()).map(|p| p.len()) {
                            om.remove("points");
                            om.insert("point_count".into(), json!(n));
                        }
                    }
                }
            }
        }
        Ok(ActionOutcome::ok("image_get", meta))
    }
}

/* ── image_edit ─────────────────────────────────────────────── */

pub struct ImageEdit;

#[async_trait]
impl Tool for ImageEdit {
    fn name(&self) -> &str { "image_edit" }
    fn aliases(&self) -> &[&str] { &["apply_effect", "apply_filter", "image_undo", "image_crop", "image_annotate"] }
    fn step_label(&self) -> &str { "Editing image…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `image_edit`: Edit an image with an ordered list of operations: tone, colour, filters and looks; geometry (`crop` with `ratio` or a box and a straighten `angle`, `straighten`, `resize` by `width`/`height`/`percent`, `rotate`, `flip_h`, `flip_v`); annotations that stay editable (`text`, `draw` freehand strokes, `arrow`/`rectangle`/`ellipse`/`line` shapes, then `update`/`move`/`delete` by object `id`, `flatten` to bake them); history (`undo`/`redo` with optional `steps`, `reset` to the original upload, itself undoable). params: `{ image_id?: string, operations: [ {op, ...}, ... ] }`; every call is one undoable step and saves. Coordinates are pixels of the current image (or percentages like \"50%\"). Without `image_id` edits the most recently used image. Deterministic edits only: for AI re-renders use the core `generate_image` tool. See the skills doc for every operation.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("Image");
        let n = data.get("operations_applied").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Applied {n} operations to \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let operations = operations_param(&req)?;
        let image_id = resolve_or_latest(ctx.pool().await, req.traveler_id, req.params.param_str("image_id"))
            .await?
            .ok_or_else(|| AppError::NotFound("Image not found".into()))?;
        let db = ctx.db();

        let title: Option<String> = sqlx::query_scalar(
            "SELECT title FROM images WHERE id = ?1 AND user_id = ?2",
        )
        .bind(&image_id)
        .bind(req.traveler_id)
        .fetch_optional(ctx.pool().await)
        .await?;
        let title = title.ok_or_else(|| AppError::NotFound("Image not found".into()))?;

        let res = match doc::apply_request(db, req.traveler_id, &image_id, &operations, true) {
            Ok(r) => r,
            Err(AppError::BadRequest(m)) => return Ok(ActionOutcome::error("image_edit", m)),
            Err(e) => return Err(e),
        };
        let objects: Vec<Value> = res
            .objects
            .iter()
            .map(|o| json!({ "id": o["id"], "kind": o["kind"], "bbox": o["bbox"], "text": o.get("text").cloned().unwrap_or(Value::Null) }))
            .collect();

        Ok(ActionOutcome::ok(
            "image_edit",
            json!({
                "image_id": image_id,
                "title": title,
                "width": res.w,
                "height": res.h,
                "look": res.look,
                "objects": objects,
                "history": { "pos": res.history["pos"], "length": res.history["length"], "can_undo": res.history["can_undo"], "can_redo": res.history["can_redo"] },
                "operations_applied": operations.len(),
            }),
        ))
    }
}

/* ── image_export ───────────────────────────────────────────── */

/// The user's files home (Linux-user mode: the real OS home).
fn home_dir(user_id: &str, os_home: Option<&str>) -> std::path::PathBuf {
    match os_home.map(str::trim).filter(|h| !h.is_empty()) {
        Some(h) => std::path::PathBuf::from(h),
        None => {
            let base = std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_else(|| ".".into());
            base.join(".shiny").join("home").join(shiny_plugin_sdk::util::sanitize_user(user_id))
        }
    }
}

/// A free file name in `dir`: `name.ext`, then `name 2.ext`, …
fn free_name(dir: &std::path::Path, stem: &str, ext: &str) -> String {
    let first = format!("{stem}.{ext}");
    if !dir.join(&first).exists() {
        return first;
    }
    (2..1000)
        .map(|n| format!("{stem} {n}.{ext}"))
        .find(|n| !dir.join(n).exists())
        .unwrap_or_else(|| format!("{stem} {}.{ext}", crate::editor::history::now_ms()))
}

pub struct ImageExport;

#[async_trait]
impl Tool for ImageExport {
    fn name(&self) -> &str { "image_export" }
    fn aliases(&self) -> &[&str] { &["export_image", "save_image_as", "image_save_copy"] }
    fn step_label(&self) -> &str { "Saving a copy…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `image_export`: Save a copy of the edited image (dials, look and annotations flattened) as a file in the user's Pictures folder; the image itself stays editable. params: `{ image_id?: string, format?: \"png\"|\"jpeg\"|\"webp\", quality?: 1-100 (JPEG, default 90), name?: string }`; returns the saved `path` (relative to the home).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let path = data.get("path").and_then(|v| v.as_str()).unwrap_or("Pictures");
        format!("Saved {path}")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let image_id = resolve_or_latest(ctx.pool().await, req.traveler_id, req.params.param_str("image_id"))
            .await?
            .ok_or_else(|| AppError::NotFound("Image not found".into()))?;
        let fname = req.params.param_str("format").unwrap_or_else(|| "png".into());
        let Some(format) = crate::editor::export::Format::parse(&fname) else {
            return Ok(ActionOutcome::error("image_export", format!("Unknown format \"{fname}\": use png, jpeg or webp")));
        };
        let quality = req.params.param_f64("quality").unwrap_or(90.0).clamp(1.0, 100.0) as u8;
        let d = doc::load_for_render(ctx.db(), req.traveler_id, &image_id)?;
        let raw = doc::visible(&d)?;
        let bytes = crate::editor::export::encode(&raw, d.w, d.h, format, quality)?;

        let stem_src = req.params.param_str("name").filter(|n| !n.trim().is_empty()).unwrap_or_else(|| d.title.clone());
        let base = shiny_plugin_sdk::util::filename_for_title(&stem_src, format.ext(), "image");
        let stem = base.strip_suffix(&format!(".{}", format.ext())).unwrap_or(&base).to_string();
        let home = home_dir(req.user_id, req.os_home);
        let dir = home.join("Pictures");
        tokio::fs::create_dir_all(&dir).await.map_err(|e| AppError::Internal(format!("could not create Pictures: {e}")))?;
        let name = free_name(&dir, &stem, format.ext());
        tokio::fs::write(dir.join(&name), &bytes).await.map_err(|e| AppError::Internal(format!("could not save the file: {e}")))?;
        Ok(ActionOutcome::ok(
            "image_export",
            json!({
                "image_id": image_id,
                "title": d.title,
                "path": format!("Pictures/{name}"),
                "format": format.ext(),
                "width": d.w,
                "height": d.h,
                "bytes": bytes.len(),
            }),
        ))
    }
}

/* ── image_delete ───────────────────────────────────────────── */

pub struct ImageDelete;

#[async_trait]
impl Tool for ImageDelete {
    fn name(&self) -> &str { "image_delete" }
    fn aliases(&self) -> &[&str] { &["delete_image", "remove_image"] }
    fn step_label(&self) -> &str { "Deleting image…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `image_delete`: Permanently delete an image. params: `{ image_id: string, confirm: true }`; requires `confirm:true`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("Image");
        format!("Deleted \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let image_id = resolve_image_id(ctx.pool().await, req.traveler_id, req.params.param_str("image_id"))
            .await?
            .ok_or_else(|| AppError::NotFound("Image not found".into()))?;

        if !req.params.param_bool("confirm").unwrap_or(false) {
            return Ok(ActionOutcome::error(
                "image_delete",
                "refusing: deleting an image is permanent. Only call image_delete with \
                 {\"confirm\":true} when the user explicitly asks to delete the image.",
            ));
        }

        let title: Option<String> = sqlx::query_scalar(
            "SELECT title FROM images WHERE id = ?1 AND user_id = ?2",
        )
        .bind(&image_id)
        .bind(req.traveler_id)
        .fetch_optional(ctx.pool().await)
        .await?;

        let result = sqlx::query("DELETE FROM images WHERE id = ?1 AND user_id = ?2")
            .bind(&image_id)
            .bind(req.traveler_id)
            .execute(ctx.pool().await)
            .await?;
        if result.rows_affected() == 0 {
            return Ok(ActionOutcome::error("image_delete", "Image not found"));
        }
        Ok(ActionOutcome::ok("image_delete", json!({ "image_id": image_id, "title": title.unwrap_or_default() })))
    }
}
