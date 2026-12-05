//! Contacts agent tools: the same operations as the window (search, read,
//! create, update, delete, groups, favourites, photos, duplicates, vCard
//! import/export, birthdays, CardDAV sync, settings).

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::model::Contact;
use crate::{birthdays, carddav, dupes, home, ops, store, vcard};

/// The contact a tool names: `contact_id`, or a name to look up.
fn contact_ref(req: &ToolRequest<'_>) -> Result<String, AppError> {
    ["contact_id", "id", "contact", "name"].iter()
        .find_map(|k| req.params.param_str(k))
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| AppError::BadRequest("contact_id required".into()))
}

fn id_list(req: &ToolRequest<'_>, key: &str) -> Vec<String> {
    match req.params.get(key) {
        Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
        Some(Value::String(s)) => s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect(),
        _ => Vec::new(),
    }
}

/// The row the model sees for a contact in a list.
fn brief(c: &Contact) -> Value {
    let mut v = json!({ "contact_id": c.id, "name": c.display_name() });
    let o = v.as_object_mut().unwrap();
    if !c.emails.is_empty() { o.insert("emails".into(), json!(c.emails)); }
    if !c.phones.is_empty() { o.insert("phones".into(), json!(c.phones)); }
    if !c.company.is_empty() { o.insert("company".into(), json!(c.company)); }
    if !c.nickname.is_empty() { o.insert("nickname".into(), json!(c.nickname)); }
    if !c.groups.is_empty() { o.insert("groups".into(), json!(c.groups)); }
    if !c.birthday.is_empty() { o.insert("birthday".into(), json!(c.birthday)); }
    if c.favorite { o.insert("favorite".into(), json!(true)); }
    v
}

fn s(data: &Value, k: &str) -> String {
    data.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string()
}

const FIELDS_DOC: &str = "fields: `given_name`, `family_name`, `middle_name`, `prefix`, `suffix`, `nickname`, `name` (a full name, split into given/family), `company`, `department`, `title`, `birthday` (\"YYYY-MM-DD\" or \"--MM-DD\" without year), `notes`, `favorite` (bool), `emails`/`phones`/`urls` (arrays of `{label, value}` or plain strings; label home|work|mobile|other or any text), `addresses` (array of `{label, street, city, region, postal_code, country}`), `groups` (array of names)";

/* ── contacts_search ──────────────────────────────────────────── */

pub struct ContactsSearch;

#[async_trait]
impl Tool for ContactsSearch {
    fn name(&self) -> &str { "contacts_search" }
    fn aliases(&self) -> &[&str] { &["find_contact", "search_contacts", "lookup_contact"] }
    fn step_label(&self) -> &str { "Looking up contacts…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `contacts_search` — Find contacts by name, nickname, email, phone, company, city or group (accent- and case-insensitive; every word must match). params: `{ query?: string, group?: string, favorites?: bool, limit?: number = 10 }`. Returns `contacts` with `contact_id`, `name`, `emails`, `phones`, `company`… Use it to get someone's email or phone before writing or calling them.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Found {} contact(s)", data.get("count").and_then(|v| v.as_u64()).unwrap_or(0))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let query = ["query", "q", "name", "text"].iter().find_map(|k| req.params.param_str(k)).unwrap_or_default();
        let limit = req.params.param_u32("limit").unwrap_or(10).clamp(1, 100) as usize;
        let mut found = store::search(db, req.user_id, &query, 2000)?;
        if let Some(g) = req.params.param_str("group").filter(|g| !g.trim().is_empty()) {
            let gf = crate::text::fold(g.trim());
            found.retain(|c| c.groups.iter().any(|x| crate::text::fold(x) == gf));
        }
        if req.params.param_bool("favorites").unwrap_or(false) {
            found.retain(|c| c.favorite);
        }
        let total = found.len();
        let rows: Vec<Value> = found.iter().take(limit).map(brief).collect();
        Ok(ActionOutcome::ok("contacts_search", json!({ "query": query, "contacts": rows, "count": rows.len(), "total": total })))
    }
}

/* ── contacts_get ─────────────────────────────────────────────── */

pub struct ContactsGet;

#[async_trait]
impl Tool for ContactsGet {
    fn name(&self) -> &str { "contacts_get" }
    fn aliases(&self) -> &[&str] { &["get_contact", "show_contact", "open_contact"] }
    fn step_label(&self) -> &str { "Reading contact…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `contacts_get` — Every detail of one contact (and opens it in the Contacts window). params: `{ contact_id: string }` (or a `name` that matches one contact).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String { format!("Read contact {}", s(data, "display_name")) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let c = store::resolve(ctx.db(), req.user_id, &contact_ref(&req)?)?;
        Ok(ActionOutcome::ok("contacts_get", c.to_tool_json()))
    }
}

