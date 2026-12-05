//! Calendar agent tools: everything the window does, for the assistant.
//!
//! Events (create/list/get/update/delete with recurrence, multi-day spans,
//! reminders and the this/following/all scope), calendars, ICS import and
//! export, and CalDAV accounts and sync. All of them go through `store` /
//! `caldav` on the plugin's synchronous SQLite handle, like the routes.
//! Text returned to the model stays English.

use std::path::{Component, Path, PathBuf};

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::date::{current_month, month_bounds, normalize_date};
use crate::store::{self, Patch, RangeQuery, Scope};
use crate::{caldav, routes};

fn s<'a>(data: &'a Value, key: &str) -> &'a str {
    data.get(key).and_then(|v| v.as_str()).unwrap_or("")
}

fn patch(req: &ToolRequest<'_>) -> Result<Patch, AppError> {
    Patch::from_json(req.params).map_err(AppError::BadRequest)
}

fn event_param(req: &ToolRequest<'_>) -> Option<String> {
    ["event_id", "id", "series_id"].iter().find_map(|k| req.params.param_str(k))
}

fn calendar_param(req: &ToolRequest<'_>) -> Option<String> {
    ["calendar_id", "calendar", "name"].iter().find_map(|k| req.params.param_str(k))
}

/// The date range a listing tool was given: `date`, `from`+`to`, or `month`
/// (default: the current month).
fn range_param(req: &ToolRequest<'_>) -> Result<(String, String), AppError> {
    if let Some(d) = req.params.param_str("date").or_else(|| req.params.param_str("day")) {
        let d = normalize_date(&d).map_err(AppError::BadRequest)?;
        return Ok((d.clone(), d));
    }
    match (req.params.param_str("from"), req.params.param_str("to")) {
        (Some(f), Some(t)) => Ok((
            normalize_date(&f).map_err(AppError::BadRequest)?,
            normalize_date(&t).map_err(AppError::BadRequest)?,
        )),
        (Some(f), None) => {
            let f = normalize_date(&f).map_err(AppError::BadRequest)?;
            let t = crate::date::add_days(&f, 30).unwrap_or_else(|| f.clone());
            Ok((f, t))
        }
        _ => {
            let month = req.params.param_str("month").unwrap_or_else(current_month);
            month_bounds(&month).map_err(AppError::BadRequest)
        }
    }
}

/// The user's home: their Linux home when bound to an OS account, else
/// LiteAura's per-user virtual home (the one the Files window shows).
fn home_dir(req: &ToolRequest<'_>) -> PathBuf {
    if let Some(h) = req.os_home.map(str::trim).filter(|h| !h.is_empty()) {
        return PathBuf::from(h);
    }
    let os = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    os.join(".shiny").join("home").join(shiny_plugin_sdk::util::sanitize_user(req.user_id))
}

/// Resolve a home-relative path ("Documents/x.ics", "~/x.ics") and refuse
/// anything that leaves the home.
fn home_path(req: &ToolRequest<'_>, raw: &str) -> Result<PathBuf, AppError> {
    let home = home_dir(req);
    let t = raw.trim();
    let rel = t.strip_prefix("~/").unwrap_or(t);
    let p = Path::new(rel);
    let joined = if p.is_absolute() {
        p.strip_prefix(&home)
            .map(|r| home.join(r))
            .map_err(|_| AppError::BadRequest("the path must be inside your home folder".into()))?
    } else {
        home.join(p)
    };
    let rest = joined.strip_prefix(&home).map_err(|_| AppError::BadRequest("invalid path".into()))?;
    if rest.components().any(|c| matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_))) {
        return Err(AppError::BadRequest("the path must stay inside your home folder".into()));
    }
    Ok(joined)
}

fn display_path(req: &ToolRequest<'_>, p: &Path) -> String {
    p.strip_prefix(home_dir(req)).map(|r| r.display().to_string()).unwrap_or_else(|_| p.display().to_string())
}

fn needs_confirm(req: &ToolRequest<'_>, action: &str, what: &str) -> Option<ActionOutcome> {
    if req.params.param_bool("confirm").unwrap_or(false) {
        return None;
    }
    Some(ActionOutcome::error(
        action,
        format!("refusing: {what} is permanent. Only call {action} with {{\"confirm\":true}} when the user explicitly asks for it."),
    ))
}

