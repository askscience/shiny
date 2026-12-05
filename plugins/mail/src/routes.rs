//! Mail plugin REST routes — served through the plugin's `RouteSpec`s.
//!
//! Account rows live in the plugin-owned `mail_accounts` table (per user);
//! mail I/O goes through `io-email` on a blocking thread (see `mail.rs`).

use std::sync::Arc;

use axum::extract::FromRequest;
use serde::Deserialize;
use serde_json::json;

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, os_home_from_request, RouteHandler, ok, user_id, take_query, take_path};
use shiny_plugin_sdk::services::PluginCtx;

use crate::attach;
use crate::cache;
use crate::compose;
use crate::drafts;
use crate::mail::{self, Account};
use crate::session;
use crate::sync;

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "mail_status" => mail_status(ctx),
        "mail_accounts_list" => accounts_list(ctx),
        "mail_accounts_create" => accounts_create(ctx),
        "mail_accounts_test" => accounts_test(ctx),
        "mail_accounts_update" => accounts_update(ctx),
        "mail_accounts_delete" => accounts_delete(ctx),
        "mail_folders" => folders(ctx),
        "mail_list" => mail_list(ctx),
        "mail_search" => mail_search(ctx),
        "mail_sync" => mail_sync(ctx),
        "mail_message" => mail_message(ctx),
        "mail_send" => mail_send(ctx),
        "mail_attachment" => mail_attachment(ctx),
        "mail_attachment_save" => mail_attachment_save(ctx),
        "mail_flag" => mail_flag(ctx),
        "mail_delete" => mail_delete(ctx),
        "mail_move" => mail_move(ctx),
        "mail_archive" => mail_archive(ctx),
        "mail_thread" => mail_thread(ctx),
        "mail_changes" => mail_changes(ctx),
        "mail_reply" => mail_reply(ctx),
        "mail_drafts_list" => drafts_list(ctx),
        "mail_drafts_save" => drafts_save(ctx),
        "mail_drafts_open" => drafts_open(ctx),
        "mail_drafts_get" => drafts_get(ctx),
        "mail_drafts_delete" => drafts_delete(ctx),
        _ => return None,
    })
}

/* ── helpers ────────────────────────────────────────────────── */
fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339()
}

/// Account JSON for the window, with its signature.
fn account_json(db: &shiny_plugin_sdk::db::Db, uid: &str, a: &Account) -> serde_json::Value {
    let mut j = a.to_json(false);
    let (text, html) = cache::signature(db, uid, &a.id).unwrap_or_default();
    j["signature_text"] = json!(text);
    j["signature_html"] = json!(html);
    j
}

/// Start or stop the account's session after a verification result.
fn follow_verification(uid: &str, a: &Account) {
    if a.verified {
        session::ensure(uid, a);
    } else {
        session::stop(&a.id);
    }
}

async fn json_body<T: serde::de::DeserializeOwned>(req: axum::extract::Request) -> Result<T, AppError> {
    let axum::Json(body) = axum::Json::<T>::from_request(req, &())
        .await
        .map_err(|e| AppError::BadRequest(format!("invalid body: {e}")))?;
    Ok(body)
}

/* ── status ─────────────────────────────────────────────────── */

fn mail_status(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let accounts = mail::list_accounts(ctx.db(), &uid)?;
            Ok(ok(json!({
                "configured": accounts.iter().any(|a| a.verified),
                "accounts": accounts.iter().map(|a| account_json(ctx.db(), &uid, a)).collect::<Vec<_>>(),
                "presets": mail::presets_json(),
            })))
        }
    })
}

/* ── accounts ───────────────────────────────────────────────── */

fn accounts_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let accounts = mail::list_accounts(ctx.db(), &uid)?;
            Ok(ok(json!(accounts.iter().map(|a| account_json(ctx.db(), &uid, a)).collect::<Vec<_>>())))
        }
    })
}

#[derive(Deserialize)]
struct CreateAccount {
    label: Option<String>,
    email: String,
    provider: Option<String>,
    imap_host: Option<String>,
    imap_port: Option<u16>,
    imap_security: Option<String>,
    smtp_host: Option<String>,
    smtp_port: Option<u16>,
    smtp_security: Option<String>,
    username: Option<String>,
    password: String,
    test: Option<bool>,
}

