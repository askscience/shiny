//! Word tools beyond writing: find and replace, comments, footnotes and
//! templates — everything the window's Find, Comments, Footnote and
//! "New from template" do, for the agent.

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};
use wordcraft_doc::Document;

use super::target_doc;
use crate::engine;
use crate::extras::{self, Comment, Extras, Mark, Note, NoteKind};
use crate::find::{self, Query};
use crate::templates;

/// Who the agent's comments are from.
const AI_AUTHOR: &str = "Assistant";

/// Title and content of a document of the caller's.
async fn load(ctx: &PluginCtx, req: &ToolRequest<'_>, doc_id: &str) -> Result<(String, Document, Extras), AppError> {
    let row = sqlx::query_as::<_, (String, Vec<u8>)>("SELECT title, odt FROM documents WHERE id = ?1 AND user_id = ?2")
        .bind(doc_id)
        .bind(req.traveler_id)
        .fetch_optional(ctx.pool().await)
        .await?
        .ok_or_else(|| AppError::NotFound("Document not found".into()))?;
    let (doc, extras) = engine::read(&row.1)?;
    Ok((row.0, doc, extras))
}

async fn store(ctx: &PluginCtx, req: &ToolRequest<'_>, doc_id: &str, doc: &Document, extras: &Extras) -> Result<(), AppError> {
    let odt = engine::write(doc, extras)?;
    sqlx::query("UPDATE documents SET odt = ?1, updated_at = datetime('now') WHERE id = ?2 AND user_id = ?3")
        .bind(&odt)
        .bind(doc_id)
        .bind(req.traveler_id)
        .execute(ctx.pool().await)
        .await?;
    crate::search::refresh(ctx, req.traveler_id, doc_id);
    Ok(())
}

fn now_iso() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn query_from<'a>(p: &'a Value, needle: &'a str) -> Query<'a> {
    Query {
        needle,
        match_case: p.param_bool("match_case").unwrap_or(false),
        whole_word: p.param_bool("whole_word").unwrap_or(false),
    }
}

/* ── doc_find ───────────────────────────────────────────────── */

pub struct DocFind;

#[async_trait]
impl Tool for DocFind {
    fn name(&self) -> &str { "doc_find" }
    fn aliases(&self) -> &[&str] { &["find_in_document", "doc_search"] }
    fn step_label(&self) -> &str { "Searching the document…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `doc_find` — Find text in a document. params: `{ doc_id?, text: string, match_case?: bool, whole_word?: bool }` — returns how many times it occurs and up to 20 matches in context (the match in **bold**).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Found {n} matches")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let text = req.params.param_str("text").or_else(|| req.params.param_str("find")).unwrap_or_default();
        if text.is_empty() {
            return Ok(ActionOutcome::error("doc_find", "text required — what to look for"));
        }
        let doc_id = target_doc(ctx, &req).await?;
        let (title, doc, _) = load(ctx, &req, &doc_id).await?;
        let (count, matches) = find::find_in_doc(&doc, &query_from(req.params, &text), 20);
        Ok(ActionOutcome::ok("doc_find", json!({ "doc_id": doc_id, "title": title, "count": count, "matches": matches })))
    }
}

/* ── doc_replace ────────────────────────────────────────────── */

pub struct DocReplace;

#[async_trait]
impl Tool for DocReplace {
    fn name(&self) -> &str { "doc_replace" }
    fn aliases(&self) -> &[&str] { &["replace_in_document", "doc_replace_all", "find_replace"] }
    fn step_label(&self) -> &str { "Replacing text…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `doc_replace` — Find and replace in a document, keeping formatting, notes and comments. params: `{ doc_id?, find: string, replace: string, match_case?: bool, whole_word?: bool, all?: bool }` — `all` defaults to true (every occurrence); false replaces only the first. Returns `replaced`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("replaced").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Replaced {n} occurrences")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let needle = req.params.param_str("find").or_else(|| req.params.param_str("old")).unwrap_or_default();
        if needle.is_empty() {
            return Ok(ActionOutcome::error("doc_replace", "find required — the text to replace"));
        }
        let with = req.params.param_str("replace").or_else(|| req.params.param_str("new")).unwrap_or_default();
        let all = req.params.param_bool("all").unwrap_or(true);
        let doc_id = target_doc(ctx, &req).await?;
        let (title, mut doc, extras) = load(ctx, &req, &doc_id).await?;
        let n = find::replace_in_doc(&mut doc, &query_from(req.params, &needle), &with, if all { None } else { Some(1) });
        if n == 0 {
            return Ok(ActionOutcome::error("doc_replace", format!("\"{needle}\" is not in the document (check doc_read for the exact wording)")));
        }
        store(ctx, &req, &doc_id, &doc, &extras).await?;
        Ok(ActionOutcome::ok("doc_replace", json!({ "doc_id": doc_id, "title": title, "replaced": n })))
    }
}

