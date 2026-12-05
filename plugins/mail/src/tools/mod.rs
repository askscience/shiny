//! Mail plugin tools: `mail_status`, `mail_list`, `mail_read`, `mail_search`,
//! `mail_sync`, `mail_send`, `mail_save_attachment`, `mail_mark`,
//! `mail_move`, `mail_archive`, `mail_delete`, `mail_reply`, `mail_drafts`,
//! `mail_thread`.
//!
//! List/read/search read from the LOCAL cache (`crate::cache`), kept current
//! by the account's long-lived IMAP session; a folder older than a minute is
//! synced incrementally first. Sending stays live via SMTP and is the only
//! way out: `mail_reply` prepares a threaded reply as a draft and the model
//! sends it with `mail_send`, the tool the core asks the user to approve.

use async_trait::async_trait;
use serde_json::{json, Value};
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::{attach, cache, compose, drafts, mail, sync};

pub struct MailStatus;
pub struct MailList;
pub struct MailRead;
pub struct MailSearch;
pub struct MailSync;
pub struct MailSend;
pub struct MailSaveAttachment;
pub struct MailMark;
pub struct MailMove;
pub struct MailArchive;
pub struct MailDelete;
pub struct MailReply;
pub struct MailDrafts;
pub struct MailThread;

/// Message ids from `ids` (list or comma string) and/or `id`.
fn ids_param(params: &Value) -> Vec<String> {
    let mut ids = str_array(params.get("ids").unwrap_or(&Value::Null));
    match params.get("id") {
        Some(Value::String(s)) if !s.trim().is_empty() => ids.push(s.trim().to_string()),
        Some(Value::Number(n)) => ids.push(n.to_string()),
        _ => {}
    }
    ids.dedup();
    ids
}

/// The folder a tool names (`starred` is the starred view).
fn folder_param(params: &Value) -> String {
    match params.get("folder").and_then(|v| v.as_str()).map(str::trim) {
        Some("starred") | Some("flagged") => cache::STARRED.to_string(),
        Some(f) if !f.is_empty() => cache::canon_folder(f),
        _ => "INBOX".into(),
    }
}

/// Where a message lives for the model: the pseudo-folder never leaks.
fn shown_folder(folder: &str) -> &str {
    if folder == cache::STARRED { "starred" } else { folder }
}

/// Bound a body for the model's context.
fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let cut: String = text.chars().take(max).collect();
    format!("{cut}\n[... truncated]")
}

/// A list of strings, or one string (comma- or semicolon-separated): models
/// often pass `"to":"a@x.com"` for a single recipient.
fn str_array(v: &Value) -> Vec<String> {
    if let Some(s) = v.as_str() {
        return s
            .split([',', ';'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect();
    }
    v.as_array()
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default()
}

/// Refuse an email with neither a subject nor a body (attachments alone do
/// not count: an attachment-only mail still needs a subject).
fn check_has_content(subject: &str, body: &str) -> Result<(), AppError> {
    if subject.trim().is_empty() && body.trim().is_empty() {
        return Err(AppError::BadRequest(
            "mail_send needs a subject or a body; refusing to send an empty email".into(),
        ));
    }
    Ok(())
}

#[async_trait]
impl Tool for MailStatus {
    fn name(&self) -> &str { "mail_status" }
    fn step_label(&self) -> &str { "Checking mail accounts…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_status` — Summarise the user's mail setup: which accounts are configured, verified and connected. params: `{}`")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let accounts = data.get("accounts").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
        let verified = data
            .get("accounts")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter(|x| x.get("verified").and_then(|b| b.as_bool()).unwrap_or(false)).count())
            .unwrap_or(0);
        format!("Mail: {verified}/{accounts} account(s) verified")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let accounts = mail::list_accounts(ctx.db(), req.user_id)?;
        Ok(ActionOutcome::ok("mail_status", json!({
            "configured": accounts.iter().any(|a| a.verified),
            "accounts": accounts.iter().map(|a| a.to_json(false)).collect::<Vec<_>>(),
        })))
    }
}