/* ── Events ────────────────────────────────────────────────── */

pub struct CalendarCreate;

#[async_trait]
impl Tool for CalendarCreate {
    fn name(&self) -> &str { "calendar_create" }
    fn aliases(&self) -> &[&str] { &["create_event", "add_event", "schedule", "new_event"] }
    fn step_label(&self) -> &str { "Scheduling event…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_create`: Schedule an event. params: `{ title, date, start_time?, end_time?, end_date?, all_day?, recurrence?, reminders?, calendar?, description?, location? }`. `title` and `date` required (YYYY-MM-DD, \"today\", \"tomorrow\"; ISO `start`/`end` date-times also work). `end_date` makes a multi-day event. `recurrence`: `{ freq: daily|weekly|monthly|yearly, interval?, byday?: [\"MO\",\"2TU\",\"-1FR\"], bymonthday?, bymonth?, bysetpos?, until?: date, count? }` or an RRULE string. `reminders`: minutes before the start (`[0, 15, 1440]`) or `[\"10m\",\"1h\",\"1d\"]`; omitted = 10 minutes before for timed events, none for all-day; `[]` = none. `calendar`: id or name (default: the default calendar). Returns the event.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Scheduled \"{}\" on {}", s(data, "title"), s(data, "date"))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = patch(&req)?;
        if p.date.is_none() {
            return Err(AppError::BadRequest("date required: use YYYY-MM-DD (or \"today\"/\"tomorrow\")".into()));
        }
        let ev = store::create_event(ctx.db(), req.user_id, &p)?;
        Ok(ActionOutcome::ok("calendar_create", ev.to_json()))
    }
}

pub struct CalendarList;

#[async_trait]
impl Tool for CalendarList {
    fn name(&self) -> &str { "calendar_list" }
    fn aliases(&self) -> &[&str] { &["list_events", "events", "get_events", "calendar"] }
    fn step_label(&self) -> &str { "Listing events…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_list`: Events in a period, recurring ones expanded into occurrences. params: `{ month?: \"YYYY-MM\", from?, to?, date?, calendar?, query?, include_hidden?, limit? }` (default: the current month; `from` alone covers 30 days). Each item has `event_id`, `occurrence_date` (pass it back to change one occurrence), `title`, `date`, `end_date`, `start_time`, `end_time`, `all_day`, `recurring`, `rrule`, `reminders`, `calendar_id`, `calendar_name`, `location`, `description`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Found {} events", data.get("count").and_then(|v| v.as_u64()).unwrap_or(0))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let (from, to) = range_param(&req)?;
        let db = ctx.db();
        let calendars = match req.params.param_str("calendar").or_else(|| req.params.param_str("calendar_id")) {
            Some(c) => vec![store::resolve_calendar(db, req.user_id, &c)?.id],
            None => Vec::new(),
        };
        let q = RangeQuery {
            from: from.clone(),
            to: to.clone(),
            calendars,
            include_hidden: req.params.param_bool("include_hidden").unwrap_or(false),
            limit: req.params.param_u32("limit").unwrap_or(300).clamp(1, 1000) as usize,
            search: req.params.param_str("query").or_else(|| req.params.param_str("q")).or_else(|| req.params.param_str("search")),
        };
        let occ = store::occurrences(db, req.user_id, &q)?;
        let events = store::occurrences_json(db, req.user_id, &occ)?;
        Ok(ActionOutcome::ok("calendar_list", json!({ "events": events, "count": events.len(), "from": from, "to": to })))
    }
}

pub struct CalendarGet;

#[async_trait]
impl Tool for CalendarGet {
    fn name(&self) -> &str { "calendar_get" }
    fn aliases(&self) -> &[&str] { &["get_day", "events_on", "day_events", "calendar_day"] }
    fn step_label(&self) -> &str { "Reading the calendar…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_get`: One day's events `{ date }` (occurrences, multi-day events included), or one event's stored details `{ event_id }` (a series shows its `rrule`, `exdates` and its edited occurrences under `overrides`).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        if data.get("event_id").is_some() {
            format!("Read \"{}\"", s(data, "title"))
        } else {
            format!("Found {} events on {}", data.get("count").and_then(|v| v.as_u64()).unwrap_or(0), s(data, "date"))
        }
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        if req.params.param_str("date").is_none() {
            if let Some(id) = event_param(&req) {
                let ev = store::resolve_event(db, req.user_id, &id)?;
                let mut v = ev.to_json();
                v["overrides"] = json!(store::overrides_of(db, &ev.id)?.iter().map(|o| o.to_json()).collect::<Vec<_>>());
                return Ok(ActionOutcome::ok("calendar_get", v));
            }
        }
        let date = normalize_date(&req.params.param_str("date").unwrap_or_default()).map_err(AppError::BadRequest)?;
        let occ = store::occurrences(db, req.user_id, &RangeQuery { from: date.clone(), to: date.clone(), ..Default::default() })?;
        let events = store::occurrences_json(db, req.user_id, &occ)?;
        Ok(ActionOutcome::ok("calendar_get", json!({ "date": date, "events": events, "count": events.len() })))
    }
}