fn accounts_create(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let axum::Json(body) = axum::Json::<CreateAccount>::from_request(req, &())
                .await
                .map_err(|e| AppError::BadRequest(format!("invalid body: {e}")))?;

            let mut a = Account {
                id: uuid::Uuid::new_v4().to_string(),
                label: body.label.clone().unwrap_or_else(|| body.email.clone()),
                email: body.email.clone(),
                provider: body.provider.clone().unwrap_or_else(|| "custom".into()),
                imap_host: body.imap_host.clone().unwrap_or_default(),
                imap_port: body.imap_port.unwrap_or(993),
                imap_security: body.imap_security.clone().unwrap_or_else(|| "ssl".into()),
                smtp_host: body.smtp_host.clone().unwrap_or_default(),
                smtp_port: body.smtp_port.unwrap_or(465),
                smtp_security: body.smtp_security.clone().unwrap_or_else(|| "ssl".into()),
                username: body.username.clone().unwrap_or_else(|| body.email.clone()),
                password: body.password.clone(),
                verified: false,
                verified_at: None,
                last_error: None,
            };
            mail::apply_preset(&mut a);

            if body.test.unwrap_or(false) {
                match mail::test_connection(a.clone()).await {
                    Ok(()) => {
                        a.verified = true;
                        a.verified_at = Some(now_iso());
                        a.last_error = None;
                    }
                    Err(e) => {
                        a.verified = false;
                        a.last_error = Some(e.to_string());
                    }
                }
            }

            mail::save_account(ctx.db(), &uid, &a)?;
            follow_verification(&uid, &a);
            Ok(ok(account_json(ctx.db(), &uid, &a)))
        }
    })
}

#[derive(Deserialize)]
struct TestAccount {
    id: Option<String>,
    email: Option<String>,
    provider: Option<String>,
    imap_host: Option<String>,
    imap_port: Option<u16>,
    imap_security: Option<String>,
    smtp_host: Option<String>,
    smtp_port: Option<u16>,
    smtp_security: Option<String>,
    username: Option<String>,
    password: Option<String>,
}

fn accounts_test(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let axum::Json(body) = axum::Json::<TestAccount>::from_request(req, &())
                .await
                .map_err(|e| AppError::BadRequest(format!("invalid body: {e}")))?;

            let mut a = if let Some(id) = &body.id {
                mail::load_account(ctx.db(), &uid, id)?
            } else {
                Account {
                    id: uuid::Uuid::new_v4().to_string(),
                    label: body.email.clone().unwrap_or_default(),
                    email: body.email.clone().unwrap_or_default(),
                    provider: body.provider.clone().unwrap_or_else(|| "custom".into()),
                    imap_host: body.imap_host.clone().unwrap_or_default(),
                    imap_port: body.imap_port.unwrap_or(993),
                    imap_security: body.imap_security.clone().unwrap_or_else(|| "ssl".into()),
                    smtp_host: body.smtp_host.clone().unwrap_or_default(),
                    smtp_port: body.smtp_port.unwrap_or(465),
                    smtp_security: body.smtp_security.clone().unwrap_or_else(|| "ssl".into()),
                    username: body.username.clone().unwrap_or_default(),
                    password: body.password.clone().unwrap_or_default(),
                    verified: false,
                    verified_at: None,
                    last_error: None,
                }
            };
            if let Some(pw) = &body.password {
                a.password = pw.clone();
            }
            mail::apply_preset(&mut a);

            match mail::test_connection(a.clone()).await {
                Ok(()) => {
                    a.verified = true;
                    a.verified_at = Some(now_iso());
                    a.last_error = None;
                }
                Err(e) => {
                    a.verified = false;
                    a.last_error = Some(e.to_string());
                }
            }

            if body.id.is_some() {
                mail::save_account(ctx.db(), &uid, &a)?;
                follow_verification(&uid, &a);
            }

            Ok(ok(json!({ "ok": a.verified, "error": a.last_error, "account": a.to_json(false) })))
        }
    })
}

#[derive(Deserialize)]
struct UpdateAccount {
    label: Option<String>,
    password: Option<String>,
    username: Option<String>,
    email: Option<String>,
    imap_host: Option<String>,
    imap_port: Option<u16>,
    imap_security: Option<String>,
    smtp_host: Option<String>,
    smtp_port: Option<u16>,
    smtp_security: Option<String>,
    /// Plain-text signature inserted on compose.
    signature_text: Option<String>,
    /// Rich (HTML) signature inserted on compose.
    signature_html: Option<String>,
}

