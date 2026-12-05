//! Notes agent tools: everything the window does, for the assistant.
//! Each tool is a thin wrapper over [`crate::store`], the same code the
//! routes use. Text returned to the model stays English.

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest, UiText};

use crate::store::{self, ListQuery, NewNote, Patch};
use crate::text;

/// Every tool, in registration order.
pub fn all() -> Vec<std::sync::Arc<dyn Tool>> {
    vec![
        std::sync::Arc::new(NotesCreate),
        std::sync::Arc::new(NotesList),
        std::sync::Arc::new(NotesSearch),
        std::sync::Arc::new(NotesRead),
        std::sync::Arc::new(NotesUpdate),
        std::sync::Arc::new(NotesCheck),
        std::sync::Arc::new(NotesTag),
        std::sync::Arc::new(NotesPin),
        std::sync::Arc::new(NotesArchive),
        std::sync::Arc::new(NotesDelete),
        std::sync::Arc::new(NotesRestore),
        std::sync::Arc::new(NotesEmptyTrash),
        std::sync::Arc::new(NotesTags),
        std::sync::Arc::new(NotesExport),
        std::sync::Arc::new(NotesImport),
    ]
}

/* ── Param helpers ──────────────────────────────────────────── */

fn first_str(p: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| p.param_str(k))
}

/// The note named by the call (`note_id`, or `id`/`title`/`note`).
fn target(ctx: &PluginCtx, req: &ToolRequest<'_>) -> Result<store::Note, AppError> {
    let key = first_str(req.params, &["note_id", "id", "note", "title", "name"])
        .ok_or_else(|| AppError::BadRequest("note_id required (the id from notes_list/notes_search, or the exact title)".into()))?;
    store::resolve(ctx.db(), req.user_id, &key)
}

fn body_param(p: &Value) -> Option<String> {
    first_str(p, &["body", "content", "text", "markdown"])
}

/// A summary for the model: what it needs to refer to the note again.
fn brief(n: &store::Note) -> Value {
    json!({
        "note_id": n.id,
        "title": n.display_title(),
        "tags": n.tags,
        "pinned": n.pinned,
        "archived": n.archived,
        "trashed": n.trashed_at.is_some(),
        "color": n.color,
        "updated_at": n.updated_at,
    })
}

fn title_of(data: &Value) -> String {
    data.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("note").to_string()
}

fn ui(key: &str, text: &str) -> Option<UiText> {
    Some(UiText::keyed(key, text))
}

/* ── notes_create ───────────────────────────────────────────── */

pub struct NotesCreate;

#[async_trait]
impl Tool for NotesCreate {
    fn name(&self) -> &str { "notes_create" }
    fn aliases(&self) -> &[&str] { &["note_create", "create_note", "new_note", "add_note", "take_note"] }
    fn step_label(&self) -> &str { "Writing the note…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.create", "Writing the note…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_create` — Create a markdown note. params: `{ body: string, title?: string, tags?: string[], pinned?: boolean, color?: string }`. Without a title the first line is the title. `#hashtags` in the body become tags. Returns `note_id`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Created note \"{}\"", title_of(d)) }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let title = first_str(p, &["title", "name", "subject"]).unwrap_or_default();
        let body = body_param(p).unwrap_or_default();
        if title.trim().is_empty() && body.trim().is_empty() {
            return Err(AppError::BadRequest("body required".into()));
        }
        let note = store::create(
            ctx.db(),
            req.user_id,
            NewNote {
                title,
                body,
                extra_tags: text::tags_from_value(p.get("tags")),
                color: p.param_str("color").unwrap_or_default(),
                pinned: p.param_bool("pinned").unwrap_or(false),
            },
        )?;
        Ok(ActionOutcome::ok("notes_create", brief(&note)))
    }
}

/* ── notes_list ─────────────────────────────────────────────── */

