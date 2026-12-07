//! PDF plugin tools: read/list/rotate/reorder/merge/annotate/delete PDFs.
//!
//! Writing documents is Word's job (`doc_create`, then `doc_export` to pdf);
//! `pdf_to_word` moves a document written in the old PDF editor to Word.
//!
//! PDFs live in the plugin-owned `pdf_documents` table as real .pdf bytes
//! (read and edited by the plugin's own lopdf-based engine). All work goes through the SDK's
//! synchronous `ctx.db()` accessor — no async worker threads.

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::db::Value as DbValue;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::util::{as_text};
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::ops;
fn as_int(v: &DbValue) -> i64 {
    match v {
        DbValue::Int(n) => *n,
        _ => 0,
    }
}

fn as_blob(v: &DbValue) -> Vec<u8> {
    match v {
        DbValue::Blob(b) => b.clone(),
        _ => Vec::new(),
    }
}

fn last_pdf_id(ctx: &PluginCtx, user_id: &str) -> Result<Option<String>, AppError> {
    let rows = ctx.db().query(
        "SELECT id FROM pdf_documents WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 1",
        &[DbValue::text(user_id)],
    )?;
    Ok(rows.first().map(|r| as_text(&r[0])))
}

/// Resolve an optional `pdf_id` to a concrete one (most recent fallback).
fn resolve_pdf_id(ctx: &PluginCtx, user_id: &str, given: Option<String>) -> Result<String, AppError> {
    match given {
        Some(id) if !id.trim().is_empty() => Ok(id),
        _ => last_pdf_id(ctx, user_id)?
            .ok_or_else(|| AppError::BadRequest("No PDF yet — import or create one first".into())),
    }
}

/// Load a PDF's (title, bytes) for a user.
fn load_pdf(ctx: &PluginCtx, user_id: &str, id: &str) -> Result<(String, Vec<u8>), AppError> {
    let rows = ctx.db().query(
        "SELECT title, bytes FROM pdf_documents WHERE id = ?1 AND user_id = ?2",
        &[DbValue::text(id), DbValue::text(user_id)],
    )?;
    let row = rows.first().ok_or_else(|| AppError::NotFound("PDF not found".into()))?;
    Ok((as_text(&row[0]), as_blob(&row[1])))
}

/// Replace a document's bytes (keeping the previous version for undo) and
/// refresh its cached page count.
fn commit(ctx: &PluginCtx, user_id: &str, id: &str, bytes: Vec<u8>, label: &str) -> Result<usize, AppError> {
    let count = ops::page_count(&bytes)?;
    crate::store::commit(ctx, user_id, id, bytes, count, label)
}

fn doc_summary_json(row: &[DbValue]) -> Value {
    json!({ "pdf_id": as_text(&row[0]), "title": as_text(&row[1]), "page_count": as_int(&row[2]), "updated_at": as_text(&row[3]) })
}

/* ── pdf_list ───────────────────────────────────────────────── */

pub struct PdfList;

#[async_trait]
impl Tool for PdfList {
    fn name(&self) -> &str { "pdf_list" }
    fn aliases(&self) -> &[&str] { &["list_pdfs", "pdfs"] }
    fn step_label(&self) -> &str { "Listing PDFs…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `pdf_list` — List the user's PDFs. params: `{}` — returns `pdf_id`, `title`, `page_count`, `updated_at` per document.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Found {n} PDFs")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let rows = ctx.db().query(
            "SELECT id, title, page_count, updated_at FROM pdf_documents \
             WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 100",
            &[DbValue::text(req.traveler_id)],
        )?;
        let docs: Vec<Value> = rows.iter().map(|r| doc_summary_json(r)).collect();
        Ok(ActionOutcome::ok("pdf_list", json!({ "documents": docs, "count": docs.len() })))
    }
}

/* ── pdf_read ───────────────────────────────────────────────── */

pub struct PdfRead;