fn accounts_update(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let axum::Json(body) = axum::Json::<UpdateAccount>::from_request(req, &())
                .await
                .map_err(|e| AppError::BadRequest(format!("invalid body: {e}")))?;

            let mut a = mail::load_account(ctx.db(), &uid, &id)?;
            let mut changed_creds = false;
            if let Some(v) = body.label {
                a.label = v;
            }
            if let Some(v) = body.email {
                a.email = v;
                changed_creds = true;
            }
            if let Some(v) = body.username {
                a.username = v;
                changed_creds = true;
            }
            if let Some(v) = body.password {
                a.password = v;
                changed_creds = true;
            }
            if let Some(v) = body.imap_host {
                a.imap_host = v;
                changed_creds = true;
            }
            if let Some(v) = body.imap_port {
                a.imap_port = v;
                changed_creds = true;
            }
            if let Some(v) = body.imap_security {
                a.imap_security = v;
                changed_creds = true;
            }
            if let Some(v) = body.smtp_host {
                a.smtp_host = v;
                changed_creds = true;
            }
            if let Some(v) = body.smtp_port {
                a.smtp_port = v;
                changed_creds = true;
            }
            if let Some(v) = body.smtp_security {
                a.smtp_security = v;
                changed_creds = true;
            }
            if changed_creds {
                a.verified = false;
                a.last_error = None;
            }
            mail::save_account(ctx.db(), &uid, &a)?;
            if body.signature_text.is_some() || body.signature_html.is_some() {
                let (old_text, old_html) = cache::signature(ctx.db(), &uid, &a.id)?;
                cache::set_signature(
                    ctx.db(),
                    &uid,
                    &a.id,
                    body.signature_text.as_deref().unwrap_or(&old_text),
                    body.signature_html.as_deref().unwrap_or(&old_html),
                )?;
            }
            if changed_creds {
                session::stop(&a.id);
            }
            Ok(ok(account_json(ctx.db(), &uid, &a)))
        }
    })
}

fn accounts_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            mail::delete_account(ctx.db(), &uid, &id)?;
            Ok(ok(json!({ "deleted": true })))
        }
    })
}

/* ── folders / list / message / send / flag ─────────────────── */

#[derive(Deserialize)]
struct FoldersQuery {
    account: Option<String>,
    /// `1` = list the folders on the server now (otherwise the stored list).
    refresh: Option<String>,
}

#[derive(Deserialize)]
struct ListQuery {
    account: Option<String>,
    folder: Option<String>,
    page: Option<u32>,
    /// `unread` or `flagged` (alias `starred`).
    filter: Option<String>,
    /// `1` = conversation view (one row per thread).
    threads: Option<String>,
}

#[derive(Deserialize)]
struct MessageQuery {
    account: Option<String>,
    folder: Option<String>,
    id: Option<String>,
}

fn is_on(v: &Option<String>) -> bool {
    matches!(v.as_deref(), Some("1") | Some("true") | Some("yes"))
}

/// The folder a request names: the starred pseudo-folder is spelled
/// `starred` on the wire.
fn wire_folder(folder: Option<String>) -> String {
    match folder.as_deref() {
        Some("starred") | Some("flagged") => cache::STARRED.to_string(),
        Some(f) if !f.trim().is_empty() => cache::canon_folder(f),
        _ => "INBOX".into(),
    }
}

fn folders(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<FoldersQuery>(req).await?;
            let a = mail::resolve_account(ctx.db(), &uid, q.account.as_deref())?;
            let list = sync::folders(ctx.db(), &uid, &a, is_on(&q.refresh)).await?;
            let starred = cache::count_filtered(ctx.db(), &uid, &a.id, cache::STARRED, cache::Filter::All)?;
            Ok(ok(json!({
                "folders": list.iter().map(|f| f.to_json()).collect::<Vec<_>>(),
                "starred": starred,
                "roles": {
                    "archive": cache::folder_for_role(&list, "\\Archive"),
                    "trash": cache::folder_for_role(&list, "\\Trash"),
                    "drafts": cache::folder_for_role(&list, "\\Drafts"),
                    "sent": cache::folder_for_role(&list, "\\Sent"),
                    "junk": cache::folder_for_role(&list, "\\Junk"),
                },
            })))
        }
    })
}