/* ── doc_comments ───────────────────────────────────────────── */

fn comment_json(c: &Comment) -> Value {
    json!({ "comment_id": c.id, "author": c.author, "date": c.date, "text": c.text })
}

/// The comment threads in document order.
fn threads(doc: &Document, extras: &Extras, resolved_too: bool) -> Vec<Value> {
    let anchors = extras::anchors(doc);
    let order: Vec<u32> = extras::doc_marks(doc).into_iter().filter_map(|m| if let Mark::Start(i) = m { Some(i) } else { None }).collect();
    order
        .iter()
        .filter_map(|id| extras.comment(*id))
        .filter(|c| c.parent.is_none() && (resolved_too || !c.resolved))
        .map(|c| {
            let mut v = comment_json(c);
            v["anchor"] = json!(anchors.get(&c.id).cloned().unwrap_or_default());
            v["resolved"] = json!(c.resolved);
            v["replies"] = json!(extras.replies(c.id).map(comment_json).collect::<Vec<_>>());
            v
        })
        .collect()
}

pub struct DocComments;

#[async_trait]
impl Tool for DocComments {
    fn name(&self) -> &str { "doc_comments" }
    fn aliases(&self) -> &[&str] { &["list_comments", "doc_list_comments"] }
    fn step_label(&self) -> &str { "Reading comments…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `doc_comments` — List a document's comments. params: `{ doc_id?, resolved?: bool }` — threads in document order: `comment_id`, `anchor` (the text commented on), `author`, `date`, `text`, `resolved`, `replies`. Resolved threads are included unless `resolved` is false.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Read {n} comments")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let doc_id = target_doc(ctx, &req).await?;
        let (title, doc, extras) = load(ctx, &req, &doc_id).await?;
        let list = threads(&doc, &extras, req.params.param_bool("resolved").unwrap_or(true));
        Ok(ActionOutcome::ok("doc_comments", json!({ "doc_id": doc_id, "title": title, "count": list.len(), "comments": list })))
    }
}

/* ── doc_comment ────────────────────────────────────────────── */

pub struct DocComment;