#[async_trait]
impl Tool for MailList {
    fn name(&self) -> &str { "mail_list" }
    fn step_label(&self) -> &str { "Listing messages…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_list` — List messages in a folder (default INBOX) from the local cache. params: `{ account?: string, folder?: string, page?: number, filter?: \"unread\"|\"flagged\", threads?: boolean }`. `folder: \"starred\"` lists starred mail of every folder; `threads: true` returns one row per conversation. Returns up to 60 envelopes with id, folder, subject, sender, date, seen, flagged.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("messages").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
        let folder = data.get("folder").and_then(|v| v.as_str()).unwrap_or("INBOX");
        format!("Listed {n} message(s) in {folder}")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let account = req.params.param_str("account");
        let folder = folder_param(req.params);
        let page = req.params.param_u32("page").unwrap_or(0);
        let filter = cache::Filter::parse(req.params.param_str("filter").as_deref());
        let threads = req.params.param_bool("threads").unwrap_or(false);
        let a = mail::resolve_account(ctx.db(), req.user_id, account.as_deref())?;

        // Never-synced or older than a minute: an incremental sync first
        // (one STATUS when nothing changed).
        sync::ensure_fresh(ctx.db(), req.user_id, &a, &folder, true).await?;

        let offset = (page as usize) * cache::PAGE_SIZE;
        let (messages, total) = if threads {
            (
                cache::list_threads(ctx.db(), req.user_id, &a.id, &folder, filter, cache::PAGE_SIZE, offset)?,
                cache::count_threads(ctx.db(), req.user_id, &a.id, &folder, filter)?,
            )
        } else {
            (
                cache::list_filtered(ctx.db(), req.user_id, &a.id, &folder, filter, cache::PAGE_SIZE, offset)?,
                cache::count_filtered(ctx.db(), req.user_id, &a.id, &folder, filter)?,
            )
        };
        Ok(ActionOutcome::ok("mail_list", json!({ "folder": shown_folder(&folder), "messages": messages, "total": total, "page": page, "threads": threads })))
    }
}

#[async_trait]
impl Tool for MailRead {
    fn name(&self) -> &str { "mail_read" }
    fn step_label(&self) -> &str { "Reading message…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_read` — Fetch one full message from the local cache. params: `{ account?: string, folder?: string, id: string }` where `id` and `folder` come from `mail_list`/`mail_search`. Returns subject, from, to, cc, date, body, seen, flagged, thread_id, attachments.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let subject = data.get("subject").and_then(|v| v.as_str()).unwrap_or("(no subject)");
        format!("Read message: {subject}")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let account = req.params.param_str("account");
        let folder = folder_param(req.params);
        let id = req.params.require_str("id")?;
        let a = mail::resolve_account(ctx.db(), req.user_id, account.as_deref())?;
        let account_email = a.email.clone();
        // From the starred view: the message's own folder.
        let folder = if folder == cache::STARRED {
            find_folder(ctx, req.user_id, &a.id, &id)?
        } else {
            folder
        };

        // Prefer the cache; refetch (then re-cache) when the row is missing OR
        // is envelope-only (a cache hit without a body used to reach the
        // model as an empty message).
        let mut message = compose::load_message(ctx.db(), req.user_id, &a, &folder, &id).await?;

        // Include the source folder + account email so the frontend can open
        // the right message in the right folder, and the AI knows its origin.
        if let Some(obj) = message.as_object_mut() {
            obj.insert("folder".into(), json!(folder));
            obj.insert("account".into(), json!(account_email));
        }
        Ok(ActionOutcome::ok("mail_read", message))
    }
}

#[async_trait]
impl Tool for MailSearch {
    fn name(&self) -> &str { "mail_search" }
    fn step_label(&self) -> &str { "Searching mail…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_search` — Full-text search of cached mail (subject, from, to, cc, body; word prefixes, accents ignored; `from:ann`, `to:`, `subject:` narrow a word). params: `{ account?: string, folder?: string, query: string }`. Omit `folder` to search all folders (never-cached folders with mail, up to 8, are downloaded first). Returns up to 60 matching envelopes, each with its folder.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("messages").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
        format!("Found {n} matching message(s)")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let account = req.params.param_str("account");
        let folder = req.params.param_str("folder");
        let query = req.params.require_str("query")?;
        let a = mail::resolve_account(ctx.db(), req.user_id, account.as_deref())?;

        // Backfill the requested folder (or, with no folder, INBOX and the
        // account's never-cached folders) on first use; then search local.
        let folder = folder.filter(|f| !f.trim().is_empty() && f != "starred");
        sync::backfill_for_search(ctx.db(), req.user_id, &a, folder.as_deref()).await?;

        let messages = cache::search(ctx.db(), req.user_id, Some(&a.id), folder.as_deref(), &query, 60)?;
        Ok(ActionOutcome::ok("mail_search", json!({ "query": query, "messages": messages })))
    }
}