/* ── contacts_create ──────────────────────────────────────────── */

pub struct ContactsCreate;

#[async_trait]
impl Tool for ContactsCreate {
    fn name(&self) -> &str { "contacts_create" }
    fn aliases(&self) -> &[&str] { &["add_contact", "create_contact", "new_contact", "save_contact"] }
    fn step_label(&self) -> &str { "Saving contact…" }
    fn doc_fragment(&self) -> Option<&str> {
        static DOC: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        Some(DOC.get_or_init(|| format!(
            "- `contacts_create` — Add a contact. params: any of the contact {FIELDS_DOC}; `account?` (a CardDAV account id or label to save it there); `photo_path?` (an image in the user's home). Needs at least a name, company, email or phone. Returns the new contact with its `contact_id`."
        )))
    }
    fn humanize(&self, _r: &str, data: &Value) -> String { format!("Saved contact {}", s(data, "display_name")) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let mut params = req.params.clone();
        if let Some(a) = req.params.param_str("account") { params["account_id"] = json!(a); }
        let mut c = ops::create(db, req.user_id, &params)?;
        if let Some(p) = req.params.param_str("photo_path").filter(|p| !p.trim().is_empty()) {
            let bytes = home::read(&home::home_for(req.user_id, req.os_home), &p, crate::photo::MAX_INPUT as u64)?;
            c = ops::set_photo(db, req.user_id, &c.id, Some(bytes))?;
        }
        Ok(ActionOutcome::ok("contacts_create", c.to_tool_json()))
    }
}

/* ── contacts_update ──────────────────────────────────────────── */

pub struct ContactsUpdate;

#[async_trait]
impl Tool for ContactsUpdate {
    fn name(&self) -> &str { "contacts_update" }
    fn aliases(&self) -> &[&str] { &["update_contact", "edit_contact"] }
    fn step_label(&self) -> &str { "Updating contact…" }
    fn doc_fragment(&self) -> Option<&str> {
        static DOC: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        Some(DOC.get_or_init(|| format!(
            "- `contacts_update` — Change a contact; only the fields you pass change, and a list you pass replaces the stored list. params: `{{ contact_id: string, ... }}` with the contact {FIELDS_DOC}; `add_emails`/`add_phones`/`add_groups` append instead of replacing; `favorite: true|false` stars or unstars; `photo_path` sets the photo from an image in the user's home, `remove_photo: true` clears it; `account` moves it to a CardDAV account (\"\" = this device only). Returns the updated contact."
        )))
    }
    fn humanize(&self, _r: &str, data: &Value) -> String { format!("Updated contact {}", s(data, "display_name")) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let target = store::resolve(db, req.user_id, &contact_ref(&req)?)?;
        let mut params = req.params.clone();
        if let Some(obj) = params.as_object_mut() {
            // `name` names the target here unless it differs from it.
            if obj.get("contact_id").is_none() && obj.get("id").is_none() { obj.remove("name"); }
            if let Some(a) = obj.remove("account") { obj.insert("account_id".into(), a); }
        }
        let mut c = ops::update(db, req.user_id, &target.id, &params)?;
        if let Some(p) = req.params.param_str("photo_path").filter(|p| !p.trim().is_empty()) {
            let bytes = home::read(&home::home_for(req.user_id, req.os_home), &p, crate::photo::MAX_INPUT as u64)?;
            c = ops::set_photo(db, req.user_id, &c.id, Some(bytes))?;
        } else if req.params.param_bool("remove_photo").unwrap_or(false) {
            c = ops::set_photo(db, req.user_id, &c.id, None)?;
        }
        Ok(ActionOutcome::ok("contacts_update", c.to_tool_json()))
    }
}

/* ── contacts_delete ──────────────────────────────────────────── */

pub struct ContactsDelete;