fn list_json(hits: &[store::Hit], with_snippet: bool) -> Vec<Value> {
    hits.iter()
        .map(|h| {
            let n = &h.note;
            let mut v = brief(n);
            v["excerpt"] = json!(text::excerpt(&n.title, &n.body, 120));
            let (done, total) = text::checklist_counts(&n.body);
            if total > 0 {
                v["checklist"] = json!(format!("{done}/{total} done"));
            }
            if with_snippet {
                if let Some(s) = &h.snippet {
                    v["match"] = json!(s.replace(['\u{2}', '\u{3}'], ""));
                }
            }
            v
        })
        .collect()
}

pub struct NotesList;

#[async_trait]
impl Tool for NotesList {
    fn name(&self) -> &str { "notes_list" }
    fn aliases(&self) -> &[&str] { &["list_notes", "notes", "my_notes"] }
    fn step_label(&self) -> &str { "Looking at your notes…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.list", "Looking at your notes…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_list` — List notes, pinned first then most recently modified. params: `{ view?: \"notes\"|\"pinned\"|\"archive\"|\"trash\"|\"all\", tag?: string, limit?: number }` (default view `notes` = active notes, limit 50). Returns `notes` (each `note_id`, `title`, `excerpt`, `tags`, `pinned`, `updated_at`) and `count`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        format!("Found {} notes", d.get("count").and_then(|v| v.as_u64()).unwrap_or(0))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let limit = p.param_u32("limit").unwrap_or(50).clamp(1, 200) as i64;
        let view = p.param_str("view").or_else(|| p.param_str("folder"));
        let hits = store::list(ctx.db(), req.user_id, &ListQuery { view: view.clone(), tag: p.param_str("tag"), q: None, limit: Some(limit) })?;
        let notes = list_json(&hits, false);
        Ok(ActionOutcome::ok(
            "notes_list",
            json!({ "view": store::View::parse(view.as_deref()).name(), "notes": notes, "count": notes.len() }),
        ))
    }
}

/* ── notes_search ───────────────────────────────────────────── */

pub struct NotesSearch;

#[async_trait]
impl Tool for NotesSearch {
    fn name(&self) -> &str { "notes_search" }
    fn aliases(&self) -> &[&str] { &["search_notes", "find_note", "find_notes", "note_search"] }
    fn step_label(&self) -> &str { "Searching your notes…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.search", "Searching your notes…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_search` — Full-text search in the notes (title, body, tags; prefix matching, accents ignored). params: `{ query: string, view?: string, tag?: string, limit?: number }`; a `#word` in the query filters by that tag. Default view `all` (active + archived). Returns `notes` with `note_id`, `title`, `match` (the matching passage).")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        format!("Found {} matching notes", d.get("count").and_then(|v| v.as_u64()).unwrap_or(0))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let q = first_str(p, &["query", "q", "text", "search"]).unwrap_or_default();
        let tag = p.param_str("tag");
        if q.trim().is_empty() && tag.is_none() {
            return Err(AppError::BadRequest("query required".into()));
        }
        let limit = p.param_u32("limit").unwrap_or(20).clamp(1, 100) as i64;
        let view = p.param_str("view").unwrap_or_else(|| "all".into());
        let hits = store::list(ctx.db(), req.user_id, &ListQuery { view: Some(view), tag, q: Some(q.clone()), limit: Some(limit) })?;
        let notes = list_json(&hits, true);
        Ok(ActionOutcome::ok("notes_search", json!({ "query": q, "notes": notes, "count": notes.len() })))
    }
}

/* ── notes_read ─────────────────────────────────────────────── */

pub struct NotesRead;