#[async_trait]
impl Tool for DocComment {
    fn name(&self) -> &str { "doc_comment" }
    fn aliases(&self) -> &[&str] { &["comment_document", "add_comment", "doc_add_comment"] }
    fn step_label(&self) -> &str { "Updating comments…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `doc_comment` — Add, answer, resolve or delete a comment. params: `{ doc_id?, action?: \"add\"|\"reply\"|\"resolve\"|\"reopen\"|\"edit\"|\"delete\", anchor?: string, text?: string, comment_id?: number }` — `add` (default) comments on the first occurrence of `anchor` (exact text from the document) with `text`; `reply` answers `comment_id` with `text`; `resolve`/`reopen`/`delete` act on `comment_id` (deleting a thread removes its replies); `edit` changes the text of `comment_id`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        match data.get("action").and_then(|v| v.as_str()).unwrap_or("add") {
            "reply" => "Replied to a comment".into(),
            "resolve" => "Resolved a comment".into(),
            "reopen" => "Reopened a comment".into(),
            "delete" => "Deleted a comment".into(),
            "edit" => "Edited a comment".into(),
            _ => "Added a comment".into(),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let action = req.params.param_str("action").unwrap_or_else(|| "add".into()).trim().to_ascii_lowercase();
        let text = req.params.param_str("text").map(|t| t.trim().to_string()).unwrap_or_default();
        let doc_id = target_doc(ctx, &req).await?;
        let (title, mut doc, mut extras) = load(ctx, &req, &doc_id).await?;
        let err = |m: String| Ok(ActionOutcome::error("doc_comment", m));
        let target = req.params.param_u32("comment_id");
        let mut data = json!({ "doc_id": doc_id, "title": title, "action": action });
        match action.as_str() {
            "add" | "new" => {
                let anchor = req.params.param_str("anchor").or_else(|| req.params.param_str("on")).unwrap_or_default();
                if anchor.trim().is_empty() || text.is_empty() {
                    return err("add needs `anchor` (the text to comment on) and `text`".into());
                }
                let id = extras.next_comment_id();
                let exact = Query { needle: &anchor, match_case: true, whole_word: false };
                let placed = find::wrap_first(&mut doc, &exact, &Mark::Start(id).token(), &Mark::End(id).token())
                    || find::wrap_first(&mut doc, &Query::new(&anchor), &Mark::Start(id).token(), &Mark::End(id).token());
                if !placed {
                    return err(format!("\"{anchor}\" is not in the document; quote a short exact passage (doc_read shows the text)"));
                }
                extras.comments.push(Comment { id, parent: None, author: AI_AUTHOR.into(), date: now_iso(), text, resolved: false });
                data["comment_id"] = json!(id);
            }
            "reply" | "answer" => {
                let Some(root) = target.and_then(|id| extras.comment(id)).map(|c| c.parent.unwrap_or(c.id)) else {
                    return err("reply needs the `comment_id` of an existing comment (see doc_comments)".into());
                };
                if text.is_empty() {
                    return err("reply needs `text`".into());
                }
                let id = extras.next_comment_id();
                extras.comments.push(Comment { id, parent: Some(root), author: AI_AUTHOR.into(), date: now_iso(), text, resolved: false });
                data["comment_id"] = json!(id);
            }
            "resolve" | "reopen" | "unresolve" => {
                let Some(c) = target.and_then(|id| extras.comments.iter_mut().find(|c| c.id == id)) else {
                    return err("needs the `comment_id` of an existing comment (see doc_comments)".into());
                };
                c.resolved = action == "resolve";
                data["comment_id"] = json!(c.id);
            }
            "edit" => {
                let Some(c) = target.and_then(|id| extras.comments.iter_mut().find(|c| c.id == id)) else {
                    return err("edit needs the `comment_id` of an existing comment (see doc_comments)".into());
                };
                if text.is_empty() {
                    return err("edit needs the new `text`".into());
                }
                c.text = text;
                data["comment_id"] = json!(c.id);
            }
            "delete" | "remove" => {
                let Some(c) = target.and_then(|id| extras.comment(id)).cloned() else {
                    return err("delete needs the `comment_id` of an existing comment (see doc_comments)".into());
                };
                if c.parent.is_some() {
                    extras.comments.retain(|x| x.id != c.id);
                } else {
                    extras.comments.retain(|x| x.id != c.id && x.parent != Some(c.id));
                    // Its markers go: an empty start/end pair is left to the
                    // writer, which drops markers without a comment.
                }
                data["comment_id"] = json!(c.id);
            }
            other => return err(format!("Unknown action \"{other}\" — use add, reply, resolve, reopen, edit or delete")),
        }
        store(ctx, &req, &doc_id, &doc, &extras).await?;
        Ok(ActionOutcome::ok("doc_comment", data))
    }
}

/* ── doc_footnote ───────────────────────────────────────────── */

/// The note shown as number `n` of `kind` (1-based, document order).
fn note_by_number(doc: &Document, extras: &Extras, kind: NoteKind, n: usize) -> Option<u32> {
    let nums = extras.numbers(&extras::doc_marks(doc));
    nums.iter().find(|(_, (k, m))| *k == kind && *m == n).map(|(id, _)| *id)
}

pub struct DocFootnote;

