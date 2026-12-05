//! Editor agent tools: the assistant's side of the Editor window. Every path
//! is resolved inside the user's home, like the window's.

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::edits;
use crate::fsx::{self, Encoding, Eol};
use crate::store;

/// Most lines `editor_read` returns in one call.
const MAX_READ_LINES: usize = 2000;
/// Most characters `editor_read` returns in one call.
const MAX_READ_CHARS: usize = 200_000;

async fn home(req: &ToolRequest<'_>) -> Result<std::path::PathBuf, AppError> {
    fsx::ensure_home(req.traveler_id, req.os_home).await
}

fn path_param(req: &ToolRequest<'_>) -> Result<String, AppError> {
    req.params
        .param_str("path")
        .or_else(|| req.params.param_str("file"))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("path required (home-relative, e.g. \"Documents/notes.txt\")".into()))
}

fn usize_param(req: &ToolRequest<'_>, keys: &[&str]) -> Option<usize> {
    keys.iter().find_map(|k| {
        let v = req.params.get(*k)?;
        v.as_u64().map(|n| n as usize).or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
    })
}

fn ranges_json(ranges: &[edits::Range]) -> Value {
    Value::Array(ranges.iter().map(|r| json!({ "start_line": r.start, "end_line": r.end })).collect())
}

fn line_count(content: &str) -> usize {
    edits::slice_lines(content, 1, 1).1
}

/// A short preview of the changed lines, numbered, for the model's reply.
fn preview(content: &str, ranges: &[edits::Range]) -> String {
    let mut out = String::new();
    for r in ranges.iter().take(5) {
        let s = r.start.saturating_sub(1).max(1);
        let e = (r.end + 1).min(r.start + 30);
        let (lines, _) = edits::slice_lines(content, s, e);
        if !out.is_empty() {
            out.push_str("...\n");
        }
        for (i, l) in lines.iter().enumerate() {
            let shown: String = l.chars().take(200).collect();
            out.push_str(&format!("{:>5} | {shown}\n", s + i));
        }
    }
    out
}

/* ── editor_open ───────────────────────────────────────────── */

pub struct EditorOpen;

#[async_trait]
impl Tool for EditorOpen {
    fn name(&self) -> &str { "editor_open" }
    fn aliases(&self) -> &[&str] { &["open_in_editor", "edit_file_open"] }
    fn step_label(&self) -> &str { "Opening the file in the editor…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `editor_open`: Open a text or code file from the user's home in the Editor window (a new tab, or the existing one). params: `{ path: string, line?: number, create?: boolean }`. `path` is home-relative (\"Documents/todo.md\"); `line` scrolls to and selects that line; `create: true` makes an empty file first when it does not exist. Call `show_plugin` with `editor` afterwards if the window is not on screen.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Opened {} in the editor", data.get("path").and_then(|v| v.as_str()).unwrap_or("the file"))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let raw = path_param(&req)?;
        let home = home(&req).await?;
        let path = fsx::resolve(&home, &raw).await?;
        let mut created = false;
        if tokio::fs::metadata(&path).await.is_err() {
            if req.params.param_bool("create").unwrap_or(false) {
                fsx::write_text(&path, "", Eol::Lf, Encoding::Utf8, true).await?;
                created = true;
            } else {
                return Err(AppError::NotFound(format!("no file at {raw}; pass create: true to make it")));
            }
        }
        // Validate that the editor can open it (text, not too large).
        let file = fsx::read_text(&path).await?;
        let rel = fsx::rel_display(&home, &path);
        let line = usize_param(&req, &["line", "start_line"]).map(|n| n as i64);
        store::queue_open(ctx.db(), req.traveler_id, &rel, line)?;
        store::touch_recent(ctx.db(), req.traveler_id, &rel)?;
        Ok(ActionOutcome::ok(
            "editor_open",
            json!({
                "path": rel,
                "line": line,
                "created": created,
                "lines": line_count(&file.decoded.content),
                "size": file.size,
            }),
        ))
    }
}

