//! Calendar plugin REST routes (see docs/routes.md). The window, the clock
//! popover and the reminder banner (`web/hud.js`) use them; every route works
//! on the plugin's synchronous SQLite handle through `store`.

use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_path, take_query, user_id, RouteHandler};
use shiny_plugin_sdk::services::PluginCtx;

use crate::date::{current_month, month_bounds, normalize_date};
use crate::store::{self, Patch, RangeQuery, Scope};
use crate::{caldav, ics, reminders};

/// ICS uploads may be large (years of events); JSON bodies are small.
const MAX_BODY: usize = 32 * 1024 * 1024;

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "event_list" => event_list(ctx),
        "range" => range(ctx),
        "event_get" => event_get(ctx),
        "event_create" => event_create(ctx),
        "event_update" => event_update(ctx),
        "event_delete" => event_delete(ctx),
        "calendar_list" => calendar_list(ctx),
        "calendar_create" => calendar_create(ctx),
        "calendar_update" => calendar_update(ctx),
        "calendar_delete" => calendar_delete(ctx),
        "import" => import(ctx),
        "export" => export(ctx),
        "account_list" => account_list(ctx),
        "account_create" => account_create(ctx),
        "account_update" => account_update(ctx),
        "account_delete" => account_delete(ctx),
        "account_sync" => account_sync(ctx),
        "sync_all" => sync_all(ctx),
        "reminders_due" => reminders_due(ctx),
        _ => return None,
    })
}

async fn body_bytes(req: axum::extract::Request) -> Result<Vec<u8>, AppError> {
    axum::body::to_bytes(req.into_body(), MAX_BODY)
        .await
        .map(|b| b.to_vec())
        .map_err(|e| AppError::BadRequest(format!("could not read the request body: {e}")))
}

async fn json_body(req: axum::extract::Request) -> Result<Json, AppError> {
    let bytes = body_bytes(req).await?;
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(json!({}));
    }
    serde_json::from_slice(&bytes).map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))
}

fn list(s: &Option<String>) -> Vec<String> {
    s.as_deref()
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .map(String::from)
        .collect()
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RangeQ {
    month: Option<String>,
    date: Option<String>,
    from: Option<String>,
    to: Option<String>,
    limit: Option<i64>,
    calendars: Option<String>,
    include_hidden: Option<String>,
    q: Option<String>,
    split: Option<String>,
}

fn range_of(q: &RangeQ) -> Result<(String, String), AppError> {
    if let Some(d) = q.date.as_deref().filter(|d| !d.trim().is_empty()) {
        let d = normalize_date(d).map_err(AppError::BadRequest)?;
        return Ok((d.clone(), d));
    }
    match (q.from.as_deref(), q.to.as_deref()) {
        (Some(f), Some(t)) if !f.is_empty() && !t.is_empty() => Ok((
            normalize_date(f).map_err(AppError::BadRequest)?,
            normalize_date(t).map_err(AppError::BadRequest)?,
        )),
        _ => month_bounds(&q.month.clone().unwrap_or_else(current_month)).map_err(AppError::BadRequest),
    }
}

fn range_query(q: &RangeQ, from: String, to: String, default_limit: i64) -> RangeQuery {
    RangeQuery {
        from,
        to,
        calendars: list(&q.calendars),
        include_hidden: matches!(q.include_hidden.as_deref(), Some("1") | Some("true")),
        limit: q.limit.unwrap_or(default_limit).clamp(1, 5000) as usize,
        search: q.q.clone(),
    }
}

/* ── Events ────────────────────────────────────────────────── */

/// GET /api/calendar/events: occurrences in a month / range / day. By
/// default one entry per day an event covers (`split=day`, the shape the
/// clock popover groups by `date`); `split=none` returns occurrences.
fn event_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<RangeQ>(req).await?;
            let (from, to) = range_of(&q)?;
            let db = ctx.db();
            let rq = range_query(&q, from.clone(), to.clone(), 1000);
            let occ = store::occurrences(db, &uid, &rq)?;
            let items = store::occurrences_json(db, &uid, &occ)?;
            let events = if q.split.as_deref() == Some("none") { items } else { store::split_by_day(&items, &from, &to) };
            Ok(ok(json!({ "events": events, "count": events.len(), "from": from, "to": to })))
        }
    })
}