#[async_trait]
impl Tool for MailSync {
    fn name(&self) -> &str { "mail_sync" }
    fn aliases(&self) -> &[&str] { &["refresh_mail", "sync_mail"] }
    fn step_label(&self) -> &str { "Syncing mail…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_sync` — Bring a folder of the local cache up to date now (new mail, flag changes, removed mail). params: `{ account?: string, folder?: string = \"INBOX\" }`. INBOX is also kept current on its own while the plugin runs.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("new").and_then(|v| v.as_u64()).unwrap_or(0);
        let total = data.get("total").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Mail synced: {n} new, {total} cached")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let account = req.params.param_str("account");
        let folder = req.params.param_str("folder").unwrap_or_else(|| "INBOX".into());
        let a = mail::resolve_account(ctx.db(), req.user_id, account.as_deref())?;
        let summary = sync::sync_folder(ctx.db(), req.user_id, a, folder).await?;
        Ok(ActionOutcome::ok("mail_sync", summary))
    }
}

/// `{ folder, id }` (or just an id string) naming a cached message.
fn message_ref(v: Option<&Value>, default_folder: &str) -> Option<(String, String)> {
    match v? {
        Value::String(id) if !id.trim().is_empty() => Some((default_folder.to_string(), id.trim().to_string())),
        Value::Number(n) => Some((default_folder.to_string(), n.to_string())),
        Value::Object(o) => {
            let id = match o.get("id")? {
                Value::String(s) => s.trim().to_string(),
                Value::Number(n) => n.to_string(),
                _ => return None,
            };
            let folder = o.get("folder").and_then(|f| f.as_str()).filter(|f| !f.is_empty()).unwrap_or(default_folder);
            Some((cache::canon_folder(folder), id))
        }
        _ => None,
    }
}