/* ── editor_read ───────────────────────────────────────────── */

pub struct EditorRead;

#[async_trait]
impl Tool for EditorRead {
    fn name(&self) -> &str { "editor_read" }
    fn aliases(&self) -> &[&str] { &["read_text_file", "editor_view"] }
    fn step_label(&self) -> &str { "Reading the file…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `editor_read`: Read a text or code file (or a range of its lines). params: `{ path: string, start_line?: number, end_line?: number, unsaved?: boolean }`. returns `content` with each line prefixed by its number and ` | ` (the prefix is not part of the file), plus `total_lines`. At most 2000 lines per call: read long files in ranges. `unsaved: true` reads the Editor window's unsaved buffer for that file instead of the disk (`unsaved_changes` tells you one exists).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!(
            "Read lines {}-{} of {}",
            data.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1),
            data.get("end_line").and_then(|v| v.as_u64()).unwrap_or(1),
            data.get("path").and_then(|v| v.as_str()).unwrap_or("the file")
        )
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let raw = path_param(&req)?;
        let home = home(&req).await?;
        let path = fsx::resolve(&home, &raw).await?;
        let rel = fsx::rel_display(&home, &path);
        let unsaved = store::is_dirty(ctx.db(), req.traveler_id, &rel)?;
        let from_buffer = req.params.param_bool("unsaved").unwrap_or(false);
        let content = match (from_buffer, store::draft_for(ctx.db(), req.traveler_id, None, Some(&rel))?) {
            (true, Some((draft, _))) => draft,
            _ => fsx::read_text(&path).await?.decoded.content,
        };
        let start = usize_param(&req, &["start_line", "from_line", "line"]).unwrap_or(1).max(1);
        let want_end = usize_param(&req, &["end_line", "to_line"]).unwrap_or(start + MAX_READ_LINES - 1);
        let end = want_end.min(start + MAX_READ_LINES - 1);
        let (lines, total) = edits::slice_lines(&content, start, end);
        let first = start.min(total);
        let mut text = String::new();
        let mut last = first;
        for (i, l) in lines.iter().enumerate() {
            let row = format!("{:>5} | {l}\n", first + i);
            if text.len() + row.len() > MAX_READ_CHARS && i > 0 {
                break;
            }
            text.push_str(&row);
            last = first + i;
        }
        let truncated = last < total;
        Ok(ActionOutcome::ok(
            "editor_read",
            json!({
                "path": rel,
                "start_line": first,
                "end_line": last,
                "total_lines": total,
                "truncated": truncated,
                "unsaved_changes": unsaved,
                "from_unsaved_buffer": from_buffer && unsaved,
                "content": text,
            }),
        ))
    }
}

/* ── shared write path ──────────────────────────────────────── */

struct Target {
    path: std::path::PathBuf,
    rel: String,
    existing: Option<fsx::TextFile>,
}

async fn target(req: &ToolRequest<'_>) -> Result<Target, AppError> {
    let raw = path_param(req)?;
    let home = home(req).await?;
    let path = fsx::resolve(&home, &raw).await?;
    let rel = fsx::rel_display(&home, &path);
    let existing = match tokio::fs::metadata(&path).await {
        Ok(_) => Some(fsx::read_text(&path).await?),
        Err(_) => None,
    };
    Ok(Target { path, rel, existing })
}

/* ── editor_write ──────────────────────────────────────────── */

pub struct EditorWrite;