/// GET /api/calendar/range?from=&to=: everything the window draws for a
/// period, as typed items (`kind: "event"`; other kinds may join later) plus
/// the calendars they belong to.
fn range(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<RangeQ>(req).await?;
            let (from, to) = range_of(&q)?;
            let db = ctx.db();
            let occ = store::occurrences(db, &uid, &range_query(&q, from.clone(), to.clone(), 3000))?;
            let items = store::occurrences_json(db, &uid, &occ)?;
            let calendars: Vec<Json> = store::list_calendars(db, &uid)?.iter().map(|c| c.to_json()).collect();
            Ok(ok(json!({ "from": from, "to": to, "items": items, "count": items.len(), "calendars": calendars })))
        }
    })
}

/// GET /api/calendar/events/:id: the stored row (a series' master shows
/// its overrides too).
fn event_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let db = ctx.db();
            let ev = store::get_event(db, &uid, &id)?.ok_or_else(|| AppError::NotFound("Event not found".into()))?;
            let overrides: Vec<Json> = store::overrides_of(db, &ev.id)?.iter().map(|o| o.to_json()).collect();
            let mut v = ev.to_json();
            v["overrides"] = json!(overrides);
            Ok(ok(v))
        }
    })
}

fn event_create(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = json_body(req).await?;
            let patch = Patch::from_json(&body).map_err(AppError::BadRequest)?;
            let ev = store::create_event(ctx.db(), &uid, &patch)?;
            Ok(ok(ev.to_json()))
        }
    })
}

/// PUT /api/calendar/events/:id: `{ ...fields, scope?, occurrence_date? }`.
fn event_update(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let body = json_body(req).await?;
            let patch = Patch::from_json(&body).map_err(AppError::BadRequest)?;
            let scope = Scope::parse(body.get("scope").and_then(|s| s.as_str()))?;
            let occ = body.get("occurrence_date").and_then(|s| s.as_str());
            let ev = store::update_event(ctx.db(), &uid, &id, occ, scope, &patch)?;
            Ok(ok(ev.to_json()))
        }
    })
}

/// DELETE /api/calendar/events/:id?scope=&occurrence_date=
fn event_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        scope: Option<String>,
        occurrence_date: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let scope = Scope::parse(q.scope.as_deref())?;
            let d = store::delete_event(ctx.db(), &uid, &id, q.occurrence_date.as_deref(), scope)?;
            Ok(ok(json!({ "event_id": d.event_id, "title": d.title, "deleted": true, "occurrence_date": d.occurrence_date })))
        }
    })
}

/* ── Calendars ─────────────────────────────────────────────── */

fn calendar_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let db = ctx.db();
            let calendars: Vec<Json> = store::list_calendars(db, &uid)?.iter().map(|c| c.to_json()).collect();
            let accounts: Vec<Json> = caldav::list_accounts(db, &uid)?.iter().map(|a| a.to_json()).collect();
            Ok(ok(json!({ "calendars": calendars, "accounts": accounts })))
        }
    })
}

fn calendar_create(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b = json_body(req).await?;
            let name = b.get("name").and_then(|v| v.as_str()).unwrap_or_default();
            let cal = store::create_calendar(ctx.db(), &uid, name, b.get("color").and_then(|v| v.as_str()))?;
            Ok(ok(cal.to_json()))
        }
    })
}