pub struct CalendarUpdate;

#[async_trait]
impl Tool for CalendarUpdate {
    fn name(&self) -> &str { "calendar_update" }
    fn aliases(&self) -> &[&str] { &["update_event", "edit_event", "reschedule", "move_event"] }
    fn step_label(&self) -> &str { "Updating event…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_update`: Change an event. params: `{ event_id, occurrence_date?, scope?: \"this\"|\"following\"|\"all\", title?, date?, end_date?, start_time?, end_time?, all_day?, recurrence?, reminders?, calendar?, description?, location? }`; only the fields passed change. For a recurring event pass the `occurrence_date` from `calendar_list` and a `scope` (default \"all\"): `this` edits that occurrence only, `following` splits the series there, `all` changes the series (a new `date` moves every occurrence by the same number of days). `recurrence: null` stops repeating; `calendar` moves the whole series.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Updated \"{}\"", s(data, "title"))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let ev = store::resolve_event(db, req.user_id, &event_param(&req).unwrap_or_default())?;
        let p = patch(&req)?;
        let scope = Scope::parse(req.params.param_str("scope").as_deref())?;
        let occ = req.params.param_str("occurrence_date").or_else(|| req.params.param_str("occurrence"));
        let updated = store::update_event(db, req.user_id, &ev.id, occ.as_deref(), scope, &p)?;
        Ok(ActionOutcome::ok("calendar_update", updated.to_json()))
    }
}

pub struct CalendarDelete;

#[async_trait]
impl Tool for CalendarDelete {
    fn name(&self) -> &str { "calendar_delete" }
    fn aliases(&self) -> &[&str] { &["delete_event", "remove_event", "cancel_event"] }
    fn step_label(&self) -> &str { "Deleting event…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_delete`: Remove an event. params: `{ event_id, confirm: true, occurrence_date?, scope?: \"this\"|\"following\"|\"all\" }`; for a recurring event `this` removes one occurrence, `following` that one and the rest, `all` (default) the whole series. Requires `confirm:true`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Deleted \"{}\"", s(data, "title"))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let ev = store::resolve_event(db, req.user_id, &event_param(&req).unwrap_or_default())?;
        if let Some(refusal) = needs_confirm(&req, "calendar_delete", "deleting an event") {
            return Ok(refusal);
        }
        let scope = Scope::parse(req.params.param_str("scope").as_deref())?;
        let occ = req.params.param_str("occurrence_date").or_else(|| req.params.param_str("occurrence"));
        let d = store::delete_event(db, req.user_id, &ev.id, occ.as_deref(), scope)?;
        let scope = match d.scope { Scope::This => "this", Scope::Following => "following", Scope::All => "all" };
        Ok(ActionOutcome::ok(
            "calendar_delete",
            json!({ "event_id": d.event_id, "title": d.title, "scope": scope, "occurrence_date": d.occurrence_date, "date": d.occurrence_date }),
        ))
    }
}

/* ── Calendars ─────────────────────────────────────────────── */

pub struct CalendarCalendars;

#[async_trait]
impl Tool for CalendarCalendars {
    fn name(&self) -> &str { "calendar_calendars" }
    fn aliases(&self) -> &[&str] { &["list_calendars", "calendars"] }
    fn step_label(&self) -> &str { "Reading your calendars…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_calendars`: List calendars and CalDAV accounts. No params. Each calendar has `calendar_id`, `name`, `color`, `hidden`, `is_default`, `remote`, `read_only`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Found {} calendars", data.get("calendars").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let calendars: Vec<Value> = store::list_calendars(db, req.user_id)?.iter().map(|c| c.to_json()).collect();
        let accounts: Vec<Value> = caldav::list_accounts(db, req.user_id)?.iter().map(|a| a.to_json()).collect();
        Ok(ActionOutcome::ok("calendar_calendars", json!({ "calendars": calendars, "accounts": accounts })))
    }
}