fn mail_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<ListQuery>(req).await?;
            let a = mail::resolve_account(ctx.db(), &uid, q.account.as_deref())?;
            let folder = wire_folder(q.folder);
            let page = q.page.unwrap_or(0);
            let filter = cache::Filter::parse(q.filter.as_deref());
            let threads = is_on(&q.threads);

            // First use backfills the cache; later calls answer from it and
            // refresh a stale folder in the background.
            sync::ensure_fresh(ctx.db(), &uid, &a, &folder, false).await?;
            let offset = (page as usize) * cache::PAGE_SIZE;
            let (messages, total) = if threads {
                (
                    cache::list_threads(ctx.db(), &uid, &a.id, &folder, filter, cache::PAGE_SIZE, offset)?,
                    cache::count_threads(ctx.db(), &uid, &a.id, &folder, filter)?,
                )
            } else {
                (
                    cache::list_filtered(ctx.db(), &uid, &a.id, &folder, filter, cache::PAGE_SIZE, offset)?,
                    cache::count_filtered(ctx.db(), &uid, &a.id, &folder, filter)?,
                )
            };
            Ok(ok(json!({ "messages": messages, "total": total, "page": page, "threads": threads })))
        }
    })
}

#[derive(Deserialize)]
struct SearchQuery {
    account: Option<String>,
    folder: Option<String>,
    query: Option<String>,
}

fn mail_search(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<SearchQuery>(req).await?;
            let query = q
                .query
                .ok_or_else(|| AppError::BadRequest("search query required".into()))?;
            let a = mail::resolve_account(ctx.db(), &uid, q.account.as_deref())?;
            let folder = q.folder.filter(|f| !f.trim().is_empty() && f != "starred");
            sync::backfill_for_search(ctx.db(), &uid, &a, folder.as_deref()).await?;
            let messages = cache::search(ctx.db(), &uid, Some(&a.id), folder.as_deref(), &query, cache::PAGE_SIZE)?;
            Ok(ok(json!({ "messages": messages, "query": query })))
        }
    })
}

#[derive(Deserialize)]
struct SyncBody {
    account: Option<String>,
    folder: Option<String>,
}

fn mail_sync(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: SyncBody = json_body(req).await?;
            let a = mail::resolve_account(ctx.db(), &uid, body.account.as_deref())?;
            let folder = wire_folder(body.folder);
            if folder == cache::STARRED {
                // The starred view spans folders: refresh the list and INBOX.
                sync::refresh_folders(ctx.db(), &uid, &a).await?;
                let summary = sync::sync_folder(ctx.db(), &uid, a, "INBOX".into()).await?;
                return Ok(ok(summary));
            }
            let summary = sync::sync_folder(ctx.db(), &uid, a.clone(), folder).await?;
            // A manual sync also refreshes the folder list (new folders,
            // counts) without making the user wait for it.
            let (user, acct) = (uid.clone(), a);
            sync::spawn(async move {
                if let Some(ctx) = sync::ctx() {
                    let _ = sync::refresh_folders(ctx.db(), &user, &acct).await;
                }
            });
            Ok(ok(summary))
        }
    })
}

fn mail_message(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<MessageQuery>(req).await?;
            let id = q
                .id
                .ok_or_else(|| AppError::BadRequest("message id required".into()))?;
            let a = mail::resolve_account(ctx.db(), &uid, q.account.as_deref())?;
            let folder = wire_folder(q.folder);
            // A cache hit is only usable when it carries a body: rows cached
            // before bodies were downloaded (or whose body fetch failed) are
            // envelope-only and used to render as "(empty message)". Refetch
            // those once, then serve the cached headers if the provider is down.
            let message = compose::load_message(ctx.db(), &uid, &a, &folder, &id).await?;
            Ok(ok(message))
        }
    })
}

#[derive(Deserialize)]
struct ThreadQuery {
    account: Option<String>,
    /// A thread id, or a message (`folder` + `id`) whose thread to show.
    thread: Option<String>,
    folder: Option<String>,
    id: Option<String>,
}