#[async_trait]
impl Tool for NotesRead {
    fn name(&self) -> &str { "notes_read" }
    fn aliases(&self) -> &[&str] { &["read_note", "note_read", "get_note", "open_note", "notes_get"] }
    fn step_label(&self) -> &str { "Reading the note…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.read", "Reading the note…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_read` — Read one note in full. params: `{ note_id: string }` (the id, or the exact title). Returns `title`, `body` (markdown), `tags`, `pinned`, `archived`, `trashed`, `color`, `created_at`, `updated_at`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Read note \"{}\"", title_of(d)) }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let n = target(ctx, &req)?;
        let mut v = brief(&n);
        v["body"] = json!(n.body);
        v["created_at"] = json!(n.created_at);
        let (done, total) = text::checklist_counts(&n.body);
        if total > 0 {
            v["checklist"] = json!({ "done": done, "total": total });
        }
        Ok(ActionOutcome::ok("notes_read", v))
    }
}

/* ── notes_update ───────────────────────────────────────────── */

pub struct NotesUpdate;

#[async_trait]
impl Tool for NotesUpdate {
    fn name(&self) -> &str { "notes_update" }
    fn aliases(&self) -> &[&str] { &["update_note", "note_update", "edit_note", "append_note", "notes_append"] }
    fn step_label(&self) -> &str { "Updating the note…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.update", "Updating the note…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_update` — Change a note. params: `{ note_id: string, body?: string, mode?: \"replace\"|\"append\"|\"prepend\", title?: string, color?: string }`. `mode` (default `replace`) says what `body` does: replace the whole body, or add it at the end / start on a new line. Only the fields passed change. Returns the note.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Updated note \"{}\"", title_of(d)) }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let n = target(ctx, &req)?;
        if n.trashed_at.is_some() {
            return Err(AppError::BadRequest("the note is in the trash; restore it first with notes_restore".into()));
        }
        let mode = p.param_str("mode").unwrap_or_else(|| {
            if req.params.get("append").is_some() { "append".into() } else { "replace".into() }
        });
        let text_in = body_param(p).or_else(|| p.param_str("append"));
        let body = match (text_in, mode.to_lowercase().as_str()) {
            (None, _) => None,
            (Some(t), "append" | "add" | "end") => {
                let cur = n.body.trim_end();
                Some(if cur.is_empty() { t } else { format!("{cur}\n{t}") })
            }
            (Some(t), "prepend" | "start" | "top") => {
                let cur = n.body.trim_start();
                Some(if cur.is_empty() { t } else { format!("{t}\n{cur}") })
            }
            (Some(t), _) => Some(t),
        };
        let note = store::update(
            ctx.db(),
            req.user_id,
            &n.id,
            Patch {
                title: p.param_str("title"),
                body,
                color: p.param_str("color"),
                ..Default::default()
            },
        )?;
        let mut v = brief(&note);
        v["mode"] = json!(mode);
        Ok(ActionOutcome::ok("notes_update", v))
    }
}

/* ── notes_check ────────────────────────────────────────────── */

pub struct NotesCheck;

#[async_trait]
impl Tool for NotesCheck {
    fn name(&self) -> &str { "notes_check" }
    fn aliases(&self) -> &[&str] { &["check_note_item", "notes_tick", "note_check"] }
    fn step_label(&self) -> &str { "Ticking the list…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.check", "Ticking the list…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_check` — Tick or untick a checklist item (`- [ ] item`) of a note. params: `{ note_id: string, item: string, done?: boolean }`; `item` is text of the item or its 1-based number among the checklist items; without `done` it toggles. Returns the item and its new state.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        let item = d.get("item").and_then(|v| v.as_str()).unwrap_or("item");
        let done = d.get("done").and_then(|v| v.as_bool()).unwrap_or(false);
        format!("Marked \"{item}\" as {}", if done { "done" } else { "not done" })
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let n = target(ctx, &req)?;
        let item = first_str(p, &["item", "task", "line"])
            .or_else(|| p.get("item").and_then(|v| v.as_u64()).map(|n| n.to_string()))
            .ok_or_else(|| AppError::BadRequest("item required".into()))?;
        let (body, text_s, done) = text::set_checklist(&n.body, &item, p.param_bool("done"))
            .ok_or_else(|| AppError::NotFound(format!("no checklist item matching \"{item}\" in this note")))?;
        let note = store::update(ctx.db(), req.user_id, &n.id, Patch { body: Some(body), ..Default::default() })?;
        let mut v = brief(&note);
        v["item"] = json!(text_s);
        v["done"] = json!(done);
        let (d, t) = text::checklist_counts(&note.body);
        v["checklist"] = json!(format!("{d}/{t} done"));
        Ok(ActionOutcome::ok("notes_check", v))
    }
}