pub struct CalendarCalendarCreate;

#[async_trait]
impl Tool for CalendarCalendarCreate {
    fn name(&self) -> &str { "calendar_calendar_create" }
    fn aliases(&self) -> &[&str] { &["create_calendar", "new_calendar", "add_calendar"] }
    fn step_label(&self) -> &str { "Creating a calendar…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_calendar_create`: New calendar. params: `{ name, color?: \"#RRGGBB\" }`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Created the calendar \"{}\"", s(data, "name"))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let name = req.params.param_str("name").or_else(|| req.params.param_str("title")).unwrap_or_default();
        let cal = store::create_calendar(ctx.db(), req.user_id, &name, req.params.param_str("color").as_deref())?;
        Ok(ActionOutcome::ok("calendar_calendar_create", cal.to_json()))
    }
}

pub struct CalendarCalendarUpdate;

#[async_trait]
impl Tool for CalendarCalendarUpdate {
    fn name(&self) -> &str { "calendar_calendar_update" }
    fn aliases(&self) -> &[&str] { &["update_calendar", "rename_calendar", "recolor_calendar", "hide_calendar", "show_calendar"] }
    fn step_label(&self) -> &str { "Updating a calendar…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_calendar_update`: Rename, recolour, hide or show a calendar. params: `{ calendar (id or name), new_name?, color?: \"#RRGGBB\", hidden?: boolean }`. Hidden calendars disappear from the views and fire no reminders.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Updated the calendar \"{}\"", s(data, "name"))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let key = req.params.param_str("calendar_id").or_else(|| req.params.param_str("calendar")).unwrap_or_default();
        let cal = store::update_calendar(
            ctx.db(),
            req.user_id,
            &key,
            req.params.param_str("new_name").or_else(|| req.params.param_str("name")).as_deref(),
            req.params.param_str("color").as_deref(),
            req.params.param_bool("hidden"),
        )?;
        Ok(ActionOutcome::ok("calendar_calendar_update", cal.to_json()))
    }
}

pub struct CalendarCalendarDelete;

#[async_trait]
impl Tool for CalendarCalendarDelete {
    fn name(&self) -> &str { "calendar_calendar_delete" }
    fn aliases(&self) -> &[&str] { &["delete_calendar", "remove_calendar"] }
    fn step_label(&self) -> &str { "Deleting a calendar…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_calendar_delete`: Delete a calendar and all its events. params: `{ calendar, confirm: true }`. The default calendar cannot be deleted.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Deleted the calendar \"{}\"", s(data, "name"))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let key = calendar_param(&req).unwrap_or_default();
        let cal = store::resolve_calendar(ctx.db(), req.user_id, &key)?;
        if let Some(refusal) = needs_confirm(&req, "calendar_calendar_delete", "deleting a calendar with its events") {
            return Ok(refusal);
        }
        let cal = store::delete_calendar(ctx.db(), req.user_id, &cal.id)?;
        Ok(ActionOutcome::ok("calendar_calendar_delete", json!({ "calendar_id": cal.id, "name": cal.name })))
    }
}

/* ── ICS ───────────────────────────────────────────────────── */

pub struct CalendarImport;