#[async_trait]
impl Tool for PdfRead {
    fn name(&self) -> &str { "pdf_read" }
    fn aliases(&self) -> &[&str] { &["read_pdf", "open_pdf"] }
    fn step_label(&self) -> &str { "Reading PDF…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `pdf_read` — Read a PDF's text. params: `{ pdf_id?: string, page?: number }` — omit `page` to read every page (joined). Returns `content` and `page_count`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("PDF");
        format!("Read \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = resolve_pdf_id(ctx, req.traveler_id, req.params.param_str("pdf_id"))?;
        let (title, bytes) = load_pdf(ctx, req.traveler_id, &id)?;
        let total = ops::page_count(&bytes)?;

        let content = match req.params.param_u32("page") {
            Some(p) => ops::extract_text(&bytes, p as usize)?,
            None => {
                let mut joined = String::new();
                for (p, t) in ops::extract_all_text(&bytes)?.into_iter().enumerate() {
                    if !t.trim().is_empty() {
                        if !joined.is_empty() { joined.push_str("\n\n"); }
                        joined.push_str(&format!("--- Page {} ---\n", p + 1));
                        joined.push_str(&t);
                    }
                }
                joined
            }
        };

        Ok(ActionOutcome::ok("pdf_read", json!({
            "pdf_id": id,
            "title": title,
            "content": content,
            "page_count": total,
        })))
    }
}

/* ── pdf_rotate ─────────────────────────────────────────────── */

pub struct PdfRotate;

#[async_trait]
impl Tool for PdfRotate {
    fn name(&self) -> &str { "pdf_rotate" }
    fn aliases(&self) -> &[&str] { &["rotate_pdf", "rotate_pages"] }
    fn step_label(&self) -> &str { "Rotating pages…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `pdf_rotate` — Rotate page(s). params: `{ pdf_id?: string, pages?: number[], degrees: number, all?: boolean }` — degrees must be a multiple of 90 (positive = clockwise, negative = counter-clockwise). Omit `pages` (or set `all`) to rotate every page.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("PDF");
        format!("Rotated \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = resolve_pdf_id(ctx, req.traveler_id, req.params.param_str("pdf_id"))?;
        // `param_u32` would turn -90 into "missing" and rotate the wrong way.
        let degrees = req.params.get("degrees")
            .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)).or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())))
            .unwrap_or(90) as i32;
        if degrees % 90 != 0 {
            return Err(AppError::BadRequest("degrees must be a multiple of 90".into()));
        }
        let (title, bytes) = load_pdf(ctx, req.traveler_id, &id)?;
        let pages: Option<Vec<usize>> = req.params.get("pages").and_then(|v| v.as_array()).map(|a| {
            a.iter().filter_map(|v| v.as_u64()).map(|n| n as usize).collect()
        });
        let all = req.params.param_bool("all").unwrap_or(false);
        let new_bytes = if all || pages.as_ref().map_or(true, |p| p.is_empty()) {
            ops::rotate(&bytes, None, degrees)?
        } else {
            ops::rotate(&bytes, Some(pages.as_ref().unwrap()), degrees)?
        };
        let count = commit(ctx, req.traveler_id, &id, new_bytes, "Rotate")?;
        Ok(ActionOutcome::ok("pdf_rotate", json!({ "pdf_id": id, "title": title, "page_count": count })))
    }
}

/* ── pdf_delete_pages ───────────────────────────────────────── */

pub struct PdfDeletePages;

#[async_trait]
impl Tool for PdfDeletePages {
    fn name(&self) -> &str { "pdf_delete_pages" }
    fn aliases(&self) -> &[&str] { &["delete_pages", "remove_pages"] }
    fn step_label(&self) -> &str { "Deleting pages…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `pdf_delete_pages` — Remove pages (0-based indices). params: `{ pdf_id?: string, pages: number[] }`")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("PDF");
        format!("Deleted pages from \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = resolve_pdf_id(ctx, req.traveler_id, req.params.param_str("pdf_id"))?;
        let pages: Vec<usize> = req.params.get("pages").and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_u64()).map(|n| n as usize).collect())
            .ok_or_else(|| AppError::BadRequest("pages required".into()))?;
        if pages.is_empty() {
            return Err(AppError::BadRequest("pages must not be empty".into()));
        }
        let (title, bytes) = load_pdf(ctx, req.traveler_id, &id)?;
        let new_bytes = ops::delete_pages(&bytes, &pages)?;
        let count = commit(ctx, req.traveler_id, &id, new_bytes, "Delete pages")?;
        Ok(ActionOutcome::ok("pdf_delete_pages", json!({ "pdf_id": id, "title": title, "page_count": count })))
    }
}

/* ── pdf_reorder ────────────────────────────────────────────── */

pub struct PdfReorder;