#[async_trait]
impl Tool for MailSend {
    fn name(&self) -> &str { "mail_send" }
    fn step_label(&self) -> &str { "Sending email…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_send` — Compose and send an email. params: `{ account?: string, to: string[], cc?: string[], bcc?: string[], subject: string, body: string, attachments?: string[], reply_to?: { folder, id }, forward_of?: { folder, id }, draft_id?: string }`. The sender is the account's email. `reply_to` threads the email as a reply to that cached message (In-Reply-To/References) and marks it answered; `forward_of` keeps a forward in the thread; `draft_id` (from `mail_reply`/`mail_drafts`) deletes that draft once sent. `attachments` are files in the user's home, as home-relative paths (e.g. `Documents/report.pdf`, the paths the Files tools return); 18 MB total at most. Refused when `subject` and `body` are both empty.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let to = data.get("to").and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(", ")).unwrap_or_default();
        let attached = data.get("attachments").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
        if data.get("sent").and_then(|v| v.as_bool()) == Some(false) {
            format!("Email to {to} was already sent (skipped duplicate)")
        } else if attached > 0 {
            format!("Sent email to {to} with {attached} attachment(s)")
        } else {
            format!("Sent email to {to}")
        }
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let account = req.params.param_str("account");
        let a = mail::resolve_account(ctx.db(), req.user_id, account.as_deref())?;
        let draft_id = req.params.param_str("draft_id").filter(|d| !d.trim().is_empty());
        let draft = match &draft_id {
            Some(id) => Some(drafts::get(ctx.db(), req.user_id, id)?.ok_or_else(|| AppError::NotFound("draft not found".into()))?),
            None => None,
        };
        let from_draft = |k: &str| -> Vec<String> {
            draft.as_ref().and_then(|d| d[k].as_array()).map(|v| v.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
        };
        let mut to = str_array(req.params.get("to").unwrap_or(&Value::Null));
        if to.is_empty() {
            to = from_draft("to");
        }
        if to.is_empty() {
            return Err(AppError::BadRequest("mail_send requires at least one recipient in 'to'".into()));
        }
        let mut cc = str_array(req.params.get("cc").unwrap_or(&Value::Null));
        if cc.is_empty() && req.params.get("cc").is_none() {
            cc = from_draft("cc");
        }
        let mut bcc = str_array(req.params.get("bcc").unwrap_or(&Value::Null));
        if bcc.is_empty() && req.params.get("bcc").is_none() {
            bcc = from_draft("bcc");
        }
        let subject = req.params.param_str("subject")
            .or_else(|| draft.as_ref().and_then(|d| d["subject"].as_str().map(String::from)))
            .unwrap_or_default();
        let body = req.params.param_str("body")
            .or_else(|| draft.as_ref().and_then(|d| d["body"].as_str().map(String::from)))
            .unwrap_or_default();
        check_has_content(&subject, &body)?;
        let folder = folder_param(req.params);
        let mut reply_to = message_ref(req.params.get("reply_to"), &folder)
            .or_else(|| req.params.param_str("in_reply_to_id").map(|id| (folder.clone(), id)));
        // A draft made by `mail_reply` remembers what it answers.
        if reply_to.is_none() {
            if let Some(d) = &draft {
                let (f, u) = (d["reply_folder"].as_str().unwrap_or(""), d["reply_uid"].as_str().unwrap_or(""));
                if !f.is_empty() && !u.is_empty() {
                    reply_to = Some((f.to_string(), u.to_string()));
                }
            }
        }
        let forward_of = message_ref(req.params.get("forward_of"), &folder);
        // A single path is accepted as well as a list; objects may carry a
        // display `filename` next to the `path`.
        let refs: Vec<attach::AttachmentRef> = match req.params.get("attachments") {
            Some(Value::String(p)) => vec![attach::AttachmentRef { path: p.clone(), filename: None }],
            Some(Value::Array(items)) => items
                .iter()
                .filter_map(|item| match item {
                    Value::String(p) => Some(attach::AttachmentRef { path: p.clone(), filename: None }),
                    Value::Object(_) => serde_json::from_value(item.clone()).ok(),
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        };
        let attachments = attach::load_refs(req.user_id, req.os_home, &refs, 0)?;
        let names: Vec<String> = attachments.iter().map(|a| a.filename.clone()).collect();
        let html = draft.as_ref().and_then(|d| d["html"].as_str()).filter(|h| !h.trim().is_empty() && req.params.get("body").is_none()).map(String::from);
        let sent = crate::routes::send_from_tool(ctx.db(), req.user_id, &a, to.clone(), cc, bcc, subject, body, html, attachments, reply_to.clone(), forward_of, draft_id).await?;
        Ok(ActionOutcome::ok("mail_send", json!({ "to": to, "sent": sent.sent, "attachments": names, "reply": reply_to.is_some(), "message_id": sent.message_id })))
    }
}

#[async_trait]
impl Tool for MailSaveAttachment {
    fn name(&self) -> &str { "mail_save_attachment" }
    fn step_label(&self) -> &str { "Saving attachment…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_save_attachment` — Save an attachment of a received message into the user's home. params: `{ account?: string, folder?: string, id: string, index?: number, dir?: string }`; `index` is the attachment's position in `mail_read`'s `attachments` (default 0), `dir` a home-relative folder (default `Downloads`). Returns the saved path — use it to open the file, or to attach it to a `mail_send`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let path = data.get("path").and_then(|v| v.as_str()).unwrap_or("");
        format!("Saved attachment to {path}")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let account = req.params.param_str("account");
        let folder = folder_param(req.params);
        let id = req.params.require_str("id")?;
        let index = req.params.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let dir = req.params.param_str("dir").filter(|d| !d.trim().is_empty()).unwrap_or_else(|| "Downloads".into());
        let a = mail::resolve_account(ctx.db(), req.user_id, account.as_deref())?;
        let folder = if folder == cache::STARRED { find_folder(ctx, req.user_id, &a.id, &id)? } else { folder };
        let att = attach::fetch_attachment(req.user_id, a, folder, id, index).await?;
        let path = attach::save_into_home(req.user_id, req.os_home, &dir, &att.filename, &att.bytes)?;
        Ok(ActionOutcome::ok(
            "mail_save_attachment",
            json!({ "path": path, "name": att.filename, "size": att.bytes.len() }),
        ))
    }
}

/// The real folder of a message opened from the starred view.
fn find_folder(ctx: &PluginCtx, user_id: &str, account_id: &str, id: &str) -> Result<String, AppError> {
    let rows = ctx.db().query(
        "SELECT folder FROM mail_messages WHERE user_id = ?1 AND account_id = ?2 AND uid = ?3 \
         ORDER BY flagged DESC, CASE WHEN folder = 'INBOX' THEN 0 ELSE 1 END LIMIT 1",
        &[
            shiny_plugin_sdk::db::Value::text(user_id),
            shiny_plugin_sdk::db::Value::text(account_id),
            shiny_plugin_sdk::db::Value::text(id),
        ],
    )?;
    rows.first()
        .map(|r| shiny_plugin_sdk::util::as_text(&r[0]))
        .filter(|f| !f.is_empty())
        .ok_or_else(|| AppError::NotFound("message not found in the cache; pass its folder".into()))
}

/// Account, real folder and ids of an action tool's request.
fn action_target(ctx: &PluginCtx, req: &ToolRequest<'_>) -> Result<(mail::Account, String, Vec<String>), AppError> {
    let account = req.params.param_str("account");
    let a = mail::resolve_account(ctx.db(), req.user_id, account.as_deref())?;
    let ids = ids_param(req.params);
    if ids.is_empty() {
        return Err(AppError::BadRequest("pass the message `id` (or `ids`) from mail_list/mail_search".into()));
    }
    if ids.len() > 200 {
        return Err(AppError::BadRequest("at most 200 messages per call".into()));
    }
    let mut folder = folder_param(req.params);
    if folder == cache::STARRED {
        folder = find_folder(ctx, req.user_id, &a.id, &ids[0])?;
    }
    Ok((a, folder, ids))
}

fn count_of(data: &Value, key: &str) -> u64 {
    data.get(key).and_then(|v| v.as_u64()).unwrap_or(0)
}

#[async_trait]
impl Tool for MailMark {
    fn name(&self) -> &str { "mail_mark" }
    fn step_label(&self) -> &str { "Marking messages…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_mark` — Mark messages read/unread and/or starred/unstarred, on the server too. params: `{ account?: string, folder?: string, id?: string, ids?: string[], seen?: boolean, flagged?: boolean }`. Pass at least one of `seen` and `flagged`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = count_of(data, "count");
        let mut parts = Vec::new();
        match data.get("seen").and_then(|v| v.as_bool()) {
            Some(true) => parts.push("read"),
            Some(false) => parts.push("unread"),
            None => {}
        }
        match data.get("flagged").and_then(|v| v.as_bool()) {
            Some(true) => parts.push("starred"),
            Some(false) => parts.push("unstarred"),
            None => {}
        }
        format!("Marked {n} message(s) {}", parts.join(" and "))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let seen = req.params.get("seen").and_then(|v| v.as_bool());
        let flagged = req.params.get("flagged").and_then(|v| v.as_bool());
        if seen.is_none() && flagged.is_none() {
            return Err(AppError::BadRequest("mail_mark needs `seen` and/or `flagged`".into()));
        }
        let (a, folder, ids) = action_target(ctx, &req)?;
        if let Some(on) = seen {
            sync::set_flag(ctx.db(), req.user_id, &a, &folder, ids.clone(), "seen", on).await?;
        }
        if let Some(on) = flagged {
            sync::set_flag(ctx.db(), req.user_id, &a, &folder, ids.clone(), "flagged", on).await?;
        }
        Ok(ActionOutcome::ok("mail_mark", json!({ "count": ids.len(), "folder": folder, "seen": seen, "flagged": flagged })))
    }
}

#[async_trait]
impl Tool for MailMove {
    fn name(&self) -> &str { "mail_move" }
    fn step_label(&self) -> &str { "Moving messages…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_move` — Move messages to another folder of the same account. params: `{ account?: string, folder?: string, id?: string, ids?: string[], to: string }`. `to` must be an existing folder name (see `mail_status`/`mail_list` folders); use `mail_archive` to archive.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let to = data.get("to").and_then(|v| v.as_str()).unwrap_or("?");
        format!("Moved {} message(s) to {to}", count_of(data, "moved"))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let to = req.params.require_str("to")?;
        let (a, folder, ids) = action_target(ctx, &req)?;
        let r = sync::move_messages(ctx.db(), req.user_id, &a, &folder, ids, &to).await?;
        Ok(ActionOutcome::ok("mail_move", r))
    }
}

#[async_trait]
impl Tool for MailArchive {
    fn name(&self) -> &str { "mail_archive" }
    fn step_label(&self) -> &str { "Archiving messages…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_archive` — Archive messages: move them to the account's Archive folder (the server's special-use Archive, Gmail's All Mail, or a folder named Archive, created when missing). params: `{ account?: string, folder?: string, id?: string, ids?: string[] }`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Archived {} message(s)", count_of(data, "moved"))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let (a, folder, ids) = action_target(ctx, &req)?;
        let r = sync::archive(ctx.db(), req.user_id, &a, &folder, ids).await?;
        Ok(ActionOutcome::ok("mail_archive", r))
    }
}

#[async_trait]
impl Tool for MailDelete {
    fn name(&self) -> &str { "mail_delete" }
    fn step_label(&self) -> &str { "Deleting messages…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_delete` — Move messages to the account's Trash folder (recoverable). params: `{ account?: string, folder?: string, id?: string, ids?: string[] }`. Never deletes for good: mail already in Trash, or on an account without a Trash folder, is refused; the user empties Trash in the Mail window.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Moved {} message(s) to Trash", count_of(data, "moved"))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let (a, folder, ids) = action_target(ctx, &req)?;
        let trash = sync::role_folder(ctx.db(), req.user_id, &a, "\\Trash").await?;
        let Some(trash) = trash else {
            return Err(AppError::BadRequest("this account has no Trash folder; the assistant does not delete mail for good".into()));
        };
        if trash == folder {
            return Err(AppError::BadRequest("these messages are already in Trash; the assistant does not delete mail for good".into()));
        }
        let mut r = sync::move_messages(ctx.db(), req.user_id, &a, &folder, ids, &trash).await?;
        r["deleted"] = json!(true);
        r["trash"] = json!(trash);
        Ok(ActionOutcome::ok("mail_delete", r))
    }
}

/// The plain-text body of a reply: the model's text, the signature, then
/// the quoted original (or the forwarded message).
fn reply_body(text: &str, signature: &str, quote: &str) -> String {
    let mut out = text.trim_end().to_string();
    if !signature.trim().is_empty() {
        out.push_str("\n\n-- \n");
        out.push_str(signature.trim_end());
    }
    if !quote.trim().is_empty() {
        out.push_str("\n\n");
        out.push_str(quote);
    }
    out
}

#[async_trait]
impl Tool for MailReply {
    fn name(&self) -> &str { "mail_reply" }
    fn step_label(&self) -> &str { "Preparing reply…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_reply` — Prepare a reply, reply-all or forward of a cached message as a DRAFT (nothing is sent). params: `{ account?: string, folder?: string, id: string, mode?: \"reply\"|\"reply_all\"|\"forward\", body?: string, to?: string[] }`. Recipients (reply-all: everyone, deduplicated, minus the user's own addresses), the `Re:`/`Fwd:` subject, the threading headers, the signature and the quoted original are filled in; `body` is your text above the quote; `to` is required for a forward. Returns `draft_id`, recipients and subject. To send it, call `mail_send` with `draft_id` and the same `to`, `cc`, `subject` but no `body` (the user approves the send); the draft is deleted once sent.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let subject = data.get("subject").and_then(|v| v.as_str()).unwrap_or("");
        format!("Draft ready: {subject}")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let account = req.params.param_str("account");
        let a = mail::resolve_account(ctx.db(), req.user_id, account.as_deref())?;
        let id = req.params.require_str("id")?;
        let mut folder = folder_param(req.params);
        if folder == cache::STARRED {
            folder = find_folder(ctx, req.user_id, &a.id, &id)?;
        }
        let mode = compose::Mode::parse(req.params.param_str("mode").as_deref(), false);
        let prepared = compose::prepare(ctx.db(), req.user_id, &a, &folder, &id, mode).await?;
        let list = |v: &Value| -> Vec<String> {
            v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
        };
        let mut to = list(&prepared["to"]);
        let extra = str_array(req.params.get("to").unwrap_or(&Value::Null));
        if !extra.is_empty() {
            to = extra;
        }
        let cc = list(&prepared["cc"]);
        if to.is_empty() && mode == compose::Mode::Forward {
            return Err(AppError::BadRequest("a forward needs `to`".into()));
        }
        let (sig, _) = cache::signature(ctx.db(), req.user_id, &a.id)?;
        let text = req.params.param_str("body").unwrap_or_default();
        let body = reply_body(&text, &sig, prepared["quote"].as_str().unwrap_or(""));
        let subject = prepared["subject"].as_str().unwrap_or("").to_string();
        let input = drafts::DraftInput {
            id: None,
            account_id: Some(a.id.clone()),
            to: to.clone(),
            cc: cc.clone(),
            bcc: Vec::new(),
            subject: subject.clone(),
            body: body.clone(),
            html: None,
            in_reply_to: prepared["in_reply_to"].as_str().filter(|s| !s.is_empty()).map(String::from),
            references: list(&prepared["references"]),
            reply_folder: if mode == compose::Mode::Forward { None } else { Some(folder.clone()) },
            reply_uid: if mode == compose::Mode::Forward { None } else { Some(id.clone()) },
            flush: true,
        };
        let draft = drafts::save(ctx.db(), req.user_id, &a, input).await?;
        Ok(ActionOutcome::ok("mail_reply", json!({
            "draft_id": draft["id"],
            "mode": prepared["mode"],
            "to": to,
            "cc": cc,
            "subject": subject,
            "body": clip(&body, 4000),
            "reply_to": { "folder": folder, "id": id },
            "next": "Show the user the draft; once they agree call mail_send with draft_id plus the same to, cc and subject (no body).",
        })))
    }
}

#[async_trait]
impl Tool for MailDrafts {
    fn name(&self) -> &str { "mail_drafts" }
    fn step_label(&self) -> &str { "Working on drafts…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_drafts` — Manage unsent drafts (also mirrored to the account's Drafts folder). params: `{ action?: \"list\"|\"get\"|\"save\"|\"delete\" = \"list\", account?: string, id?: string, to?: string[], cc?: string[], bcc?: string[], subject?: string, body?: string }`. `save` without `id` creates a draft, with `id` replaces its fields. Send a draft with `mail_send { draft_id }`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        match data.get("action").and_then(|v| v.as_str()).unwrap_or("list") {
            "get" => "Opened draft".into(),
            "save" => "Saved draft".into(),
            "delete" => "Deleted draft".into(),
            _ => format!("{} draft(s)", data.get("drafts").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0)),
        }
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let action = req.params.param_str("action").unwrap_or_else(|| "list".into());
        let account = req.params.param_str("account");
        let id = req.params.param_str("id").filter(|s| !s.trim().is_empty());
        let need = |id: &Option<String>| id.clone().ok_or_else(|| AppError::BadRequest(format!("mail_drafts {action} needs `id`")));
        match action.as_str() {
            "list" => {
                let acct = match account.as_deref() {
                    Some(name) => Some(mail::resolve_account(ctx.db(), req.user_id, Some(name))?.id),
                    None => None,
                };
                let list: Vec<Value> = drafts::list(ctx.db(), req.user_id, acct.as_deref())?
                    .into_iter()
                    .map(|d| json!({ "id": d["id"], "to": d["to"], "subject": d["subject"], "updated_at": d["updated_at"], "snippet": clip(d["body"].as_str().unwrap_or(""), 160) }))
                    .collect();
                Ok(ActionOutcome::ok("mail_drafts", json!({ "action": "list", "drafts": list })))
            }
            "get" => {
                let id = need(&id)?;
                let mut d = drafts::get(ctx.db(), req.user_id, &id)?.ok_or_else(|| AppError::NotFound("draft not found".into()))?;
                d["body"] = json!(clip(d["body"].as_str().unwrap_or(""), 8000));
                if let Some(o) = d.as_object_mut() {
                    o.remove("html");
                }
                Ok(ActionOutcome::ok("mail_drafts", json!({ "action": "get", "draft": d })))
            }
            "save" => {
                let existing = match &id {
                    Some(i) => Some(drafts::get(ctx.db(), req.user_id, i)?.ok_or_else(|| AppError::NotFound("draft not found".into()))?),
                    None => None,
                };
                let account_id = existing.as_ref().and_then(|d| d["account_id"].as_str().map(String::from));
                let a = mail::resolve_account(ctx.db(), req.user_id, account_id.as_deref().or(account.as_deref()))?;
                let keep = |k: &str| -> Vec<String> {
                    match req.params.get(k) {
                        Some(v) => str_array(v),
                        None => existing.as_ref().and_then(|d| d[k].as_array()).map(|v| v.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default(),
                    }
                };
                let text = |k: &str| -> String {
                    req.params.param_str(k).or_else(|| existing.as_ref().and_then(|d| d[k].as_str().map(String::from))).unwrap_or_default()
                };
                let body_given = req.params.get("body").is_some();
                let opt = |k: &str| existing.as_ref().and_then(|d| d[k].as_str()).filter(|s| !s.is_empty()).map(String::from);
                let input = drafts::DraftInput {
                    id: id.clone(),
                    account_id: Some(a.id.clone()),
                    to: keep("to"),
                    cc: keep("cc"),
                    bcc: keep("bcc"),
                    subject: text("subject"),
                    body: text("body"),
                    // A body written by the assistant replaces the rich version.
                    html: if body_given { None } else { opt("html") },
                    in_reply_to: opt("in_reply_to"),
                    references: existing.as_ref().and_then(|d| d["references"].as_array()).map(|v| v.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default(),
                    reply_folder: opt("reply_folder"),
                    reply_uid: opt("reply_uid"),
                    flush: true,
                };
                let d = drafts::save(ctx.db(), req.user_id, &a, input).await?;
                Ok(ActionOutcome::ok("mail_drafts", json!({ "action": "save", "id": d["id"], "subject": d["subject"], "to": d["to"] })))
            }
            "delete" => {
                let id = need(&id)?;
                let d = drafts::get(ctx.db(), req.user_id, &id)?.ok_or_else(|| AppError::NotFound("draft not found".into()))?;
                let a = mail::resolve_account(ctx.db(), req.user_id, d["account_id"].as_str())?;
                let deleted = drafts::remove(ctx.db(), req.user_id, &a, &id).await?;
                Ok(ActionOutcome::ok("mail_drafts", json!({ "action": "delete", "id": id, "deleted": deleted })))
            }
            other => Err(AppError::BadRequest(format!("unknown action {other}; use list, get, save or delete"))),
        }
    }
}

#[async_trait]
impl Tool for MailThread {
    fn name(&self) -> &str { "mail_thread" }
    fn step_label(&self) -> &str { "Reading conversation…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `mail_thread` — Read a whole conversation (every cached message of its thread, in any folder, oldest first). params: `{ account?: string, folder?: string, id: string }` naming any message of the thread. Bodies are shortened.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("messages").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
        format!("Read a conversation of {n} message(s)")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let account = req.params.param_str("account");
        let a = mail::resolve_account(ctx.db(), req.user_id, account.as_deref())?;
        let id = req.params.require_str("id")?;
        let mut folder = folder_param(req.params);
        if folder == cache::STARRED {
            folder = find_folder(ctx, req.user_id, &a.id, &id)?;
        }
        let msg = compose::load_message(ctx.db(), req.user_id, &a, &folder, &id).await?;
        let thread_id = msg["thread_id"].as_str().unwrap_or("").to_string();
        let mut messages = if thread_id.is_empty() { Vec::new() } else { cache::thread_messages(ctx.db(), req.user_id, &a.id, &thread_id)? };
        if messages.is_empty() {
            messages.push(msg);
        }
        let per = (24_000 / messages.len().max(1)).clamp(600, 6000);
        let out: Vec<Value> = messages
            .iter()
            .map(|m| json!({
                "id": m["uid"].as_str().or(m["id"].as_str()).unwrap_or(""),
                "folder": m["folder"],
                "from": m["from"],
                "to": m["to"],
                "cc": m["cc"],
                "date": m["date"],
                "subject": m["subject"],
                "seen": m["seen"],
                "flagged": m["flagged"],
                "body": clip(m["text"].as_str().unwrap_or(""), per),
            }))
            .collect();
        Ok(ActionOutcome::ok("mail_thread", json!({ "thread_id": thread_id, "folder": shown_folder(&folder), "messages": out })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_email_is_refused() {
        assert!(check_has_content("", "").is_err());
        assert!(check_has_content("  ", "\n").is_err());
        assert!(check_has_content("Report", "").is_ok());
        assert!(check_has_content("", "hello").is_ok());
    }

    #[test]
    fn reply_body_puts_text_signature_then_quote() {
        let b = reply_body("Thanks!\n", "Ann", "On Mon, Bob wrote:\n> hi");
        assert_eq!(b, "Thanks!\n\n-- \nAnn\n\nOn Mon, Bob wrote:\n> hi");
        assert_eq!(reply_body("Ok", "", ""), "Ok");
    }

    #[test]
    fn ids_accept_list_string_and_single_id() {
        assert_eq!(ids_param(&json!({ "ids": "1, 2" })), vec!["1", "2"]);
        assert_eq!(ids_param(&json!({ "ids": ["3"], "id": 4 })), vec!["3", "4"]);
        assert_eq!(folder_param(&json!({ "folder": "starred" })), cache::STARRED);
        assert_eq!(folder_param(&json!({})), "INBOX");
    }

    #[test]
    fn message_refs_take_objects_and_bare_ids() {
        assert_eq!(message_ref(Some(&json!({ "folder": "Archive", "id": "7" })), "INBOX"), Some(("Archive".into(), "7".into())));
        assert_eq!(message_ref(Some(&json!(9)), "INBOX"), Some(("INBOX".into(), "9".into())));
        assert_eq!(message_ref(Some(&json!("")), "INBOX"), None);
    }
}