#[async_trait]
impl Tool for CalendarImport {
    fn name(&self) -> &str { "calendar_import" }
    fn aliases(&self) -> &[&str] { &["import_ics", "import_calendar"] }
    fn step_label(&self) -> &str { "Importing events…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_import`: Import an iCalendar file. params: `{ path: \"Downloads/team.ics\" (in the user's home) | ics: \"BEGIN:VCALENDAR...\", calendar? }`. Events already imported (same UID) are updated, not duplicated. Returns `created`, `updated`, `skipped`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!(
            "Imported {} new and {} updated events into \"{}\"",
            data.get("created").and_then(|v| v.as_u64()).unwrap_or(0),
            data.get("updated").and_then(|v| v.as_u64()).unwrap_or(0),
            s(data, "calendar_name")
        )
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let text = match req.params.param_str("ics").filter(|t| t.contains("BEGIN:")) {
            Some(t) => t,
            None => {
                let raw = req.params.param_str("path").or_else(|| req.params.param_str("file")).unwrap_or_default();
                if raw.trim().is_empty() {
                    return Err(AppError::BadRequest("pass `path` (a .ics file in the home folder) or `ics` text".into()));
                }
                let path = home_path(&req, &raw)?;
                let bytes = tokio::fs::read(&path)
                    .await
                    .map_err(|e| AppError::BadRequest(format!("could not read {}: {e}", display_path(&req, &path))))?;
                String::from_utf8_lossy(&bytes).to_string()
            }
        };
        let cal = req.params.param_str("calendar").or_else(|| req.params.param_str("calendar_id"));
        let v = routes::import_text(ctx.db(), req.user_id, &text, cal.as_deref())?;
        Ok(ActionOutcome::ok("calendar_import", v))
    }
}

pub struct CalendarExport;

#[async_trait]
impl Tool for CalendarExport {
    fn name(&self) -> &str { "calendar_export" }
    fn aliases(&self) -> &[&str] { &["export_ics", "export_calendar", "export_event"] }
    fn step_label(&self) -> &str { "Exporting to iCalendar…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_export`: Save an .ics file in the user's home. params: `{ event_id? | calendar?, path? }`: one event (its whole series) or a whole calendar (default: the default calendar). `path` defaults to `Documents/<name>.ics`. Returns the saved `path` and `count`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Exported {} events to {}", data.get("count").and_then(|v| v.as_u64()).unwrap_or(0), s(data, "path"))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let event = event_param(&req);
        let cal = req.params.param_str("calendar").or_else(|| req.params.param_str("calendar_id"));
        let (filename, text, count) = routes::export_text(ctx.db(), req.user_id, event.as_deref(), cal.as_deref())?;
        let raw = req.params.param_str("path").unwrap_or_else(|| format!("Documents/{filename}"));
        let mut path = home_path(&req, &raw)?;
        if raw.ends_with('/') || path.is_dir() {
            path = path.join(&filename);
        }
        if path.extension().is_none() {
            path.set_extension("ics");
        }
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|e| AppError::Internal(format!("could not create the folder: {e}")))?;
        }
        tokio::fs::write(&path, text.as_bytes()).await.map_err(|e| AppError::Internal(format!("could not save the file: {e}")))?;
        Ok(ActionOutcome::ok("calendar_export", json!({ "path": display_path(&req, &path), "count": count, "filename": filename })))
    }
}

/* ── CalDAV ────────────────────────────────────────────────── */

pub struct CalendarAccountAdd;

#[async_trait]
impl Tool for CalendarAccountAdd {
    fn name(&self) -> &str { "calendar_account_add" }
    fn aliases(&self) -> &[&str] { &["add_caldav", "caldav_add", "add_calendar_account"] }
    fn step_label(&self) -> &str { "Connecting the calendar account…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_account_add`: Connect a CalDAV account (Nextcloud, iCloud with an app password, Fastmail, Radicale...). params: `{ url, username, password, name?, sync_minutes? (default 15) }`. Discovers the calendars and runs the first two-way sync; fails (and stores nothing) when the server refuses. Never repeat the password back.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Connected the calendar account \"{}\"", data.pointer("/account/name").and_then(|v| v.as_str()).unwrap_or(""))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let get = |k: &str| req.params.param_str(k).unwrap_or_default();
        let acc = caldav::add_account(
            db,
            req.user_id,
            &caldav::NewAccount {
                name: &get("name"),
                url: &req.params.param_str("url").or_else(|| req.params.param_str("server")).unwrap_or_default(),
                username: &req.params.param_str("username").or_else(|| req.params.param_str("user")).unwrap_or_default(),
                password: &get("password"),
                sync_minutes: req.params.param_u32("sync_minutes").map(|m| m as i64),
            },
        )?;
        match caldav::sync_account(db, req.user_id, &acc.id).await {
            Ok(report) => {
                let acc = caldav::get_account(db, req.user_id, &acc.id)?;
                Ok(ActionOutcome::ok("calendar_account_add", json!({ "account": acc.to_json(), "sync": report.to_json() })))
            }
            Err(e) => {
                let _ = caldav::remove_account(db, req.user_id, &acc.id);
                Ok(ActionOutcome::error("calendar_account_add", format!("could not connect: {e}")))
            }
        }
    }
}