#[async_trait]
impl Tool for PdfReorder {
    fn name(&self) -> &str { "pdf_reorder" }
    fn aliases(&self) -> &[&str] { &["reorder_pages", "move_pages"] }
    fn step_label(&self) -> &str { "Reordering pages…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `pdf_reorder` — Reorder/keep pages (0-based). params: `{ pdf_id?: string, order: number[] }` — the document becomes exactly these pages, in this order.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("PDF");
        format!("Reordered \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = resolve_pdf_id(ctx, req.traveler_id, req.params.param_str("pdf_id"))?;
        let order: Vec<usize> = req.params.get("order").and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_u64()).map(|n| n as usize).collect())
            .ok_or_else(|| AppError::BadRequest("order required".into()))?;
        if order.is_empty() {
            return Err(AppError::BadRequest("order must not be empty".into()));
        }
        let (title, bytes) = load_pdf(ctx, req.traveler_id, &id)?;
        let new_bytes = ops::select_pages(&bytes, &order)?;
        let count = commit(ctx, req.traveler_id, &id, new_bytes, "Reorder pages")?;
        Ok(ActionOutcome::ok("pdf_reorder", json!({ "pdf_id": id, "title": title, "page_count": count })))
    }
}

/* ── pdf_merge ──────────────────────────────────────────────── */

pub struct PdfMerge;

#[async_trait]
impl Tool for PdfMerge {
    fn name(&self) -> &str { "pdf_merge" }
    fn aliases(&self) -> &[&str] { &["merge_pdfs", "combine_pdfs", "append_pdf"] }
    fn step_label(&self) -> &str { "Merging PDFs…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `pdf_merge` — Append another PDF to this one. params: `{ pdf_id?: string, other_id: string }` — `other_id`'s pages are added to the end of `pdf_id` (default: most recent PDF).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("PDF");
        format!("Merged into \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = resolve_pdf_id(ctx, req.traveler_id, req.params.param_str("pdf_id"))?;
        let other_id = req.params.require_str("other_id")?;
        if other_id == id {
            return Err(AppError::BadRequest("cannot merge a PDF with itself".into()));
        }
        let (title, bytes) = load_pdf(ctx, req.traveler_id, &id)?;
        let (_, other) = load_pdf(ctx, req.traveler_id, &other_id)?;
        let new_bytes = ops::merge(&bytes, &other)?;
        let count = commit(ctx, req.traveler_id, &id, new_bytes, "Merge")?;
        Ok(ActionOutcome::ok("pdf_merge", json!({ "pdf_id": id, "title": title, "page_count": count })))
    }
}

/* ── pdf_delete ─────────────────────────────────────────────── */

pub struct PdfDelete;

#[async_trait]
impl Tool for PdfDelete {
    fn name(&self) -> &str { "pdf_delete" }
    fn aliases(&self) -> &[&str] { &["delete_pdf", "remove_pdf"] }
    fn step_label(&self) -> &str { "Deleting PDF…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `pdf_delete` — Delete a PDF. params: `{ pdf_id: string }`")
    }
    fn humanize(&self, _r: &str, _d: &Value) -> String {
        "PDF deleted".into()
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = req.params.require_str("pdf_id")?;
        let changed = ctx.db().execute(
            "DELETE FROM pdf_documents WHERE id = ?1 AND user_id = ?2",
            &[DbValue::text(&id), DbValue::text(req.traveler_id)],
        )?;
        if changed == 0 {
            return Ok(ActionOutcome::error("pdf_delete", "PDF not found"));
        }
        crate::store::forget(ctx, req.traveler_id, &id)?;
        crate::search::gone(req.traveler_id, &id);
        Ok(ActionOutcome::ok("pdf_delete", json!({ "pdf_id": id })))
    }
}

/* ── pdf_to_word ────────────────────────────────────────────── */

/// The `<!--pdfdoc theme=… numbers=1-->` comment the old editor put first.
fn strip_theme_mark(src: &str) -> &str {
    let s = src.trim_start();
    if s.starts_with("<!--pdfdoc") {
        if let Some(end) = s.find("-->") {
            return &s[end + 3..];
        }
    }
    s
}

/// A written document's text as a standalone HTML page Word can import.
pub fn word_html(title: &str, source: &str, format: &str) -> String {
    let body = if format.eq_ignore_ascii_case("html") {
        strip_theme_mark(source).to_string()
    } else {
        crate::compose::to_editor_html(source, format)
    };
    let body = body.replace("<div class=\"page-break\" contenteditable=\"false\"></div>", "<p style=\"page-break-before:always\"></p>");
    let esc = title.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    format!("<!DOCTYPE html>\n<html><head><meta charset=\"utf-8\"><title>{esc}</title></head><body>\n{body}\n</body></html>\n")
}