#[async_trait]
impl Tool for DocFootnote {
    fn name(&self) -> &str { "doc_footnote" }
    fn aliases(&self) -> &[&str] { &["add_footnote", "doc_add_footnote", "doc_endnote", "add_endnote"] }
    fn step_label(&self) -> &str { "Updating notes…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `doc_footnote` — Add, change or remove a footnote or endnote. params: `{ doc_id?, action?: \"add\"|\"edit\"|\"delete\", after?: string, text?: string, kind?: \"footnote\"|\"endnote\", number?: number }` — `add` (default) puts the note's number right after the first occurrence of `after` (exact text from the document) with `text`; `edit`/`delete` act on the note shown as `number` (of `kind`, footnotes by default; `doc_read` shows them as `[^1]`, endnotes as `[^e1]`). Numbering is automatic.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        match data.get("action").and_then(|v| v.as_str()).unwrap_or("add") {
            "edit" => "Changed a note".into(),
            "delete" => "Removed a note".into(),
            _ => "Added a note".into(),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let action = req.params.param_str("action").unwrap_or_else(|| "add".into()).trim().to_ascii_lowercase();
        let text = req.params.param_str("text").map(|t| t.trim().to_string()).unwrap_or_default();
        let kind_raw = req.params.param_str("kind").unwrap_or_default();
        let Some(kind) = NoteKind::parse(&kind_raw) else {
            return Ok(ActionOutcome::error("doc_footnote", "kind must be \"footnote\" or \"endnote\""));
        };
        let doc_id = target_doc(ctx, &req).await?;
        let (title, mut doc, mut extras) = load(ctx, &req, &doc_id).await?;
        let err = |m: String| Ok(ActionOutcome::error("doc_footnote", m));
        let mut data = json!({ "doc_id": doc_id, "title": title, "action": action, "kind": kind });
        match action.as_str() {
            "add" | "new" | "insert" => {
                let after = req.params.param_str("after").or_else(|| req.params.param_str("anchor")).unwrap_or_default();
                if after.trim().is_empty() || text.is_empty() {
                    return err("add needs `after` (the text the note follows) and `text`".into());
                }
                let id = extras.next_note_id();
                let token = Mark::Note(id).token();
                let exact = Query { needle: &after, match_case: true, whole_word: false };
                let placed = find::wrap_first(&mut doc, &exact, "", &token) || find::wrap_first(&mut doc, &Query::new(&after), "", &token);
                if !placed {
                    return err(format!("\"{after}\" is not in the document; quote a short exact passage (doc_read shows the text)"));
                }
                extras.notes.push(Note { id, kind, text });
                let nums = extras.numbers(&extras::doc_marks(&doc));
                if let Some((k, n)) = nums.get(&id) {
                    data["number"] = json!(extras::note_label(*k, *n));
                }
            }
            "edit" | "delete" | "remove" => {
                let Some(n) = req.params.param_u32("number").map(|n| n as usize) else {
                    return err("needs `number`: the note as numbered in the document".into());
                };
                let Some(id) = note_by_number(&doc, &extras, kind, n) else {
                    return err(format!("There is no {} {n}", if kind == NoteKind::Endnote { "endnote" } else { "footnote" }));
                };
                if action == "edit" {
                    if text.is_empty() {
                        return err("edit needs the new `text`".into());
                    }
                    if let Some(note) = extras.notes.iter_mut().find(|x| x.id == id) {
                        note.text = text;
                    }
                } else {
                    // The writer drops a marker whose note is gone.
                    extras.notes.retain(|x| x.id != id);
                }
                data["number"] = json!(n);
            }
            other => return err(format!("Unknown action \"{other}\" — use add, edit or delete")),
        }
        store(ctx, &req, &doc_id, &doc, &extras).await?;
        Ok(ActionOutcome::ok("doc_footnote", data))
    }
}

/* ── doc_templates ──────────────────────────────────────────── */

pub struct DocTemplates;

#[async_trait]
impl Tool for DocTemplates {
    fn name(&self) -> &str { "doc_templates" }
    fn aliases(&self) -> &[&str] { &["list_templates", "document_templates"] }
    fn step_label(&self) -> &str { "Listing templates…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `doc_templates` — The starting documents `doc_create { template }` accepts. params: `{}` — returns `id`, `summary`, `design` and the Markdown `skeleton` of each.")
    }
    fn humanize(&self, _r: &str, _data: &Value) -> String {
        "Listed document templates".into()
    }

    async fn invoke(&self, _ctx: &PluginCtx, _req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let date = templates::today();
        let list: Vec<Value> = templates::TEMPLATES
            .iter()
            .map(|t| json!({ "id": t.id, "summary": t.summary, "design": t.design(""), "skeleton": t.markdown(&date) }))
            .collect();
        Ok(ActionOutcome::ok("doc_templates", json!({ "templates": list })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_dates_look_right() {
        let d = now_iso();
        assert_eq!(d.len(), 19, "{d}");
        assert_eq!(&d[4..5], "-");
        assert_eq!(&d[10..11], "T");
    }
}