/* ── notes_tag ──────────────────────────────────────────────── */

pub struct NotesTag;

#[async_trait]
impl Tool for NotesTag {
    fn name(&self) -> &str { "notes_tag" }
    fn aliases(&self) -> &[&str] { &["tag_note", "note_tag", "notes_tags_set"] }
    fn step_label(&self) -> &str { "Tagging the note…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.tag", "Tagging the note…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_tag` — Add or remove tags. params: `{ note_id: string, add?: string[], remove?: string[] }`. Removing a tag written as `#tag` in the body keeps the word and drops the `#`. Returns the note with its `tags`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Retagged note \"{}\"", title_of(d)) }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let n = target(ctx, &req)?;
        let mut add = text::tags_from_value(p.get("add"));
        add.extend(text::tags_from_value(p.get("tags")));
        add.extend(text::tags_from_value(p.get("tag")));
        let remove = text::tags_from_value(p.get("remove"));
        if add.is_empty() && remove.is_empty() {
            return Err(AppError::BadRequest("add or remove required".into()));
        }
        let note = store::retag(ctx.db(), req.user_id, &n.id, &add, &remove)?;
        Ok(ActionOutcome::ok("notes_tag", brief(&note)))
    }
}

/* ── notes_pin ──────────────────────────────────────────────── */

pub struct NotesPin;

#[async_trait]
impl Tool for NotesPin {
    fn name(&self) -> &str { "notes_pin" }
    fn aliases(&self) -> &[&str] { &["pin_note", "note_pin", "unpin_note"] }
    fn step_label(&self) -> &str { "Pinning the note…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.pin", "Pinning the note…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_pin` — Pin a note to the top of the list, or unpin it. params: `{ note_id: string, pinned?: boolean }` (default true).")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        let pinned = d.get("pinned").and_then(|v| v.as_bool()).unwrap_or(true);
        format!("{} note \"{}\"", if pinned { "Pinned" } else { "Unpinned" }, title_of(d))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let n = target(ctx, &req)?;
        let pinned = req.params.param_bool("pinned").or_else(|| req.params.param_bool("pin")).unwrap_or(true);
        let note = store::update(ctx.db(), req.user_id, &n.id, Patch { pinned: Some(pinned), ..Default::default() })?;
        Ok(ActionOutcome::ok("notes_pin", brief(&note)))
    }
}

/* ── notes_archive ──────────────────────────────────────────── */

pub struct NotesArchive;

#[async_trait]
impl Tool for NotesArchive {
    fn name(&self) -> &str { "notes_archive" }
    fn aliases(&self) -> &[&str] { &["archive_note", "note_archive", "unarchive_note"] }
    fn step_label(&self) -> &str { "Archiving the note…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.archive", "Archiving the note…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_archive` — Move a note to the archive (out of the main list, still searchable) or back. params: `{ note_id: string, archived?: boolean }` (default true).")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        let a = d.get("archived").and_then(|v| v.as_bool()).unwrap_or(true);
        format!("{} note \"{}\"", if a { "Archived" } else { "Unarchived" }, title_of(d))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let n = target(ctx, &req)?;
        let archived = req.params.param_bool("archived").or_else(|| req.params.param_bool("archive")).unwrap_or(true);
        let note = store::update(ctx.db(), req.user_id, &n.id, Patch { archived: Some(archived), ..Default::default() })?;
        Ok(ActionOutcome::ok("notes_archive", brief(&note)))
    }
}