/// The user's files home (the same rule as the Files app).
fn files_home(user_id: &str, os_home: Option<&str>) -> std::path::PathBuf {
    match os_home.map(str::trim).filter(|h| !h.is_empty()) {
        Some(h) => std::path::PathBuf::from(h),
        None => {
            let base = std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_else(|| ".".into());
            base.join(".shiny").join("home").join(shiny_plugin_sdk::util::sanitize_user(user_id))
        }
    }
}

/// `dir/name.ext`, or `name (2).ext`, … when taken.
fn free_name(dir: &std::path::Path, stem: &str, ext: &str) -> String {
    let mut name = format!("{stem}.{ext}");
    let mut n = 2;
    while dir.join(&name).exists() {
        name = format!("{stem} ({n}).{ext}");
        n += 1;
    }
    name
}

pub struct PdfToWord;

#[async_trait]
impl Tool for PdfToWord {
    fn name(&self) -> &str { "pdf_to_word" }
    fn aliases(&self) -> &[&str] { &["pdf_open_in_word", "pdf_source_export"] }
    fn step_label(&self) -> &str { "Saving the text for Word…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `pdf_to_word` — For a document written in the old PDF editor (`editable` in `pdf_list`): save its text as an .html file in Documents so Word can open it. params: `{ pdf_id? }` — returns `{ path }`; then call `doc_import` with that `path` to continue in Word. PDFs that came from elsewhere have no text to move.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let name = data.get("filename").and_then(|v| v.as_str()).unwrap_or("the file");
        format!("Saved {name} for Word")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = resolve_pdf_id(ctx, req.traveler_id, req.params.param_str("pdf_id"))?;
        let rows = ctx.db().query(
            "SELECT title, source, source_format FROM pdf_documents WHERE id = ?1 AND user_id = ?2",
            &[DbValue::text(&id), DbValue::text(req.traveler_id)],
        )?;
        let row = rows.first().ok_or_else(|| AppError::NotFound("PDF not found".into()))?;
        let title = as_text(&row[0]);
        let source = match &row[1] {
            DbValue::Text(t) if !t.trim().is_empty() => t.clone(),
            _ => return Ok(ActionOutcome::error("pdf_to_word", "This PDF was not written here, so it has no text to move to Word")),
        };
        let html = word_html(&title, &source, &as_text(&row[2]));
        let dir = files_home(req.user_id, req.os_home).join("Documents");
        std::fs::create_dir_all(&dir).map_err(|e| AppError::Internal(format!("write error: {e}")))?;
        let stem = shiny_plugin_sdk::util::filename_for_title(&title, "html", "document");
        let stem = stem.strip_suffix(".html").unwrap_or(&stem).to_string();
        let filename = free_name(&dir, &stem, "html");
        std::fs::write(dir.join(&filename), html).map_err(|e| AppError::Internal(format!("write error: {e}")))?;
        Ok(ActionOutcome::ok(
            "pdf_to_word",
            json!({ "pdf_id": id, "title": title, "filename": filename, "path": format!("Documents/{filename}") }),
        ))
    }
}

/* ── shared helpers for the editing tools ───────────────────── */

fn arr_f32(v: Option<&Value>, len: usize) -> Option<Vec<f32>> {
    let arr = v?.as_array()?;
    if arr.len() != len {
        return None;
    }
    arr.iter().map(|x| x.as_f64().map(|f| f as f32)).collect()
}

fn require_rect(params: &Value) -> Result<[f32; 4], AppError> {
    let v = arr_f32(params.get("rect"), 4)
        .ok_or_else(|| AppError::BadRequest("rect must be [x, y, width, height] in points".into()))?;
    Ok([v[0], v[1], v[2], v[3]])
}

/* ── pdf_replace_text ───────────────────────────────────────── */

pub struct PdfReplaceText;