#[async_trait]
impl Tool for EditorWrite {
    fn name(&self) -> &str { "editor_write" }
    fn aliases(&self) -> &[&str] { &["write_text_file", "create_text_file"] }
    fn step_label(&self) -> &str { "Writing the file…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `editor_write`: Create a text or code file, or replace its whole content. params: `{ path: string, content: string }`. missing folders are created; an existing file keeps its line endings and encoding. For changes to part of an existing file use `editor_patch` instead. If the file is open in the Editor window it reloads and highlights the change.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let verb = if data.get("created").and_then(|v| v.as_bool()).unwrap_or(false) { "Created" } else { "Rewrote" };
        format!("{verb} {}", data.get("path").and_then(|v| v.as_str()).unwrap_or("the file"))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let content = req
            .params
            .get("content")
            .or_else(|| req.params.get("text"))
            .and_then(|v| v.as_str())
            .ok_or_else(|| AppError::BadRequest("content required (the full new text of the file)".into()))?
            .to_string();
        let t = target(&req).await?;
        let (eol, encoding) = t
            .existing
            .as_ref()
            .map(|f| (f.decoded.eol, f.decoded.encoding))
            .unwrap_or((fsx::default_eol(), Encoding::Utf8));
        let new_norm = content.replace("\r\n", "\n");
        let changed = match &t.existing {
            Some(f) => edits::changed_span(&f.decoded.content, &new_norm),
            None => vec![edits::Range { start: 1, end: line_count(&new_norm) }],
        };
        let window_dirty = store::is_dirty(ctx.db(), req.traveler_id, &t.rel)?;
        let written = fsx::write_text(&t.path, &new_norm, eol, encoding, true).await?;
        store::touch_recent(ctx.db(), req.traveler_id, &t.rel)?;
        Ok(ActionOutcome::ok(
            "editor_write",
            json!({
                "path": t.rel,
                "created": written.created,
                "lines": line_count(&new_norm),
                "bytes": written.size,
                "mtime": written.mtime,
                "changed": ranges_json(&changed),
                "window_had_unsaved_changes": window_dirty,
            }),
        ))
    }
}

/* ── editor_patch ──────────────────────────────────────────── */

pub struct EditorPatch;

#[async_trait]
impl Tool for EditorPatch {
    fn name(&self) -> &str { "editor_patch" }
    fn aliases(&self) -> &[&str] { &["edit_text_file", "editor_edit", "editor_replace"] }
    fn step_label(&self) -> &str { "Editing the file…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `editor_patch`: Change part of an existing text or code file. params: `{ path: string, edits: [ ... ], dry_run?: boolean }`. edits apply in order; each is one of `{ old, new, all? }` (replace an exact snippet copied from `editor_read` without the line-number prefix; it must occur once unless `all: true`), `{ find, replace, regex?, case_sensitive?, all? }` (find and replace; regex replacements may use `$1`), `{ start_line, end_line?, text }` (replace those whole lines; `text: \"\"` deletes them) or `{ insert_at, text }` (insert lines before that line; one past the last line appends). Returns the `changed` line ranges and a numbered `preview`. `dry_run: true` returns the preview without writing. The Editor window reloads and highlights the change when the file is open.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result == "error" {
            return "Could not edit the file".into();
        }
        let n = data.get("replacements").and_then(|v| v.as_u64()).unwrap_or(0);
        let verb = if data.get("dry_run").and_then(|v| v.as_bool()).unwrap_or(false) { "Previewed" } else { "Applied" };
        format!("{verb} {n} edit(s) to {}", data.get("path").and_then(|v| v.as_str()).unwrap_or("the file"))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let list = req
            .params
            .get("edits")
            .or_else(|| req.params.get("edit"))
            .ok_or_else(|| AppError::BadRequest("edits required".into()))?;
        let list = edits::parse_edits(list).map_err(AppError::BadRequest)?;
        let t = target(&req).await?;
        let file = t
            .existing
            .ok_or_else(|| AppError::NotFound(format!("no file at {}; use editor_write to create it", t.rel)))?;
        let applied = edits::apply(&file.decoded.content, &list).map_err(AppError::BadRequest)?;
        let dry_run = req.params.param_bool("dry_run").unwrap_or(false);
        let preview_text = preview(&applied.content, &applied.changed);
        let window_dirty = store::is_dirty(ctx.db(), req.traveler_id, &t.rel)?;
        let mut data = json!({
            "path": t.rel,
            "replacements": applied.replacements,
            "changed": ranges_json(&applied.changed),
            "lines": line_count(&applied.content),
            "preview": preview_text,
            "dry_run": dry_run,
            "window_had_unsaved_changes": window_dirty,
        });
        if !dry_run {
            let written = fsx::write_text(&t.path, &applied.content, file.decoded.eol, file.decoded.encoding, false).await?;
            store::touch_recent(ctx.db(), req.traveler_id, &t.rel)?;
            data["mtime"] = json!(written.mtime);
        }
        Ok(ActionOutcome::ok("editor_patch", data))
    }
}