/* ── notes_delete ───────────────────────────────────────────── */

pub struct NotesDelete;

#[async_trait]
impl Tool for NotesDelete {
    fn name(&self) -> &str { "notes_delete" }
    fn aliases(&self) -> &[&str] { &["delete_note", "note_delete", "remove_note", "trash_note"] }
    fn step_label(&self) -> &str { "Moving the note to the trash…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.delete", "Moving the note to the trash…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_delete` — Move a note to the trash (restorable for 30 days). params: `{ note_id: string, permanent?: boolean, confirm?: boolean }`. `permanent:true` deletes it for good and needs `confirm:true`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        if d.get("deleted").and_then(|v| v.as_bool()).unwrap_or(false) {
            format!("Deleted note \"{}\" for good", title_of(d))
        } else {
            format!("Moved note \"{}\" to the trash", title_of(d))
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let n = target(ctx, &req)?;
        let db = ctx.db();
        if req.params.param_bool("permanent").unwrap_or(false) {
            if !req.params.param_bool("confirm").unwrap_or(false) {
                return Err(AppError::BadRequest("deleting for good needs confirm:true".into()));
            }
            store::purge(db, req.user_id, &n.id)?;
            return Ok(ActionOutcome::ok("notes_delete", json!({ "note_id": n.id, "title": n.display_title(), "deleted": true })));
        }
        let note = store::trash(db, req.user_id, &n.id)?;
        let mut v = brief(&note);
        v["deleted"] = json!(false);
        v["restorable_days"] = json!(store::TRASH_DAYS);
        Ok(ActionOutcome::ok("notes_delete", v))
    }
}

/* ── notes_restore ──────────────────────────────────────────── */

pub struct NotesRestore;

#[async_trait]
impl Tool for NotesRestore {
    fn name(&self) -> &str { "notes_restore" }
    fn aliases(&self) -> &[&str] { &["restore_note", "note_restore", "undelete_note"] }
    fn step_label(&self) -> &str { "Restoring the note…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.restore", "Restoring the note…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_restore` — Take a note out of the trash. params: `{ note_id: string }`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Restored note \"{}\"", title_of(d)) }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let n = target(ctx, &req)?;
        let note = store::restore(ctx.db(), req.user_id, &n.id)?;
        Ok(ActionOutcome::ok("notes_restore", brief(&note)))
    }
}

/* ── notes_empty_trash ──────────────────────────────────────── */

pub struct NotesEmptyTrash;

#[async_trait]
impl Tool for NotesEmptyTrash {
    fn name(&self) -> &str { "notes_empty_trash" }
    fn aliases(&self) -> &[&str] { &["empty_notes_trash"] }
    fn step_label(&self) -> &str { "Emptying the notes trash…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.emptyTrash", "Emptying the notes trash…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_empty_trash` — Delete every note in the trash for good. params: `{ confirm: true }`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        format!("Deleted {} notes from the trash", d.get("deleted").and_then(|v| v.as_u64()).unwrap_or(0))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        if !req.params.param_bool("confirm").unwrap_or(false) {
            return Err(AppError::BadRequest("emptying the trash needs confirm:true".into()));
        }
        let n = store::empty_trash(ctx.db(), req.user_id)?;
        Ok(ActionOutcome::ok("notes_empty_trash", json!({ "deleted": n })))
    }
}

/* ── notes_tags ─────────────────────────────────────────────── */

pub struct NotesTags;

#[async_trait]
impl Tool for NotesTags {
    fn name(&self) -> &str { "notes_tags" }
    fn aliases(&self) -> &[&str] { &["list_note_tags", "note_tags"] }
    fn step_label(&self) -> &str { "Listing the tags…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.tags", "Listing the tags…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_tags` — The tags in use with how many notes carry each. params: `{}`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        format!("Found {} tags", d.get("count").and_then(|v| v.as_u64()).unwrap_or(0))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let tags: Vec<Value> = store::tag_counts(ctx.db(), req.user_id)?
            .into_iter()
            .map(|(tag, count)| json!({ "tag": tag, "notes": count }))
            .collect();
        Ok(ActionOutcome::ok("notes_tags", json!({ "count": tags.len(), "tags": tags })))
    }
}