#[async_trait]
impl Tool for PdfReplaceText {
    fn name(&self) -> &str { "pdf_replace_text" }
    fn aliases(&self) -> &[&str] { &["edit_pdf_text", "find_and_replace"] }
    fn step_label(&self) -> &str { "Editing PDF text…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `pdf_replace_text` — Find & replace text. params: `{ pdf_id?: string, page?: number, old: string, new: string }` — replaces every occurrence of `old` with `new` on `page`, or on every page when `page` is omitted. Fails (nothing saved) when `old` is not found. New characters must exist in the PDF's embedded font.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("PDF");
        format!("Edited text in \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = resolve_pdf_id(ctx, req.traveler_id, req.params.param_str("pdf_id"))?;
        let page = req.params.param_u32("page").map(|p| p as usize);
        let old = req.params.require_str("old")?;
        let new = req.params.param_str("new").unwrap_or_default();
        let (title, bytes) = load_pdf(ctx, req.traveler_id, &id)?;
        // Content-stream edit (lopdf): font-aware, matches across operators.
        let (new_bytes, report) = match page {
            Some(p) => crate::stream_edit::replace_text(&bytes, p, &old, &new)?,
            None => crate::stream_edit::replace_text_pages(&bytes, None, &old, &new)?,
        };
        if report.replaced == 0 {
            return Ok(ActionOutcome::error(
                "pdf_replace_text",
                &format!("\"{old}\" was not found{} — check the exact wording with pdf_read", page.map(|p| format!(" on page {p}")).unwrap_or_default()),
            ));
        }
        let count = commit(ctx, req.traveler_id, &id, new_bytes, "Replace text")?;
        Ok(ActionOutcome::ok("pdf_replace_text", json!({
            "pdf_id": id, "title": title, "page": page, "replaced": report.replaced,
            "pages_touched": report.pages_touched, "page_count": count,
        })))
    }
}

/* ── pdf_annotate ───────────────────────────────────────────── */

pub struct PdfAnnotate;

#[async_trait]
impl Tool for PdfAnnotate {
    fn name(&self) -> &str { "pdf_annotate" }
    fn aliases(&self) -> &[&str] { &["add_annotation", "highlight_pdf", "add_pdf_note", "annotate_pdf"] }
    fn step_label(&self) -> &str { "Annotating PDF…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `pdf_annotate` — Add an annotation to a page. params: `{ pdf_id?: string, page?: number, kind: string, rect: [x,y,width,height], text?: string, color?: [r,g,b] }` — `kind` is one of `highlight` (translucent marker), `underline`, `strikeout`, `squiggly`, `box`, `note`, `free_text`, `link`. `rect` is in PDF points (origin bottom-left; a Letter page is 612×792). For `link` the `text` is the URL; for `note`/`free_text` it is the note/box text. `color` is 0..1 RGB.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("PDF");
        format!("Annotated \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = resolve_pdf_id(ctx, req.traveler_id, req.params.param_str("pdf_id"))?;
        let page = req.params.param_u32("page").unwrap_or(0) as usize;
        let kind = req.params.require_str("kind")?;
        let rect = require_rect(req.params)?;
        let text = req.params.param_str("text").unwrap_or_default();
        let color: Option<[f32; 3]> = arr_f32(req.params.get("color"), 3).map(|v| [v[0], v[1], v[2]]);
        let (title, bytes) = load_pdf(ctx, req.traveler_id, &id)?;
        let new_bytes = ops::annotate(&bytes, page, &kind, &[rect], &text, color, 12.0, "Assistant")?;
        let count = commit(ctx, req.traveler_id, &id, new_bytes, "Annotate")?;
        Ok(ActionOutcome::ok("pdf_annotate", json!({
            "pdf_id": id, "title": title, "page": page, "kind": kind, "page_count": count,
        })))
    }
}

/* ── pdf_add_note ───────────────────────────────────────────── */

pub struct PdfAddNote;

#[async_trait]
impl Tool for PdfAddNote {
    fn name(&self) -> &str { "pdf_add_note" }
    fn aliases(&self) -> &[&str] { &["add_note", "note_pdf", "add_sticky_note", "comment_pdf"] }
    fn step_label(&self) -> &str { "Adding note…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `pdf_add_note` — Add a sticky note to a page. params: `{ pdf_id?: string, page?: number, text: string, x?: number, y?: number }` — `x`/`y` are PDF points from the bottom-left (default: near the top-left of the page). Easiest way to annotate without a rectangle.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("PDF");
        format!("Added a note to \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = resolve_pdf_id(ctx, req.traveler_id, req.params.param_str("pdf_id"))?;
        let page = req.params.param_u32("page").unwrap_or(0) as usize;
        let text = req.params.require_str("text")?;
        let (title, bytes) = load_pdf(ctx, req.traveler_id, &id)?;
        let (_, h) = ops::page_size_pt(&bytes, page)?;
        let x = req.params.param_f64("x").unwrap_or(40.0) as f32;
        let y = req.params
            .param_f64("y")
            .map(|v| v as f32)
            .unwrap_or((h - 60.0).max(0.0));
        let new_bytes = ops::annotate(&bytes, page, "note", &[[x, y, 20.0, 20.0]], &text, None, 12.0, "Assistant")?;
        let count = commit(ctx, req.traveler_id, &id, new_bytes, "Add note")?;
        Ok(ActionOutcome::ok("pdf_add_note", json!({
            "pdf_id": id, "title": title, "page": page, "page_count": count,
        })))
    }
}

/* ── pdf_watermark ──────────────────────────────────────────── */

pub struct PdfWatermark;

#[async_trait]
impl Tool for PdfWatermark {
    fn name(&self) -> &str { "pdf_watermark" }
    fn aliases(&self) -> &[&str] { &["watermark_pdf", "add_watermark"] }
    fn step_label(&self) -> &str { "Adding watermark…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `pdf_watermark` — Add a diagonal text watermark. params: `{ pdf_id?: string, text: string, pages?: number[], all?: boolean }` — `pages` are 0-based page indexes; omitting `pages` (or `all:true`) watermarks every page. Replaces an earlier watermark.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("PDF");
        format!("Watermarked \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = resolve_pdf_id(ctx, req.traveler_id, req.params.param_str("pdf_id"))?;
        let text = req.params.require_str("text")?;
        let all = req.params.param_bool("all").unwrap_or(false);
        let pages: Option<Vec<usize>> = req.params.get("pages").and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_u64()).map(|n| n as usize).collect());
        let (title, bytes) = load_pdf(ctx, req.traveler_id, &id)?;
        let targets = if all { None } else { pages.as_deref() };
        let new_bytes = ops::add_watermark(&bytes, targets, &text)?;
        let count = commit(ctx, req.traveler_id, &id, new_bytes, "Watermark")?;
        Ok(ActionOutcome::ok("pdf_watermark", json!({
            "pdf_id": id, "title": title, "page_count": count,
        })))
    }
}

/* ── pdf_undo ───────────────────────────────────────────────── */

pub struct PdfUndo;

#[async_trait]
impl Tool for PdfUndo {
    fn name(&self) -> &str { "pdf_undo" }
    fn aliases(&self) -> &[&str] { &["undo_pdf", "pdf_revert"] }
    fn step_label(&self) -> &str { "Undoing PDF edit…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `pdf_undo` — Undo the last edit to a PDF (yours or the user's). params: `{ pdf_id?: string, redo?: boolean }` — `redo:true` re-applies an undone edit.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let label = data.get("label").and_then(|v| v.as_str()).unwrap_or("edit");
        format!("Undid {label}")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = resolve_pdf_id(ctx, req.traveler_id, req.params.param_str("pdf_id"))?;
        let redo = req.params.param_bool("redo").unwrap_or(false);
        let res = if redo {
            crate::store::redo(ctx, req.traveler_id, &id)
        } else {
            crate::store::undo(ctx, req.traveler_id, &id)
        };
        match res {
            Ok((count, label)) => Ok(ActionOutcome::ok("pdf_undo", json!({ "pdf_id": id, "page_count": count, "label": label, "redo": redo }))),
            Err(e) => Ok(ActionOutcome::error("pdf_undo", &e.to_string())),
        }
    }
}

#[cfg(test)]
mod word_tests {
    use super::*;

    #[test]
    fn word_html_drops_the_theme_mark() {
        let h = word_html("A & B", "<!--pdfdoc theme=classic numbers=1--><h1>Hi</h1><p>x</p>", "html");
        assert!(h.contains("<title>A &amp; B</title>"));
        assert!(h.contains("<h1>Hi</h1><p>x</p>"));
        assert!(!h.contains("pdfdoc"));
    }

    #[test]
    fn word_html_turns_markdown_into_html() {
        let h = word_html("T", "# Title\n\nSome **bold** text.", "markdown");
        assert!(h.contains("<h1>"), "{h}");
        assert!(h.contains("<strong>bold</strong>"), "{h}");
    }
}