fn calendar_update(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b = json_body(req).await?;
            let cal = store::update_calendar(
                ctx.db(),
                &uid,
                &id,
                b.get("name").and_then(|v| v.as_str()),
                b.get("color").and_then(|v| v.as_str()),
                b.get("hidden").and_then(|v| v.as_bool()),
            )?;
            Ok(ok(cal.to_json()))
        }
    })
}

fn calendar_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let cal = store::delete_calendar(ctx.db(), &uid, &id)?;
            Ok(ok(json!({ "calendar_id": cal.id, "name": cal.name, "deleted": true })))
        }
    })
}

/* ── ICS ───────────────────────────────────────────────────── */

/// Import ICS text into a calendar. Shared with the `calendar_import` tool.
pub fn import_text(db: &shiny_plugin_sdk::db::Db, uid: &str, text: &str, calendar: Option<&str>) -> Result<Json, AppError> {
    let parsed = ics::parse(text);
    if parsed.events.is_empty() {
        return Err(AppError::BadRequest(if parsed.skipped > 0 {
            "no readable events in this file".into()
        } else {
            "this is not an iCalendar (.ics) file with events".into()
        }));
    }
    let default = store::ensure_default(db, uid)?;
    let cal = store::resolve_calendar(db, uid, calendar.filter(|c| !c.trim().is_empty()).unwrap_or(&default))?;
    if cal.read_only {
        return Err(AppError::BadRequest(format!("the calendar \"{}\" is read-only", cal.name)));
    }
    let rows = ics::to_rows(uid, &cal.id, &parsed.events);
    let (created, updated) = store::write_resources(db, uid, &cal.id, rows, &store::Origin::Import)?;
    Ok(json!({
        "calendar_id": cal.id,
        "calendar_name": cal.name,
        "created": created,
        "updated": updated,
        "skipped": parsed.skipped,
        "source_name": parsed.name,
    }))
}

/// POST /api/calendar/import?calendar_id=: the body is the .ics text, or
/// JSON `{ ics, calendar_id }`.
fn import(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        calendar_id: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, req) = take_query::<Q>(req).await?;
            let bytes = body_bytes(req).await?;
            let text = String::from_utf8_lossy(&bytes).to_string();
            let (text, cal) = if text.trim_start().starts_with('{') {
                let v: Json = serde_json::from_str(&text).map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))?;
                (
                    v.get("ics").and_then(|s| s.as_str()).unwrap_or_default().to_string(),
                    v.get("calendar_id").and_then(|s| s.as_str()).map(String::from).or(q.calendar_id),
                )
            } else {
                (text, q.calendar_id)
            };
            Ok(ok(import_text(ctx.db(), &uid, &text, cal.as_deref())?))
        }
    })
}

/// Export one event (its whole series) or one calendar as ICS text.
pub fn export_text(
    db: &shiny_plugin_sdk::db::Db,
    uid: &str,
    event_id: Option<&str>,
    calendar: Option<&str>,
) -> Result<(String, String, usize), AppError> {
    if let Some(eid) = event_id.filter(|e| !e.trim().is_empty()) {
        let ev = store::resolve_event(db, uid, eid)?;
        let master = if ev.is_override() { store::get_event(db, uid, &ev.parent_id)?.unwrap_or(ev) } else { ev };
        let mut rows = vec![master.clone()];
        rows.extend(store::overrides_of(db, &master.id)?);
        let n = rows.len();
        return Ok((ics::file_name(&master.title), ics::serialize(None, &rows), n));
    }
    let default = store::ensure_default(db, uid)?;
    let cal = store::resolve_calendar(db, uid, calendar.filter(|c| !c.trim().is_empty()).unwrap_or(&default))?;
    let rows: Vec<store::Event> = db
        .query(
            &format!("SELECT {} FROM calendar_events WHERE calendar_id = ?1 AND user_id = ?2 ORDER BY date", store::EVENT_COLS),
            &[shiny_plugin_sdk::db::Value::text(&cal.id), shiny_plugin_sdk::db::Value::text(uid)],
        )?
        .iter()
        .map(|r| store::event_from_row(r))
        .collect();
    let n = rows.len();
    Ok((ics::file_name(&cal.name), ics::serialize(Some(&cal.name), &rows), n))
}