fn mail_thread(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<ThreadQuery>(req).await?;
            let a = mail::resolve_account(ctx.db(), &uid, q.account.as_deref())?;
            let thread = match (q.thread.filter(|t| !t.is_empty()), q.id) {
                (Some(t), _) => t,
                (None, Some(id)) => {
                    let msg = compose::load_message(ctx.db(), &uid, &a, &wire_folder(q.folder), &id).await?;
                    msg["thread_id"].as_str().unwrap_or("").to_string()
                }
                _ => return Err(AppError::BadRequest("thread or message id required".into())),
            };
            let messages = cache::thread_messages(ctx.db(), &uid, &a.id, &thread)?;
            Ok(ok(json!({ "thread_id": thread, "messages": messages })))
        }
    })
}

#[derive(Deserialize)]
struct ChangesQuery {
    since: Option<u64>,
}

/// The window's cheap poll: memory + local DB only, never IMAP.
fn mail_changes(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<ChangesQuery>(req).await?;
            Ok(ok(sync::changes(ctx.db(), &uid, q.since)?))
        }
    })
}

#[derive(Deserialize)]
struct ReplyQuery {
    account: Option<String>,
    folder: Option<String>,
    id: Option<String>,
    /// `reply` (default), `reply_all` or `forward`.
    mode: Option<String>,
    all: Option<String>,
}

fn mail_reply(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<ReplyQuery>(req).await?;
            let id = q.id.ok_or_else(|| AppError::BadRequest("message id required".into()))?;
            let a = mail::resolve_account(ctx.db(), &uid, q.account.as_deref())?;
            let mode = compose::Mode::parse(q.mode.as_deref(), is_on(&q.all));
            let mut prepared = compose::prepare(ctx.db(), &uid, &a, &wire_folder(q.folder), &id, mode).await?;
            let (text, html) = cache::signature(ctx.db(), &uid, &a.id)?;
            prepared["signature_text"] = json!(text);
            prepared["signature_html"] = json!(html);
            Ok(ok(prepared))
        }
    })
}

/// The message a send answers or forwards.
#[derive(Deserialize, Clone)]
struct MessageRef {
    folder: Option<String>,
    id: String,
}

#[derive(Deserialize)]
struct SendBody {
    account_id: Option<String>,
    to: Vec<String>,
    cc: Option<Vec<String>>,
    bcc: Option<Vec<String>>,
    subject: String,
    body: String,
    html: Option<String>,
    /// Files in the user's home to attach (home-relative paths).
    #[serde(default)]
    attachments: Vec<attach::AttachmentRef>,
    /// A reply: threading headers come from this cached message, which is
    /// marked answered once sent.
    #[serde(default)]
    reply_to: Option<MessageRef>,
    /// A forward: `References` come from this cached message.
    #[serde(default)]
    forward_of: Option<MessageRef>,
    /// Explicit threading headers (used when no message is referenced, e.g.
    /// a draft made elsewhere).
    #[serde(default)]
    in_reply_to: Option<String>,
    #[serde(default)]
    references: Vec<String>,
    /// The draft this compose was saved as: deleted (here and on the
    /// server) once the message is sent.
    #[serde(default)]
    draft_id: Option<String>,
}

/// Send a message. Two body shapes:
///
/// - `application/json` — `SendBody`; attachments as home paths.
/// - `multipart/form-data` — a `message` field holding the same JSON, plus one
///   `file` field per uploaded attachment (the window's compose).
fn mail_send(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let os_home = os_home_from_request(&req);
            let multipart_boundary = req
                .headers()
                .get(axum::http::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .filter(|ct| ct.starts_with("multipart/"))
                .and_then(|ct| multer::parse_boundary(ct).ok());
            let (body, mut uploaded) = match multipart_boundary {
                Some(boundary) => read_multipart_send(req, boundary).await?,
                None => (json_body::<SendBody>(req).await?, Vec::new()),
            };
            if body.to.is_empty() {
                return Err(AppError::BadRequest("at least one recipient required".into()));
            }
            let already: usize = uploaded.iter().map(|a| a.bytes.len()).sum();
            let mut attachments =
                attach::load_refs(&uid, os_home.as_deref(), &body.attachments, already)?;
            attachments.append(&mut uploaded);
            let count = attachments.len();
            let a = mail::resolve_account(ctx.db(), &uid, body.account_id.as_deref())?;
            let r = send_message(ctx.db(), &uid, &a, body, attachments).await?;
            Ok(ok(json!({ "sent": r.sent, "attachments": count, "message_id": r.message_id })))
        }
    })
}