/* ── notes_export ───────────────────────────────────────────── */

pub struct NotesExport;

#[async_trait]
impl Tool for NotesExport {
    fn name(&self) -> &str { "notes_export" }
    fn aliases(&self) -> &[&str] { &["export_note", "note_export", "save_note_file"] }
    fn step_label(&self) -> &str { "Saving the note as a file…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.export", "Saving the note as a file…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_export` — Save a note as a Markdown file (.md, pictures included) in the user's home. params: `{ note_id: string, folder?: string }` (home-relative, default \"Documents\"). Returns the file's `path`; Word can open it.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        format!("Saved the note to {}", d.get("path").and_then(|v| v.as_str()).unwrap_or("Documents"))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let n = target(ctx, &req)?;
        let db = ctx.db();
        let md = store::export_markdown(db, req.user_id, &n)?;
        let folder = first_str(req.params, &["folder", "dir", "path"]).unwrap_or_else(|| "Documents".into());
        let home = store::home_for(req.user_id, req.os_home);
        let path = store::save_into_home(&home, &folder, &store::export_name(&n), md.as_bytes())?;
        Ok(ActionOutcome::ok(
            "notes_export",
            json!({ "note_id": n.id, "title": n.display_title(), "path": path, "bytes": md.len() }),
        ))
    }
}

/* ── notes_import ───────────────────────────────────────────── */

pub struct NotesImport;