#[async_trait]
impl Tool for ContactsDelete {
    fn name(&self) -> &str { "contacts_delete" }
    fn aliases(&self) -> &[&str] { &["delete_contact", "remove_contact"] }
    fn step_label(&self) -> &str { "Deleting contact…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `contacts_delete` — Permanently delete contacts (only when the user asks; needs `confirm: true`). params: `{ contact_id?: string, contact_ids?: string[], confirm: true }`. A synced contact is deleted on its CardDAV server too.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Deleted {} contact(s)", data.get("deleted").and_then(|v| v.as_u64()).unwrap_or(0))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        if !req.params.param_bool("confirm").unwrap_or(false) {
            return Err(AppError::BadRequest("deleting needs confirm: true (ask the user first)".into()));
        }
        let db = ctx.db();
        let mut ids = id_list(&req, "contact_ids");
        if ids.is_empty() { ids.push(store::resolve(db, req.user_id, &contact_ref(&req)?)?.id); }
        let mut names = Vec::new();
        for id in &ids {
            let c = store::resolve(db, req.user_id, id)?;
            if store::delete(db, req.user_id, &c.id)? { names.push(c.display_name()); }
        }
        Ok(ActionOutcome::ok("contacts_delete", json!({ "deleted": names.len(), "names": names })))
    }
}

/* ── contacts_import ──────────────────────────────────────────── */

pub struct ContactsImport;

#[async_trait]
impl Tool for ContactsImport {
    fn name(&self) -> &str { "contacts_import" }
    fn aliases(&self) -> &[&str] { &["import_contacts", "import_vcard"] }
    fn step_label(&self) -> &str { "Importing contacts…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `contacts_import` — Import vCards (.vcf, versions 2.1, 3.0, 4.0). params: `{ path?: string, vcf?: string, account?: string }`: `path` is a .vcf file in the user's home (e.g. \"Downloads/contacts.vcf\"), or pass the vCard text as `vcf`. A card whose UID already exists updates that contact. Returns `created`, `updated`, `skipped`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Imported {} contact(s)", data.get("count").and_then(|v| v.as_u64()).unwrap_or(0))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let text = match req.params.param_str("vcf").filter(|v| !v.trim().is_empty()) {
            Some(t) => t,
            None => {
                let p = req.params.param_str("path").or_else(|| req.params.param_str("file"))
                    .ok_or_else(|| AppError::BadRequest("path or vcf required".into()))?;
                let bytes = home::read(&home::home_for(req.user_id, req.os_home), &p, 64 * 1024 * 1024)?;
                String::from_utf8_lossy(&bytes).into_owned()
            }
        };
        let account = req.params.param_str("account");
        let rep = ops::import(ctx.db(), req.user_id, &text, account.as_deref())?;
        let mut data = rep.to_json();
        if let Some(o) = data.as_object_mut() {
            if let Some(Value::Array(ids)) = o.get_mut("contact_ids") { ids.truncate(50); }
        }
        Ok(ActionOutcome::ok("contacts_import", data))
    }
}

/* ── contacts_export ──────────────────────────────────────────── */

pub struct ContactsExport;

#[async_trait]
impl Tool for ContactsExport {
    fn name(&self) -> &str { "contacts_export" }
    fn aliases(&self) -> &[&str] { &["export_contacts", "export_vcard"] }
    fn step_label(&self) -> &str { "Exporting contacts…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `contacts_export` — Save contacts as a .vcf file in the user's home. params: `{ contact_ids?: string[], query?: string, group?: string, version?: \"3.0\"|\"4.0\" = \"3.0\", path?: string }`: the ids given, else the contacts matching `query`, else a `group`, else everyone. `path` defaults to \"Documents/<name>.vcf\" (never overwrites). Returns the saved `path` (home-relative, usable as a `mail_send` attachment) and `count`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Exported {} contact(s) to {}", data.get("count").and_then(|v| v.as_u64()).unwrap_or(0), s(data, "path"))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let mut ids = id_list(&req, "contact_ids");
        if let Some(one) = req.params.param_str("contact_id") { ids.push(one); }
        let contacts = if !ids.is_empty() {
            let mut out = Vec::new();
            for id in &ids { out.push(store::resolve(db, req.user_id, id)?); }
            out
        } else if let Some(q) = req.params.param_str("query").filter(|q| !q.trim().is_empty()) {
            store::search(db, req.user_id, &q, 100_000)?
        } else {
            ops::select(db, req.user_id, &[], req.params.param_str("group").as_deref())?
        };
        if contacts.is_empty() {
            return Err(AppError::NotFound("no contacts to export".into()));
        }
        let version = vcard::Version::parse(&req.params.param_str("version").unwrap_or_default());
        let text = ops::export(db, req.user_id, &contacts, version)?;
        let path = req.params.param_str("path").filter(|p| !p.trim().is_empty())
            .map(|p| if p.to_lowercase().ends_with(".vcf") { p } else { format!("{}/{}", p.trim_end_matches('/'), ops::export_filename(&contacts)) })
            .unwrap_or_else(|| format!("Documents/{}", ops::export_filename(&contacts)));
        let saved = home::write(&home::home_for(req.user_id, req.os_home), &path, text.as_bytes())?;
        Ok(ActionOutcome::ok("contacts_export", json!({ "path": saved, "count": contacts.len(), "version": if version == vcard::Version::V4 { "4.0" } else { "3.0" } })))
    }
}