/// Shared by the route and the tools: threading headers from the answered
/// message, send, mark the original answered, drop the draft.
async fn send_message(
    db: &shiny_plugin_sdk::db::Db,
    uid: &str,
    a: &Account,
    body: SendBody,
    attachments: Vec<attach::OutAttachment>,
) -> Result<mail::Sent, AppError> {
    let mut in_reply_to = body.in_reply_to.clone().filter(|s| !s.trim().is_empty());
    let mut references = body.references.clone();
    let answered = body.reply_to.clone();
    if let Some(r) = &body.reply_to {
        let (irt, refs) = compose::threading_for(db, uid, a, &wire_folder(r.folder.clone()), &r.id, false).await?;
        in_reply_to = irt.or(in_reply_to);
        references = refs;
    } else if let Some(f) = &body.forward_of {
        let (_, refs) = compose::threading_for(db, uid, a, &wire_folder(f.folder.clone()), &f.id, true).await?;
        references = refs;
    }
    let out = mail::Outgoing {
        to: body.to,
        cc: body.cc.unwrap_or_default(),
        bcc: body.bcc.unwrap_or_default(),
        subject: body.subject,
        text: body.body,
        html: body.html,
        attachments,
        in_reply_to,
        references,
    };
    let sent = mail::send(a.clone(), uid, out).await?;
    if sent.sent {
        if let Some(r) = answered {
            let folder = wire_folder(r.folder);
            if let Err(e) = sync::set_flag(db, uid, a, &folder, vec![r.id], "answered", true).await {
                tracing::warn!("mail: could not mark the original answered: {e}");
            }
        }
        if let Some(d) = body.draft_id.filter(|d| !d.is_empty()) {
            if let Err(e) = drafts::remove(db, uid, a, &d).await {
                tracing::warn!("mail: could not delete the sent draft: {e}");
            }
        }
    }
    Ok(sent)
}

/// Parse the compose's multipart body: the `message` JSON and every `file`.
/// The size ceiling is enforced on the streamed chunks (see the SDK's
/// `upload` module for why axum's own extractor is not used).
async fn read_multipart_send(
    req: axum::extract::Request,
    boundary: String,
) -> Result<(SendBody, Vec<attach::OutAttachment>), AppError> {
    let mut multipart = multer::Multipart::new(req.into_body().into_data_stream(), boundary);
    let mut body: Option<SendBody> = None;
    let mut files = Vec::new();
    let mut total = 0usize;
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(format!("upload error: {e}")))?
    {
        match field.name() {
            Some("message") => {
                let text = field
                    .text()
                    .await
                    .map_err(|e| AppError::BadRequest(format!("upload error: {e}")))?;
                body = Some(
                    serde_json::from_str(&text)
                        .map_err(|e| AppError::BadRequest(format!("invalid message: {e}")))?,
                );
            }
            Some("file") => {
                let filename = attach::safe_filename(field.file_name().unwrap_or("attachment"));
                let content_type = field
                    .content_type()
                    .map(|m| m.essence_str().to_string())
                    .filter(|m| m != "application/octet-stream")
                    .unwrap_or_else(|| attach::guess_content_type(&filename).to_string());
                let mut bytes = Vec::new();
                while let Some(chunk) = field
                    .chunk()
                    .await
                    .map_err(|e| AppError::BadRequest(format!("upload error: {e}")))?
                {
                    total += chunk.len();
                    if total > attach::MAX_ATTACHMENTS_BYTES {
                        return Err(attach::too_large());
                    }
                    bytes.extend_from_slice(&chunk);
                }
                files.push(attach::OutAttachment { filename, content_type, bytes });
            }
            _ => {}
        }
    }
    let body = body.ok_or_else(|| AppError::BadRequest("missing 'message' field".into()))?;
    Ok((body, files))
}

#[derive(Deserialize)]
struct AttachmentQuery {
    account: Option<String>,
    folder: Option<String>,
    id: Option<String>,
    index: Option<usize>,
    /// `1` = `Content-Disposition: attachment` (download) instead of inline.
    download: Option<String>,
}