pub struct CalendarAccountUpdate;

#[async_trait]
impl Tool for CalendarAccountUpdate {
    fn name(&self) -> &str { "calendar_account_update" }
    fn aliases(&self) -> &[&str] { &["update_caldav", "caldav_update"] }
    fn step_label(&self) -> &str { "Updating the calendar account…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_account_update`: Change a CalDAV account. params: `{ account (id or name), name?, password?, sync_minutes? }`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Updated the calendar account \"{}\"", s(data, "name"))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let key = req.params.param_str("account_id").or_else(|| req.params.param_str("account")).unwrap_or_default();
        let acc = caldav::update_account(
            ctx.db(),
            req.user_id,
            &key,
            req.params.param_str("name").as_deref(),
            req.params.param_str("password").as_deref(),
            req.params.param_u32("sync_minutes").map(|m| m as i64),
        )?;
        Ok(ActionOutcome::ok("calendar_account_update", acc.to_json()))
    }
}

pub struct CalendarAccountRemove;

#[async_trait]
impl Tool for CalendarAccountRemove {
    fn name(&self) -> &str { "calendar_account_remove" }
    fn aliases(&self) -> &[&str] { &["remove_caldav", "caldav_remove", "disconnect_calendar_account"] }
    fn step_label(&self) -> &str { "Removing the calendar account…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_account_remove`: Disconnect a CalDAV account; its calendars leave this device (the server keeps them). params: `{ account, confirm: true }`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Removed the calendar account \"{}\"", s(data, "name"))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let key = req.params.param_str("account_id").or_else(|| req.params.param_str("account")).unwrap_or_default();
        let acc = caldav::get_account(ctx.db(), req.user_id, &key)?;
        if let Some(refusal) = needs_confirm(&req, "calendar_account_remove", "removing a calendar account") {
            return Ok(refusal);
        }
        let acc = caldav::remove_account(ctx.db(), req.user_id, &acc.id)?;
        Ok(ActionOutcome::ok("calendar_account_remove", json!({ "account_id": acc.id, "name": acc.name })))
    }
}

pub struct CalendarSync;

#[async_trait]
impl Tool for CalendarSync {
    fn name(&self) -> &str { "calendar_sync" }
    fn aliases(&self) -> &[&str] { &["sync_calendar", "caldav_sync"] }
    fn step_label(&self) -> &str { "Syncing calendars…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `calendar_sync`: Sync CalDAV accounts now (they also sync on their own every `sync_minutes`). params: `{ account? }` (default: every account). Returns per account `pushed`, `pulled`, `removed` and `errors`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Synced {} calendar accounts", data.get("count").and_then(|v| v.as_u64()).unwrap_or(1))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        match req.params.param_str("account_id").or_else(|| req.params.param_str("account")) {
            Some(key) => {
                let acc = caldav::get_account(db, req.user_id, &key)?;
                let report = caldav::sync_account(db, req.user_id, &acc.id).await?;
                Ok(ActionOutcome::ok("calendar_sync", json!({ "accounts": [{ "account_id": acc.id, "name": acc.name, "result": report.to_json() }], "count": 1 })))
            }
            None => {
                let v = routes::sync_user(db, req.user_id).await?;
                if v["count"].as_u64() == Some(0) {
                    return Ok(ActionOutcome::error("calendar_sync", "no CalDAV account is connected; add one with calendar_account_add"));
                }
                Ok(ActionOutcome::ok("calendar_sync", v))
            }
        }
    }
}

/// Every tool, in registration order.
pub fn all() -> Vec<std::sync::Arc<dyn Tool>> {
    use std::sync::Arc;
    vec![
        Arc::new(CalendarCreate),
        Arc::new(CalendarList),
        Arc::new(CalendarGet),
        Arc::new(CalendarUpdate),
        Arc::new(CalendarDelete),
        Arc::new(CalendarCalendars),
        Arc::new(CalendarCalendarCreate),
        Arc::new(CalendarCalendarUpdate),
        Arc::new(CalendarCalendarDelete),
        Arc::new(CalendarImport),
        Arc::new(CalendarExport),
        Arc::new(CalendarAccountAdd),
        Arc::new(CalendarAccountUpdate),
        Arc::new(CalendarAccountRemove),
        Arc::new(CalendarSync),
    ]
}