/* ── contacts_birthdays ───────────────────────────────────────── */

pub struct ContactsBirthdays;

#[async_trait]
impl Tool for ContactsBirthdays {
    fn name(&self) -> &str { "contacts_birthdays" }
    fn aliases(&self) -> &[&str] { &["birthdays", "upcoming_birthdays"] }
    fn step_label(&self) -> &str { "Checking birthdays…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `contacts_birthdays` — Contacts' birthdays in a date range, in date order. params: `{ from?: \"YYYY-MM-DD\"|\"today\" = today, to?: \"YYYY-MM-DD\", days?: number = 30 }` (`to` wins over `days`; two years at most). Each row: `contact_id`, `name`, `date` (the day it falls on), `birthday`, `age` (the age reached, when the year is known).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Found {} birthday(s)", data.get("count").and_then(|v| v.as_u64()).unwrap_or(0))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let today = chrono::Local::now().date_naive();
        let from = birthdays::parse_day(&req.params.param_str("from").unwrap_or_default(), today).map_err(AppError::BadRequest)?;
        let to = match req.params.param_str("to").filter(|t| !t.trim().is_empty()) {
            Some(t) => birthdays::parse_day(&t, today).map_err(AppError::BadRequest)?,
            None => from + chrono::Duration::days(req.params.param_u32("days").unwrap_or(30).min(731) as i64),
        };
        let mut rows = ops::birthdays_between(ctx.db(), req.user_id, from, to)?;
        for r in rows.iter_mut() { if let Some(o) = r.as_object_mut() { o.remove("photo_url"); } }
        Ok(ActionOutcome::ok("contacts_birthdays", json!({
            "from": from.format("%Y-%m-%d").to_string(), "to": to.format("%Y-%m-%d").to_string(),
            "birthdays": rows, "count": rows.len(),
        })))
    }
}

/* ── contacts_groups ──────────────────────────────────────────── */

pub struct ContactsGroups;

#[async_trait]
impl Tool for ContactsGroups {
    fn name(&self) -> &str { "contacts_groups" }
    fn aliases(&self) -> &[&str] { &["contact_groups", "contacts_labels"] }
    fn step_label(&self) -> &str { "Organizing groups…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `contacts_groups` — Groups (labels) of contacts. params: `{ action?: \"list\"|\"add\"|\"remove\"|\"rename\"|\"delete\" = \"list\", group?: string, to?: string, contact_ids?: string[] }`: `add`/`remove` put contacts in or take them out of `group`; `rename` renames `group` to `to`; `delete` removes the group from everyone (contacts stay). Returns `groups` with member counts.")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let action = req.params.param_str("action").unwrap_or_else(|| "list".into()).to_lowercase();
        let group = req.params.param_str("group").or_else(|| req.params.param_str("name")).unwrap_or_default();
        let changed = match action.as_str() {
            "list" => 0,
            "add" | "remove" => {
                let mut ids = Vec::new();
                for id in id_list(&req, "contact_ids") { ids.push(store::resolve(db, req.user_id, &id)?.id); }
                if ids.is_empty() { return Err(AppError::BadRequest("contact_ids required".into())); }
                store::assign_group(db, req.user_id, &ids, &group, action == "add")?
            }
            "rename" => {
                let to = req.params.param_str("to").unwrap_or_default();
                if to.trim().is_empty() { return Err(AppError::BadRequest("to required".into())); }
                store::rename_group(db, req.user_id, &group, &to)?
            }
            "delete" => store::rename_group(db, req.user_id, &group, "")?,
            other => return Err(AppError::BadRequest(format!("unknown action \"{other}\""))),
        };
        let groups: Vec<Value> = store::groups(db, req.user_id)?.into_iter().map(|(n, c)| json!({ "name": n, "count": c })).collect();
        Ok(ActionOutcome::ok("contacts_groups", json!({ "action": action, "changed": changed, "groups": groups })))
    }
}

/* ── contacts_duplicates / contacts_merge ─────────────────────── */

pub struct ContactsDuplicates;