/// The bytes of one attachment of a received message.
fn mail_attachment(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<AttachmentQuery>(req).await?;
            let id = q.id.ok_or_else(|| AppError::BadRequest("message id required".into()))?;
            let index = q.index.unwrap_or(0);
            let a = mail::resolve_account(ctx.db(), &uid, q.account.as_deref())?;
            let folder = wire_folder(q.folder);
            let att = attach::fetch_attachment(&uid, a, folder, id, index).await?;
            let disposition = if q.download.as_deref() == Some("1") { "attachment" } else { "inline" };
            // RFC 6266: an ASCII fallback plus the UTF-8 name.
            let ascii: String = att
                .filename
                .chars()
                .map(|c| if c.is_ascii_graphic() && c != '"' && c != '\\' || c == ' ' { c } else { '_' })
                .collect();
            let encoded = url::form_urlencoded::byte_serialize(att.filename.as_bytes())
                .collect::<String>()
                .replace('+', "%20");
            let response = axum::http::Response::builder()
                .header(axum::http::header::CONTENT_TYPE, att.content_type)
                .header(
                    axum::http::header::CONTENT_DISPOSITION,
                    format!("{disposition}; filename=\"{ascii}\"; filename*=UTF-8''{encoded}"),
                )
                .header("X-Content-Type-Options", "nosniff")
                // Mail content is untrusted: never let an HTML attachment run
                // with the app's origin.
                .header("Content-Security-Policy", "sandbox")
                .header(axum::http::header::CACHE_CONTROL, "no-store")
                .body(axum::body::Body::from(att.bytes))
                .map_err(|e| AppError::Internal(format!("response error: {e}")))?;
            Ok(response)
        }
    })
}

#[derive(Deserialize)]
struct SaveAttachmentBody {
    account_id: Option<String>,
    folder: Option<String>,
    id: String,
    index: Option<usize>,
    /// Home-relative folder; default `Downloads`.
    dir: Option<String>,
}

/// Save one attachment of a received message into the user's home.
fn mail_attachment_save(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let os_home = os_home_from_request(&req);
            let body: SaveAttachmentBody = json_body(req).await?;
            let a = mail::resolve_account(ctx.db(), &uid, body.account_id.as_deref())?;
            let folder = wire_folder(body.folder);
            let att = attach::fetch_attachment(&uid, a, folder, body.id, body.index.unwrap_or(0)).await?;
            let dir = body.dir.unwrap_or_else(|| "Downloads".into());
            let path = attach::save_into_home(&uid, os_home.as_deref(), &dir, &att.filename, &att.bytes)?;
            Ok(ok(json!({ "path": path, "name": att.filename, "dir": dir, "size": att.bytes.len() })))
        }
    })
}

/// Messages to act on: `ids` or one `id`, in `folder`.
#[derive(Deserialize)]
struct ActionBody {
    account_id: Option<String>,
    folder: Option<String>,
    #[serde(default)]
    ids: Vec<String>,
    id: Option<String>,
    /// `/flag`: read state.
    seen: Option<bool>,
    /// `/flag`: star.
    flagged: Option<bool>,
    /// `/move`: destination folder.
    to: Option<String>,
}

impl ActionBody {
    fn targets(&self) -> Result<Vec<String>, AppError> {
        let mut ids = self.ids.clone();
        if let Some(id) = &self.id {
            if !ids.contains(id) {
                ids.push(id.clone());
            }
        }
        if ids.is_empty() {
            return Err(AppError::BadRequest("message id required".into()));
        }
        Ok(ids)
    }
}

fn mail_flag(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: ActionBody = json_body(req).await?;
            let ids = body.targets()?;
            let a = mail::resolve_account(ctx.db(), &uid, body.account_id.as_deref())?;
            let folder = wire_folder(body.folder.clone());
            if body.seen.is_none() && body.flagged.is_none() {
                return Err(AppError::BadRequest("seen or flagged required".into()));
            }
            if let Some(seen) = body.seen {
                sync::set_flag(ctx.db(), &uid, &a, &folder, ids.clone(), "seen", seen).await?;
            }
            if let Some(flagged) = body.flagged {
                sync::set_flag(ctx.db(), &uid, &a, &folder, ids.clone(), "flagged", flagged).await?;
            }
            Ok(ok(json!({ "flagged": true, "count": ids.len() })))
        }
    })
}

