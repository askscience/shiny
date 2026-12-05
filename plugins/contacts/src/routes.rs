//! Contacts REST routes (`/api/contacts/*`), served through the plugin's
//! `RouteSpec`s. See docs/routes.md for the full list.

use std::sync::Arc;

use axum::response::Response;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_path, take_query, user_id, RouteHandler, RouteSpec};
use shiny_plugin_sdk::services::PluginCtx;

use crate::{birthdays, carddav, dupes, ops, photo, store, vcard};

pub fn specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/contacts", "list"),
        RouteSpec::post("/api/contacts", "create"),
        RouteSpec::get("/api/contacts/search", "search"),
        RouteSpec::get("/api/contacts/groups", "groups"),
        RouteSpec::post("/api/contacts/groups/rename", "group_rename"),
        RouteSpec::post("/api/contacts/groups/assign", "group_assign"),
        RouteSpec::get("/api/contacts/duplicates", "duplicates"),
        RouteSpec::post("/api/contacts/merge", "merge"),
        RouteSpec::post("/api/contacts/delete", "delete_many"),
        RouteSpec::post("/api/contacts/import", "import"),
        RouteSpec::post("/api/contacts/export", "export"),
        RouteSpec::get("/api/contacts/birthdays", "birthdays"),
        RouteSpec::post("/api/contacts/birthdays/due", "birthdays_due"),
        RouteSpec::get("/api/contacts/settings", "settings_get"),
        RouteSpec::put("/api/contacts/settings", "settings_put"),
        RouteSpec::get("/api/contacts/accounts", "accounts"),
        RouteSpec::post("/api/contacts/accounts", "account_create"),
        RouteSpec::delete("/api/contacts/accounts/:id", "account_delete"),
        RouteSpec::post("/api/contacts/accounts/:id/sync", "account_sync"),
        RouteSpec::get("/api/contacts/:id", "get"),
        RouteSpec::put("/api/contacts/:id", "update"),
        RouteSpec::delete("/api/contacts/:id", "delete"),
        RouteSpec::get("/api/contacts/:id/photo", "photo_get"),
        RouteSpec::put("/api/contacts/:id/photo", "photo_put"),
        RouteSpec::delete("/api/contacts/:id/photo", "photo_delete"),
    ]
}

/// Bodies may carry a whole address book with photos.
const BODY_LIMIT: usize = 64 * 1024 * 1024;

async fn json_body(req: axum::extract::Request) -> Result<Json, AppError> {
    let bytes = axum::body::to_bytes(req.into_body(), BODY_LIMIT)
        .await
        .map_err(|e| AppError::BadRequest(format!("could not read body: {e}")))?;
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(&bytes).map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))
}