#[async_trait]
impl Tool for ContactsDuplicates {
    fn name(&self) -> &str { "contacts_duplicates" }
    fn aliases(&self) -> &[&str] { &["find_duplicate_contacts"] }
    fn step_label(&self) -> &str { "Looking for duplicates…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `contacts_duplicates` — Groups of contacts that look like the same person (same email, phone or full name). params: `{}`. Returns `groups`, each with a `reason` and its `contacts`; merge one with `contacts_merge` after the user agrees.")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let mut groups = dupes::suggestions(&store::list(ctx.db(), req.user_id)?);
        let total = groups.len();
        groups.truncate(30);
        for g in groups.iter_mut() {
            if let Some(Value::Array(cs)) = g.get_mut("contacts") {
                for c in cs.iter_mut() { if let Some(o) = c.as_object_mut() { o.remove("photo_url"); } }
            }
        }
        Ok(ActionOutcome::ok("contacts_duplicates", json!({ "groups": groups, "count": total })))
    }
}

pub struct ContactsMerge;

#[async_trait]
impl Tool for ContactsMerge {
    fn name(&self) -> &str { "contacts_merge" }
    fn aliases(&self) -> &[&str] { &["merge_contacts"] }
    fn step_label(&self) -> &str { "Merging contacts…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `contacts_merge` — Merge duplicates into one contact: the first id is kept and gets the others' missing fields, emails, phones, addresses and groups; the others are deleted. params: `{ contact_ids: string[] }` (two or more). Returns the merged contact.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String { format!("Merged into {}", s(data, "display_name")) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let mut ids = Vec::new();
        for id in id_list(&req, "contact_ids") { ids.push(store::resolve(db, req.user_id, &id)?.id); }
        Ok(ActionOutcome::ok("contacts_merge", ops::merge(db, req.user_id, &ids)?.to_tool_json()))
    }
}

/* ── contacts_sync ────────────────────────────────────────────── */

pub struct ContactsSync;

#[async_trait]
impl Tool for ContactsSync {
    fn name(&self) -> &str { "contacts_sync" }
    fn aliases(&self) -> &[&str] { &["sync_contacts", "carddav_sync"] }
    fn step_label(&self) -> &str { "Syncing contacts…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `contacts_sync` — Sync the CardDAV accounts (two-way) and list them. params: `{ account?: string }` (an id or label; default every account). Accounts are added in the Contacts window (their passwords never go through the chat). Returns `accounts` with what each sync did.")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let accounts = match req.params.param_str("account").filter(|a| !a.trim().is_empty()) {
            Some(a) => vec![carddav::account(db, req.user_id, &a)?],
            None => carddav::accounts(db, req.user_id)?,
        };
        let mut out = Vec::new();
        for a in &accounts {
            let r = carddav::sync(db, req.user_id, a).await;
            let mut row = carddav::account(db, req.user_id, &a.id)?.to_json(db, req.user_id);
            row["sync"] = r.map(|r| r.to_json()).unwrap_or_else(|e| json!({ "error": e.to_string() }));
            if let Some(o) = row.as_object_mut() { o.remove("url"); o.remove("addressbook_url"); }
            out.push(row);
        }
        Ok(ActionOutcome::ok("contacts_sync", json!({ "accounts": out, "count": out.len() })))
    }
}

/* ── contacts_settings ────────────────────────────────────────── */

pub struct ContactsSettings;

#[async_trait]
impl Tool for ContactsSettings {
    fn name(&self) -> &str { "contacts_settings" }
    fn step_label(&self) -> &str { "Updating contacts settings…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `contacts_settings` — Read or change the Contacts preferences. params: `{ birthday_reminders?: bool, sort_order?: \"family\"|\"given\" }` (`birthday_reminders`: a notification on the day of a contact's birthday; `sort_order`: list by family or given name). Returns the settings.")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let mut st = store::settings(db, req.user_id)?;
        if let Some(b) = req.params.param_bool("birthday_reminders") { st.birthday_reminders = b; }
        if let Some(o) = req.params.param_str("sort_order") { st.sort_order = o; }
        store::save_settings(db, req.user_id, &st)?;
        Ok(ActionOutcome::ok("contacts_settings", store::settings_json(&store::settings(db, req.user_id)?)))
    }
}

pub fn all() -> Vec<std::sync::Arc<dyn Tool>> {
    use std::sync::Arc;
    vec![
        Arc::new(ContactsSearch), Arc::new(ContactsGet), Arc::new(ContactsCreate), Arc::new(ContactsUpdate),
        Arc::new(ContactsDelete), Arc::new(ContactsImport), Arc::new(ContactsExport), Arc::new(ContactsBirthdays),
        Arc::new(ContactsGroups), Arc::new(ContactsDuplicates), Arc::new(ContactsMerge), Arc::new(ContactsSync),
        Arc::new(ContactsSettings),
    ]
}