#[async_trait]
impl Tool for NotesImport {
    fn name(&self) -> &str { "notes_import" }
    fn aliases(&self) -> &[&str] { &["import_note", "note_import"] }
    fn step_label(&self) -> &str { "Importing the file…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.import", "Importing the file…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `notes_import` — Make a note from a .md or .txt file in the user's home. params: `{ path: string }` (home-relative, e.g. \"Documents/ideas.md\"). A leading `# Heading` becomes the title, else the file name. Returns `note_id`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Imported note \"{}\"", title_of(d)) }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let path = first_str(req.params, &["path", "file", "filename"]).ok_or_else(|| AppError::BadRequest("path required".into()))?;
        let home = store::home_for(req.user_id, req.os_home);
        let (name, content) = store::read_from_home(&home, &path)?;
        let note = store::import_text(ctx.db(), req.user_id, &name, &content)?;
        Ok(ActionOutcome::ok("notes_import", brief(&note)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use shiny_plugin_sdk::context::AgentContext;

    fn names() -> Vec<String> {
        all().iter().map(|t| t.name().to_string()).collect()
    }

    #[test]
    fn every_tool_is_documented_and_unique() {
        let n = names();
        let mut sorted = n.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), n.len());
        let skill = include_str!("../../skills/notes.md");
        for t in all() {
            assert!(t.doc_fragment().is_some(), "{} has no doc", t.name());
            assert!(t.name().starts_with("notes_"));
            assert!(skill.contains(&format!("`{}`", t.name())), "skill does not mention {}", t.name());
            assert!(t.step_ui().is_some());
        }
    }

    /// A ctx on a fresh migrated database file.
    fn test_ctx() -> (std::sync::Arc<PluginCtx>, std::path::PathBuf) {
        let (_db, path) = crate::store::tests::test_db(true);
        let config = shiny_plugin_sdk::services::ConfigSnapshot {
            server_host: "127.0.0.1".into(),
            server_port: 8080,
            database_url: format!("sqlite://{}", path.display()),
            ollama_url: String::new(),
            ollama_model: String::new(),
            supertonic_url: String::new(),
            supertonic_voice: String::new(),
            web_dir: "web".into(),
            vosk_models_dir: String::new(),
            auto_start_supertonic: false,
            log_level: "warn".into(),
            plugins_dir: String::new(),
            system_plugins_dir: None,
            admin_token: None,
        };
        (PluginCtx::new(config, shiny_plugin_sdk::manifest::Manifest::new("notes")), path)
    }

    fn call(ctx: &PluginCtx, tool: &dyn Tool, params: Value, home: Option<&str>) -> Result<Value, AppError> {
        let agent: AgentContext = serde_json::from_value(json!({ "lang": "en" })).unwrap();
        let req = ToolRequest { user_id: "u", traveler_id: "u", params: &params, ctx: &agent, os_home: home };
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        let out = rt.block_on(tool.invoke(ctx, req))?;
        Ok(out.data)
    }

    #[test]
    fn tools_end_to_end() {
        let (ctx, path) = test_ctx();
        let c = |tool: &dyn Tool, p: Value| call(&ctx, tool, p, None);
        let made = c(&NotesCreate, json!({ "body": "Groceries\n- [ ] milk\n- [ ] eggs #home" })).unwrap();
        assert_eq!(made["title"], "Groceries");
        assert_eq!(made["tags"], json!(["home"]));
        let id = made["note_id"].as_str().unwrap().to_string();

        c(&NotesUpdate, json!({ "note_id": "groceries", "body": "- [ ] bread", "mode": "append" })).unwrap();
        let read = c(&NotesRead, json!({ "note_id": id })).unwrap();
        assert!(read["body"].as_str().unwrap().ends_with("#home\n- [ ] bread"));

        let checked = c(&NotesCheck, json!({ "note_id": id, "item": "eggs" })).unwrap();
        assert_eq!((checked["item"].as_str(), checked["done"].as_bool()), (Some("eggs #home"), Some(true)));

        c(&NotesTag, json!({ "note_id": id, "add": ["Food"] })).unwrap();
        c(&NotesPin, json!({ "note_id": id })).unwrap();
        let listed = c(&NotesList, json!({})).unwrap();
        assert_eq!(listed["count"], 1);
        assert_eq!(listed["notes"][0]["pinned"], true);
        assert_eq!(listed["notes"][0]["checklist"], "1/3 done");
        let tags = c(&NotesTags, json!({})).unwrap();
        assert_eq!(tags["count"], 2);

        let found = c(&NotesSearch, json!({ "query": "bread" })).unwrap();
        assert_eq!(found["count"], 1);
        assert!(found["notes"][0]["match"].as_str().unwrap().contains("bread"));
        assert!(c(&NotesSearch, json!({})).is_err());

        // Export to a home, then import it back.
        let home = std::env::temp_dir().join(format!("notes-tool-home-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();
        let exported = call(&ctx, &NotesExport, json!({ "note_id": id }), home.to_str()).unwrap();
        assert_eq!(exported["path"], "Documents/Groceries.md");
        let imported = call(&ctx, &NotesImport, json!({ "path": "Documents/Groceries.md" }), home.to_str()).unwrap();
        assert_eq!(imported["title"], "Groceries");
        let _ = std::fs::remove_dir_all(&home);

        // Trash, restore, delete for good only with confirm.
        let del = c(&NotesDelete, json!({ "note_id": id })).unwrap();
        assert_eq!(del["trashed"], true);
        assert!(c(&NotesUpdate, json!({ "note_id": id, "body": "x" })).is_err());
        c(&NotesRestore, json!({ "note_id": id })).unwrap();
        assert!(c(&NotesDelete, json!({ "note_id": id, "permanent": true })).is_err());
        let gone = c(&NotesDelete, json!({ "note_id": id, "permanent": true, "confirm": true })).unwrap();
        assert_eq!(gone["deleted"], true);
        assert!(c(&NotesRead, json!({ "note_id": id })).is_err());
        let _ = std::fs::remove_file(path);
    }
}