fn ids_of(v: &Json) -> Vec<String> {
    v.get("ids").and_then(|x| x.as_array())
        .map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

fn raw(status: u16, content_type: &str, extra: &[(&str, String)], body: Vec<u8>) -> Response {
    let mut b = Response::builder().status(status).header("Content-Type", content_type);
    for (k, v) in extra { b = b.header(*k, v.as_str()); }
    b.body(axum::body::Body::from(body)).unwrap_or_default()
}

/// `attachment` with an ASCII fallback name and the UTF-8 name (RFC 6266).
fn content_disposition(name: &str) -> String {
    let ascii: String = name.chars().map(|c| if c.is_ascii_graphic() && c != '"' && c != '\\' || c == ' ' { c } else { '_' }).collect();
    format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{}", shiny_plugin_sdk::services::percent_encode(name))
}

macro_rules! route {
    ($ctx:expr, |$c:ident, $req:ident| $body:block) => {{
        let ctx = $ctx.clone();
        bridged_route(move |$req: axum::extract::Request| {
            let $c = ctx.clone();
            async move $body
        })
    }};
}

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    Some(match tag {
        "list" => route!(ctx, |c, req| {
            #[derive(Deserialize, Default)]
            #[serde(default)]
            struct Q { q: Option<String> }
            let uid = user_id(&req)?;
            let (q, _) = take_query::<Q>(req).await?;
            let db = c.db();
            let s = store::settings(db, &uid)?;
            let mut contacts = match q.q.filter(|s| !s.trim().is_empty()) {
                Some(q) => store::search(db, &uid, &q, 5000)?,
                None => store::list(db, &uid)?,
            };
            if s.sort_order == "given" {
                contacts.sort_by_key(|c| c.sort_keys().1);
            }
            let rows: Vec<Json> = contacts.iter().map(|x| x.to_summary(&s.sort_order)).collect();
            Ok(ok(json!({ "contacts": rows, "count": rows.len(), "settings": store::settings_json(&s) })))
        }),
        "create" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let body = json_body(req).await?;
            let db = c.db();
            let contact = ops::create(db, &uid, &body)?;
            let contact = match body.get("photo").and_then(|p| p.as_str()).filter(|s| !s.is_empty()) {
                Some(data) => ops::set_photo(db, &uid, &contact.id, Some(photo::from_data_url(data)?))?,
                None => contact,
            };
            Ok(ok(contact.to_json()))
        }),
        "get" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            Ok(ok(store::require(c.db(), &uid, &id)?.to_json()))
        }),
        "update" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let body = json_body(req).await?;
            Ok(ok(ops::update(c.db(), &uid, &id, &body)?.to_json()))
        }),
        "delete" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            if !store::delete(c.db(), &uid, &id)? {
                return Err(AppError::NotFound("Contact not found".into()));
            }
            Ok(ok(json!({ "contact_id": id, "deleted": true })))
        }),
        "delete_many" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let body = json_body(req).await?;
            let mut n = 0;
            for id in ids_of(&body) { if store::delete(c.db(), &uid, &id)? { n += 1; } }
            Ok(ok(json!({ "deleted": n })))
        }),
        "photo_get" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let bytes = store::get_photo(c.db(), &uid, &id)?.ok_or_else(|| AppError::NotFound("No photo".into()))?;
            Ok(raw(200, "image/jpeg", &[("Cache-Control", "private, max-age=31536000".into())], bytes))
        }),
        "photo_put" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let body = json_body(req).await?;
            let data = body.get("data").and_then(|v| v.as_str()).ok_or_else(|| AppError::BadRequest("data required".into()))?;
            Ok(ok(ops::set_photo(c.db(), &uid, &id, Some(photo::from_data_url(data)?))?.to_json()))
        }),
        "photo_delete" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            Ok(ok(ops::set_photo(c.db(), &uid, &id, None)?.to_json()))
        }),
        "search" => route!(ctx, |c, req| {
            // Name + email suggestions for other windows (Mail's compose):
            // one row per address, best matches first.
            #[derive(Deserialize, Default)]
            #[serde(default)]
            struct Q { q: Option<String>, limit: Option<usize> }
            let uid = user_id(&req)?;
            let (q, _) = take_query::<Q>(req).await?;
            let query = q.q.unwrap_or_default();
            let limit = q.limit.unwrap_or(10).clamp(1, 50);
            let mut rows = Vec::new();
            if !query.trim().is_empty() {
                for x in store::search(c.db(), &uid, &query, 50)? {
                    for e in &x.emails {
                        rows.push(json!({
                            "contact_id": x.id, "name": x.display_name(), "email": e.value,
                            "label": e.label, "photo_url": x.photo_url(), "favorite": x.favorite,
                        }));
                    }
                }
            }
            rows.truncate(limit);
            Ok(ok(json!({ "results": rows, "count": rows.len() })))
        }),
        "groups" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let groups: Vec<Json> = store::groups(c.db(), &uid)?.into_iter()
                .map(|(name, count)| json!({ "name": name, "count": count })).collect();
            Ok(ok(json!({ "groups": groups })))
        }),
        "group_rename" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let body = json_body(req).await?;
            let from = body.get("from").and_then(|v| v.as_str()).unwrap_or_default();
            let to = body.get("to").and_then(|v| v.as_str()).unwrap_or_default();
            if from.trim().is_empty() { return Err(AppError::BadRequest("from required".into())); }
            Ok(ok(json!({ "changed": store::rename_group(c.db(), &uid, from, to)? })))
        }),
        "group_assign" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let body = json_body(req).await?;
            let group = body.get("group").and_then(|v| v.as_str()).unwrap_or_default();
            let add = body.get("add").and_then(|v| v.as_bool()).unwrap_or(true);
            Ok(ok(json!({ "changed": store::assign_group(c.db(), &uid, &ids_of(&body), group, add)? })))
        }),
        "duplicates" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let s = dupes::suggestions(&store::list(c.db(), &uid)?);
            Ok(ok(json!({ "groups": s, "count": s.len() })))
        }),
        "merge" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let body = json_body(req).await?;
            Ok(ok(ops::merge(c.db(), &uid, &ids_of(&body))?.to_json()))
        }),
        "import" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let body = json_body(req).await?;
            let text = body.get("vcf").and_then(|v| v.as_str()).ok_or_else(|| AppError::BadRequest("vcf required".into()))?;
            let account = body.get("account_id").and_then(|v| v.as_str());
            Ok(ok(ops::import(c.db(), &uid, text, account)?.to_json()))
        }),
        "export" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let body = json_body(req).await?;
            let version = vcard::Version::parse(body.get("version").and_then(|v| v.as_str()).unwrap_or("3.0"));
            let group = body.get("group").and_then(|v| v.as_str());
            let db = c.db();
            let contacts = ops::select(db, &uid, &ids_of(&body), group)?;
            if contacts.is_empty() { return Err(AppError::NotFound("No contacts to export".into())); }
            let text = ops::export(db, &uid, &contacts, version)?;
            let name = ops::export_filename(&contacts);
            Ok(raw(200, "text/vcard; charset=utf-8", &[
                ("Content-Disposition", content_disposition(&name)),
                ("X-Contacts-Count", contacts.len().to_string()),
            ], text.into_bytes()))
        }),
        "birthdays" => route!(ctx, |c, req| {
            #[derive(Deserialize, Default)]
            #[serde(default)]
            struct Q { from: Option<String>, to: Option<String>, days: Option<i64> }
            let uid = user_id(&req)?;
            let (q, _) = take_query::<Q>(req).await?;
            let today = chrono::Local::now().date_naive();
            let from = birthdays::parse_day(q.from.as_deref().unwrap_or(""), today).map_err(AppError::BadRequest)?;
            let to = match q.to {
                Some(t) => birthdays::parse_day(&t, today).map_err(AppError::BadRequest)?,
                None => from + chrono::Duration::days(q.days.unwrap_or(30).clamp(0, 731)),
            };
            let rows = ops::birthdays_between(c.db(), &uid, from, to)?;
            Ok(ok(json!({ "birthdays": rows, "count": rows.len(),
                "from": from.format("%Y-%m-%d").to_string(), "to": to.format("%Y-%m-%d").to_string() })))
        }),
        "birthdays_due" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let body = json_body(req).await?;
            let now = chrono::Local::now().date_naive();
            // The client says what day it is where it is.
            let today = body.get("today").and_then(|v| v.as_str())
                .and_then(|s| birthdays::parse_day(s, now).ok()).unwrap_or(now);
            let rows = ops::due_birthdays(c.db(), &uid, today)?;
            Ok(ok(json!({ "birthdays": rows, "count": rows.len() })))
        }),
        "settings_get" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            Ok(ok(store::settings_json(&store::settings(c.db(), &uid)?)))
        }),
        "settings_put" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let body = json_body(req).await?;
            let db = c.db();
            let mut s = store::settings(db, &uid)?;
            if let Some(b) = body.get("birthday_reminders").and_then(|v| v.as_bool()) { s.birthday_reminders = b; }
            if let Some(o) = body.get("sort_order").and_then(|v| v.as_str()) { s.sort_order = o.into(); }
            store::save_settings(db, &uid, &s)?;
            Ok(ok(store::settings_json(&store::settings(db, &uid)?)))
        }),
        "accounts" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let db = c.db();
            let list: Vec<Json> = carddav::accounts(db, &uid)?.iter().map(|a| a.to_json(db, &uid)).collect();
            Ok(ok(json!({ "accounts": list })))
        }),
        "account_create" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let body = json_body(req).await?;
            let s = |k: &str| body.get(k).and_then(|v| v.as_str()).unwrap_or_default().trim().to_string();
            let url = s("url");
            if !(url.starts_with("https://") || url.starts_with("http://")) {
                return Err(AppError::BadRequest("the server URL must start with https://".into()));
            }
            let username = s("username");
            let password = body.get("password").and_then(|v| v.as_str()).unwrap_or_default().to_string();
            // Discover the address book first: a wrong URL or password fails here.
            let book = carddav::Client::new(&username, &password)?.discover(&url).await?;
            let label = Some(s("label")).filter(|l| !l.is_empty()).unwrap_or_else(|| {
                reqwest::Url::parse(&url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_else(|| "CardDAV".into())
            });
            let acc = carddav::Account {
                id: uuid::Uuid::new_v4().to_string(), label, url, username, password,
                addressbook_url: book, last_sync: String::new(), last_error: String::new(),
            };
            let db = c.db();
            carddav::save_account(db, &uid, &acc)?;
            if body.get("upload_local").and_then(|v| v.as_bool()).unwrap_or(false) {
                for x in store::list(db, &uid)?.into_iter().filter(|x| x.account_id.is_none()) {
                    store::set_account(db, &uid, &x.id, Some(&acc.id))?;
                }
            }
            let report = carddav::sync(db, &uid, &acc).await;
            let acc = carddav::account(db, &uid, &acc.id)?;
            Ok(ok(json!({ "account": acc.to_json(db, &uid),
                "sync": report.map(|r| r.to_json()).unwrap_or_else(|e| json!({ "error": e.to_string() })) })))
        }),
        "account_delete" => route!(ctx, |c, req| {
            #[derive(Deserialize, Default)]
            #[serde(default)]
            struct Q { keep: Option<String> }
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let (q, _) = take_query::<Q>(req).await?;
            let keep = q.keep.as_deref().map(|k| k != "0" && k != "false").unwrap_or(true);
            carddav::delete_account(c.db(), &uid, &id, keep)?;
            Ok(ok(json!({ "account_id": id, "deleted": true })))
        }),
        "account_sync" => route!(ctx, |c, req| {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let db = c.db();
            let acc = carddav::account(db, &uid, &id)?;
            let report = carddav::sync(db, &uid, &acc).await?;
            Ok(ok(json!({ "account": carddav::account(db, &uid, &id)?.to_json(db, &uid), "sync": report.to_json() })))
        }),
        _ => return None,
    })
}