fn mail_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: ActionBody = json_body(req).await?;
            let ids = body.targets()?;
            let a = mail::resolve_account(ctx.db(), &uid, body.account_id.as_deref())?;
            let r = sync::delete(ctx.db(), &uid, &a, &wire_folder(body.folder), ids).await?;
            Ok(ok(r))
        }
    })
}

fn mail_move(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: ActionBody = json_body(req).await?;
            let ids = body.targets()?;
            let to = body.to.clone().filter(|t| !t.trim().is_empty()).ok_or_else(|| AppError::BadRequest("destination folder required".into()))?;
            let a = mail::resolve_account(ctx.db(), &uid, body.account_id.as_deref())?;
            let r = sync::move_messages(ctx.db(), &uid, &a, &wire_folder(body.folder), ids, &to).await?;
            Ok(ok(r))
        }
    })
}

fn mail_archive(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: ActionBody = json_body(req).await?;
            let ids = body.targets()?;
            let a = mail::resolve_account(ctx.db(), &uid, body.account_id.as_deref())?;
            let r = sync::archive(ctx.db(), &uid, &a, &wire_folder(body.folder), ids).await?;
            Ok(ok(r))
        }
    })
}

/* ── drafts ─────────────────────────────────────────────────── */

fn drafts_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<FoldersQuery>(req).await?;
            let account = match q.account.as_deref() {
                Some(a) => Some(mail::resolve_account(ctx.db(), &uid, Some(a))?.id),
                None => None,
            };
            Ok(ok(json!({ "drafts": drafts::list(ctx.db(), &uid, account.as_deref())? })))
        }
    })
}

fn drafts_save(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: drafts::DraftInput = json_body(req).await?;
            let a = mail::resolve_account(ctx.db(), &uid, body.account_id.as_deref())?;
            Ok(ok(drafts::save(ctx.db(), &uid, &a, body).await?))
        }
    })
}

fn drafts_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let d = drafts::get(ctx.db(), &uid, &id)?.ok_or_else(|| AppError::NotFound("draft not found".into()))?;
            Ok(ok(d))
        }
    })
}

fn drafts_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let d = drafts::get(ctx.db(), &uid, &id)?.ok_or_else(|| AppError::NotFound("draft not found".into()))?;
            let a = mail::resolve_account(ctx.db(), &uid, d["account_id"].as_str())?;
            Ok(ok(json!({ "deleted": drafts::remove(ctx.db(), &uid, &a, &id).await? })))
        }
    })
}

/// Reopen a message from the Drafts folder in the compose.
fn drafts_open(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: ActionBody = json_body(req).await?;
            let ids = body.targets()?;
            let a = mail::resolve_account(ctx.db(), &uid, body.account_id.as_deref())?;
            let d = drafts::open_message(ctx.db(), &uid, &a, &wire_folder(body.folder), &ids[0]).await?;
            Ok(ok(d))
        }
    })
}

/* ── shared with the tools ──────────────────────────────────── */

/// Send from a tool: same path as the window's compose.
#[allow(clippy::too_many_arguments)]
pub async fn send_from_tool(
    db: &shiny_plugin_sdk::db::Db,
    uid: &str,
    a: &Account,
    to: Vec<String>,
    cc: Vec<String>,
    bcc: Vec<String>,
    subject: String,
    text: String,
    html: Option<String>,
    attachments: Vec<attach::OutAttachment>,
    reply_to: Option<(String, String)>,
    forward_of: Option<(String, String)>,
    draft_id: Option<String>,
) -> Result<mail::Sent, AppError> {
    let body = SendBody {
        account_id: Some(a.id.clone()),
        to,
        cc: Some(cc),
        bcc: Some(bcc),
        subject,
        body: text,
        html,
        attachments: Vec::new(),
        reply_to: reply_to.map(|(folder, id)| MessageRef { folder: Some(folder), id }),
        forward_of: forward_of.map(|(folder, id)| MessageRef { folder: Some(folder), id }),
        in_reply_to: None,
        references: Vec::new(),
        draft_id,
    };
    send_message(db, uid, a, body, attachments).await
}