/// GET /api/calendar/export?calendar_id= | ?event_id= → `{ filename, ics, count }`.
fn export(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        calendar_id: Option<String>,
        event_id: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let (filename, text, count) = export_text(ctx.db(), &uid, q.event_id.as_deref(), q.calendar_id.as_deref())?;
            Ok(ok(json!({ "filename": filename, "ics": text, "count": count })))
        }
    })
}

/* ── CalDAV accounts ───────────────────────────────────────── */

fn account_list(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let accounts: Vec<Json> = caldav::list_accounts(ctx.db(), &uid)?.iter().map(|a| a.to_json()).collect();
            Ok(ok(json!({ "accounts": accounts })))
        }
    })
}

/// POST /api/calendar/accounts `{ name?, url, username, password, sync_minutes? }`:
/// stores the account and runs the first sync (discovery included). An
/// account whose first sync fails is removed again, with the reason.
fn account_create(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b = json_body(req).await?;
            let s = |k: &str| b.get(k).and_then(|v| v.as_str()).unwrap_or_default().to_string();
            let db = ctx.db();
            let acc = caldav::add_account(
                db,
                &uid,
                &caldav::NewAccount {
                    name: &s("name"),
                    url: &s("url"),
                    username: &s("username"),
                    password: &s("password"),
                    sync_minutes: b.get("sync_minutes").and_then(|v| v.as_i64()),
                },
            )?;
            match caldav::sync_account(db, &uid, &acc.id).await {
                Ok(report) => {
                    let acc = caldav::get_account(db, &uid, &acc.id)?;
                    Ok(ok(json!({ "account": acc.to_json(), "sync": report.to_json() })))
                }
                Err(e) => {
                    let _ = caldav::remove_account(db, &uid, &acc.id);
                    Err(e)
                }
            }
        }
    })
}

fn account_update(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let b = json_body(req).await?;
            let acc = caldav::update_account(
                ctx.db(),
                &uid,
                &id,
                b.get("name").and_then(|v| v.as_str()),
                b.get("password").and_then(|v| v.as_str()),
                b.get("sync_minutes").and_then(|v| v.as_i64()),
            )?;
            Ok(ok(acc.to_json()))
        }
    })
}

fn account_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let acc = caldav::remove_account(ctx.db(), &uid, &id)?;
            Ok(ok(json!({ "account_id": acc.id, "name": acc.name, "deleted": true })))
        }
    })
}

fn account_sync(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let report = caldav::sync_account(ctx.db(), &uid, &id).await?;
            Ok(ok(report.to_json()))
        }
    })
}

/// Sync every account of the user. Shared with the `calendar_sync` tool.
pub async fn sync_user(db: &shiny_plugin_sdk::db::Db, uid: &str) -> Result<Json, AppError> {
    let mut results = Vec::new();
    for acc in caldav::list_accounts(db, uid)? {
        let r = match caldav::sync_account(db, uid, &acc.id).await {
            Ok(rep) => json!({ "account_id": acc.id, "name": acc.name, "result": rep.to_json() }),
            Err(e) => json!({ "account_id": acc.id, "name": acc.name, "error": e.to_string() }),
        };
        results.push(r);
    }
    Ok(json!({ "accounts": results, "count": results.len() }))
}

fn sync_all(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            Ok(ok(sync_user(ctx.db(), &uid).await?))
        }
    })
}

/* ── Reminders ─────────────────────────────────────────────── */

/// GET /api/calendar/reminders/due: reminders the process fired that the
/// shell has not shown yet (each is returned once).
fn reminders_due(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let due = reminders::take_due(ctx.db(), &uid)?;
            Ok(ok(json!({ "reminders": due, "count": due.len() })))
        }
    })
}