/* ── editor_find ───────────────────────────────────────────── */

pub struct EditorFind;

#[async_trait]
impl Tool for EditorFind {
    fn name(&self) -> &str { "editor_find" }
    fn aliases(&self) -> &[&str] { &["find_in_file", "search_in_file"] }
    fn step_label(&self) -> &str { "Searching the file…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `editor_find`: Find text in a file, like the window's Find. params: `{ path: string, query: string, regex?: boolean, case_sensitive?: boolean, max?: number }`. returns `matches` (`line`, `column`, `text`, `line_text`) and the `total` count (default max 100).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!(
            "Found {} match(es) in {}",
            data.get("total").and_then(|v| v.as_u64()).unwrap_or(0),
            data.get("path").and_then(|v| v.as_str()).unwrap_or("the file")
        )
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let query = req
            .params
            .param_str("query")
            .or_else(|| req.params.param_str("find"))
            .filter(|s| !s.is_empty())
            .ok_or_else(|| AppError::BadRequest("query required".into()))?;
        let regex = req.params.param_bool("regex").unwrap_or(false);
        let case_sensitive = req.params.param_bool("case_sensitive").unwrap_or(false);
        let max = usize_param(&req, &["max", "limit"]).unwrap_or(100).clamp(1, 500);
        let re = edits::build_regex(&query, regex, case_sensitive).map_err(AppError::BadRequest)?;
        let raw = path_param(&req)?;
        let home = home(&req).await?;
        let path = fsx::resolve(&home, &raw).await?;
        let rel = fsx::rel_display(&home, &path);
        let file = fsx::read_text(&path).await?;
        let (hits, total) = edits::find(&file.decoded.content, &re, max);
        let matches: Vec<Value> = hits
            .iter()
            .map(|h| json!({ "line": h.line, "column": h.column, "text": h.text, "line_text": h.line_text }))
            .collect();
        Ok(ActionOutcome::ok(
            "editor_find",
            json!({ "path": rel, "query": query, "total": total, "matches": matches }),
        ))
    }
}

/* ── editor_list_open ──────────────────────────────────────── */

pub struct EditorListOpen;

#[async_trait]
impl Tool for EditorListOpen {
    fn name(&self) -> &str { "editor_list_open" }
    fn aliases(&self) -> &[&str] { &["editor_tabs", "editor_recent"] }
    fn step_label(&self) -> &str { "Checking the editor…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `editor_list_open`: List the files open in the Editor window and the recent files. params: `{}`. returns `open` (`path` or null for an unsaved new buffer, `title`, `language`, `dirty` = unsaved changes, `active` = the tab on screen) and `recent` (`path`).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("open").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
        format!("{n} file(s) open in the editor")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let tabs = store::load_session(ctx.db(), req.traveler_id, false)?;
        let open: Vec<Value> = tabs
            .iter()
            .map(|t| {
                json!({
                    "path": t["path"],
                    "title": t["title"],
                    "language": t["language"],
                    "dirty": t["dirty"],
                    "active": t["active"],
                })
            })
            .collect();
        let recent: Vec<Value> = store::recent(ctx.db(), req.traveler_id, 15)?
            .into_iter()
            .map(|r| json!({ "path": r["path"] }))
            .collect();
        Ok(ActionOutcome::ok("editor_list_open", json!({ "open": open, "recent": recent })))
    }
}
