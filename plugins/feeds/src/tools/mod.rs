//! Feeds agent tools: everything the window does, for the assistant. Each
//! tool wraps [`crate::store`] / [`crate::service`], the code the routes use.
//! Text returned to the model stays English.

use std::path::{Component, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest, UiText};

use crate::html;
use crate::service::{self, Subscribed};
use crate::store::{self, FeedPatch, ItemQuery, Mark, SettingsPatch};

/// Every tool, in registration order.
pub fn all() -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(FeedsList),
        Arc::new(FeedsSubscribe),
        Arc::new(FeedsUnsubscribe),
        Arc::new(FeedsUpdate),
        Arc::new(FeedsFolders),
        Arc::new(FeedsItems),
        Arc::new(FeedsRead),
        Arc::new(FeedsMark),
        Arc::new(FeedsRefresh),
        Arc::new(FeedsSuggest),
        Arc::new(FeedsOpml),
        Arc::new(FeedsSettings),
        Arc::new(PodcastsPlay),
        Arc::new(PodcastsControl),
        Arc::new(PodcastsQueue),
        Arc::new(PodcastsDownload),
    ]
}

fn first_str(p: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| p.param_str(k)).filter(|s| !s.trim().is_empty())
}

fn ui(key: &str, text: &str) -> Option<UiText> {
    Some(UiText::keyed(key, text))
}

fn ids_param(p: &Value) -> Vec<String> {
    match p.get("item_ids").or_else(|| p.get("ids")) {
        Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
        Some(Value::String(s)) => s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect(),
        _ => first_str(p, &["item_id", "id"]).into_iter().collect(),
    }
}

fn feed_brief(f: &store::Feed, unread: i64) -> Value {
    json!({
        "feed_id": f.id,
        "title": f.display_title(),
        "url": f.url,
        "site_url": f.site_url,
        "kind": f.kind,
        "unread": unread,
        "notify": f.notify,
        "full_text": f.full_text,
        "error": if f.error.is_empty() { Value::Null } else { json!(f.error) },
    })
}

fn item_brief(i: &store::Item) -> Value {
    let mut v = json!({
        "item_id": i.id,
        "feed": i.feed_title,
        "title": i.title,
        "url": i.url,
        "published": i.published_at.as_deref().unwrap_or(&i.sort_at),
        "excerpt": i.excerpt(280),
        "read": i.read,
        "starred": i.starred,
    });
    if i.is_media() {
        v["episode"] = json!({
            "duration_s": i.duration,
            "position_s": i.position.round(),
            "played": i.played,
            "downloaded": i.download_state == "done",
            "queued": i.queue_pos.is_some(),
        });
    }
    v
}

/// The item named by the call: `item_id`, or a title search.
fn target_item(ctx: &PluginCtx, uid: &str, p: &Value) -> Result<store::Item, AppError> {
    if let Some(id) = first_str(p, &["item_id", "id"]) {
        if let Ok(it) = store::item(ctx.db(), uid, &id) {
            return Ok(it);
        }
    }
    let Some(q) = first_str(p, &["title", "query", "q", "item"]) else {
        // No id or title: the article open in the Feeds window ("this article").
        return crate::service::last_opened(uid)
            .and_then(|id| store::item(ctx.db(), uid, &id).ok())
            .ok_or_else(|| AppError::BadRequest("item_id required (from feeds_items); no article is open in the Feeds window".into()));
    };
    store::items(ctx.db(), uid, &ItemQuery { q: Some(q.clone()), limit: 1, ..Default::default() })?
        .into_iter()
        .next()
        .ok_or_else(|| AppError::NotFound(format!("no article matches \"{q}\"")))
}

/* ── feeds_list ─────────────────────────────────────────────── */

pub struct FeedsList;

#[async_trait]
impl Tool for FeedsList {
    fn name(&self) -> &str { "feeds_list" }
    fn aliases(&self) -> &[&str] { &["list_feeds", "feeds_subscriptions", "my_feeds", "podcasts_list"] }
    fn step_label(&self) -> &str { "Listing your feeds…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.list", "Listing your feeds…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `feeds_list` — The user's subscriptions (news feeds and podcasts) with unread counts, grouped by folder, plus totals. params: `{}`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        format!("{} feeds, {} unread", d["feeds"].as_array().map(|a| a.len()).unwrap_or(0), d["unread"])
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let counts = store::feed_counts(db, req.user_id)?;
        let folders = store::folders(db, req.user_id)?;
        let feeds: Vec<Value> = store::feeds(db, req.user_id)?
            .iter()
            .map(|f| {
                let mut v = feed_brief(f, counts.get(&f.id).map(|c| c.0).unwrap_or(0));
                v["folder"] = json!(f.folder_id.as_ref().and_then(|id| folders.iter().find(|x| &x.id == id)).map(|x| x.name.clone()));
                v
            })
            .collect();
        let totals = store::view_counts(db, req.user_id)?;
        Ok(ActionOutcome::ok("feeds_list", json!({
            "feeds": feeds,
            "folders": folders.iter().map(|f| f.name.clone()).collect::<Vec<_>>(),
            "unread": totals["unread"],
            "starred": totals["starred"],
            "queue": totals["queue"],
        })))
    }
}

/* ── feeds_subscribe ────────────────────────────────────────── */

pub struct FeedsSubscribe;

#[async_trait]
impl Tool for FeedsSubscribe {
    fn name(&self) -> &str { "feeds_subscribe" }
    fn aliases(&self) -> &[&str] { &["feeds_add", "subscribe_feed", "add_feed", "podcasts_subscribe", "add_podcast"] }
    fn step_label(&self) -> &str { "Subscribing…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.subscribe", "Subscribing…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `feeds_subscribe` — Subscribe to a news feed or podcast. params: `{ url: string, folder?: string, title?: string }`. `url` may be the feed itself or a website (its feed is discovered). When a site offers several feeds the result lists `choices`; call again with the chosen url.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        match d.get("title").and_then(|t| t.as_str()) {
            Some(t) => format!("Subscribed to {t}"),
            None => "Several feeds found".into(),
        }
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let url = first_str(p, &["url", "feed", "site", "address"]).ok_or_else(|| AppError::BadRequest("url required".into()))?;
        let folder = first_str(p, &["folder", "category"]);
        let db = ctx.db();
        match service::subscribe(db, req.user_id, &url, folder.as_deref(), first_str(p, &["title", "name"]), false).await? {
            Subscribed::Feed { feed, existed } => {
                let unread = store::feed_counts(db, req.user_id)?.get(&feed.id).map(|c| c.0).unwrap_or(0);
                let mut v = feed_brief(&feed, unread);
                v["already_subscribed"] = json!(existed);
                Ok(ActionOutcome::ok("feeds_subscribe", v))
            }
            Subscribed::Choices(list) => Ok(ActionOutcome::ok(
                "feeds_subscribe",
                json!({ "choices": list.iter().map(|c| json!({ "url": c.url, "title": c.title })).collect::<Vec<_>>(),
                        "note": "The site offers several feeds: ask the user or pick one and call feeds_subscribe with its url." }),
            )),
        }
    }
}

/* ── feeds_unsubscribe ──────────────────────────────────────── */

pub struct FeedsUnsubscribe;

#[async_trait]
impl Tool for FeedsUnsubscribe {
    fn name(&self) -> &str { "feeds_unsubscribe" }
    fn aliases(&self) -> &[&str] { &["feeds_remove", "unsubscribe_feed", "remove_feed", "podcasts_unsubscribe"] }
    fn step_label(&self) -> &str { "Unsubscribing…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.unsubscribe", "Unsubscribing…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `feeds_unsubscribe` — Remove a subscription and its items (downloaded episodes are deleted). params: `{ feed: string }` (feed_id, title or url).")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Unsubscribed from {}", d["title"].as_str().unwrap_or("the feed")) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let key = first_str(req.params, &["feed", "feed_id", "title", "url", "name"]).ok_or_else(|| AppError::BadRequest("feed required".into()))?;
        let db = ctx.db();
        let f = store::resolve_feed(db, req.user_id, &key)?;
        let files = store::delete_feed(db, req.user_id, &f.id)?;
        for path in &files {
            let _ = tokio::fs::remove_file(path).await;
        }
        Ok(ActionOutcome::ok("feeds_unsubscribe", json!({ "feed_id": f.id, "title": f.display_title(), "removed_downloads": files.len() })))
    }
}

/* ── feeds_update ───────────────────────────────────────────── */

pub struct FeedsUpdate;

#[async_trait]
impl Tool for FeedsUpdate {
    fn name(&self) -> &str { "feeds_update" }
    fn aliases(&self) -> &[&str] { &["feeds_edit", "feeds_move", "feeds_notify", "feed_settings"] }
    fn step_label(&self) -> &str { "Updating the feed…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.update", "Updating the feed…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `feeds_update` — Change one subscription. params: `{ feed: string, title?: string, folder?: string (\"\" = no folder; created if new), notify?: boolean (notification for new items), full_text?: boolean (download the full article for truncated feeds), keep_days?: number, keep_items?: number (0 = default) }`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Updated {}", d["title"].as_str().unwrap_or("the feed")) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let key = first_str(p, &["feed", "feed_id", "url"]).ok_or_else(|| AppError::BadRequest("feed required".into()))?;
        let db = ctx.db();
        let f = store::resolve_feed(db, req.user_id, &key)?;
        let folder_id = match p.get("folder").and_then(|v| v.as_str()) {
            Some(name) if name.trim().is_empty() => Some(None),
            Some(name) => Some(store::folder_named(db, req.user_id, name)?.map(|x| x.id)),
            None => None,
        };
        let patch = FeedPatch {
            title: p.get("title").and_then(|v| v.as_str()).map(str::to_string),
            folder_id,
            notify: p.param_bool("notify"),
            full_text: p.param_bool("full_text"),
            keep_days: p.param_f64("keep_days").map(|x| x as i64),
            keep_items: p.param_f64("keep_items").map(|x| x as i64),
            url: None,
        };
        let f = store::update_feed(db, req.user_id, &f.id, &patch)?;
        let unread = store::feed_counts(db, req.user_id)?.get(&f.id).map(|c| c.0).unwrap_or(0);
        Ok(ActionOutcome::ok("feeds_update", feed_brief(&f, unread)))
    }
}

/* ── feeds_folders ──────────────────────────────────────────── */

pub struct FeedsFolders;

#[async_trait]
impl Tool for FeedsFolders {
    fn name(&self) -> &str { "feeds_folders" }
    fn aliases(&self) -> &[&str] { &["feeds_folder", "feeds_categories"] }
    fn step_label(&self) -> &str { "Organising folders…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.folders", "Organising folders…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `feeds_folders` — Manage folders. params: `{ op: \"list\"|\"create\"|\"rename\"|\"delete\", name?: string, new_name?: string }`. Deleting a folder moves its feeds to the top level.")
    }
    fn humanize(&self, _r: &str, _d: &Value) -> String { "Folders updated".into() }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let db = ctx.db();
        let op = p.param_str("op").unwrap_or_else(|| "list".into());
        let find = |name: &str| -> Result<store::Folder, AppError> {
            store::folders(db, req.user_id)?
                .into_iter()
                .find(|f| f.id == name || f.name.eq_ignore_ascii_case(name))
                .ok_or_else(|| AppError::NotFound(format!("no folder \"{name}\"")))
        };
        let name = first_str(p, &["name", "folder"]);
        match op.as_str() {
            "create" => {
                store::folder_named(db, req.user_id, name.as_deref().unwrap_or(""))?.ok_or_else(|| AppError::BadRequest("name required".into()))?;
            }
            "rename" => {
                let f = find(name.as_deref().unwrap_or(""))?;
                let new_name = first_str(p, &["new_name", "to"]).ok_or_else(|| AppError::BadRequest("new_name required".into()))?;
                store::rename_folder(db, req.user_id, &f.id, &new_name)?;
            }
            "delete" => {
                let f = find(name.as_deref().unwrap_or(""))?;
                store::delete_folder(db, req.user_id, &f.id)?;
            }
            "list" => {}
            other => return Err(AppError::BadRequest(format!("unknown op '{other}'"))),
        }
        let folders: Vec<String> = store::folders(db, req.user_id)?.into_iter().map(|f| f.name).collect();
        Ok(ActionOutcome::ok("feeds_folders", json!({ "op": op, "folders": folders })))
    }
}

/* ── feeds_items ────────────────────────────────────────────── */

pub struct FeedsItems;

#[async_trait]
impl Tool for FeedsItems {
    fn name(&self) -> &str { "feeds_items" }
    fn aliases(&self) -> &[&str] { &["feeds_unread", "feeds_search", "feeds_news", "news_list", "podcasts_episodes"] }
    fn step_label(&self) -> &str { "Reading your feeds…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.items", "Reading your feeds…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `feeds_items` — List articles and episodes, newest first. params: `{ filter?: \"unread\"|\"all\"|\"starred\"|\"podcasts\"|\"queue\"|\"downloads\" (default unread), feed?: string (id, title or url), folder?: string, query?: string (full-text search), since_hours?: number, limit?: number (default 20, max 100) }`. Returns `item_id`, title, feed, excerpt and episode state.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Found {} items", d["count"]) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let db = ctx.db();
        let query = first_str(p, &["query", "q", "search"]);
        let mut view = first_str(p, &["filter", "view"]).unwrap_or_else(|| if query.is_some() { "all".into() } else { "unread".into() });
        if view == "episodes" {
            view = "podcasts".into();
        }
        let feed_id = match first_str(p, &["feed", "feed_id"]) {
            Some(k) => Some(store::resolve_feed(db, req.user_id, &k)?.id),
            None => None,
        };
        let folder_id = match first_str(p, &["folder"]) {
            Some(n) => store::folders(db, req.user_id)?.into_iter().find(|f| f.name.eq_ignore_ascii_case(&n) || f.id == n).map(|f| f.id),
            None => None,
        };
        let since = p.param_f64("since_hours").map(|h| store::iso(chrono::Utc::now() - chrono::Duration::minutes((h * 60.0) as i64)));
        let limit = p.param_f64("limit").map(|l| l as i64).unwrap_or(20).clamp(1, 100);
        let list = store::items(db, req.user_id, &ItemQuery { view: view.clone(), feed_id, folder_id, q: query, limit, offset: 0, since, oldest_first: false })?;
        let counts = store::view_counts(db, req.user_id)?;
        Ok(ActionOutcome::ok("feeds_items", json!({
            "filter": view,
            "count": list.len(),
            "total_unread": counts["unread"],
            "items": list.iter().map(item_brief).collect::<Vec<_>>(),
        })))
    }
}

/* ── feeds_read ─────────────────────────────────────────────── */

pub struct FeedsRead;

#[async_trait]
impl Tool for FeedsRead {
    fn name(&self) -> &str { "feeds_read" }
    fn aliases(&self) -> &[&str] { &["feeds_article", "read_article", "feeds_open"] }
    fn step_label(&self) -> &str { "Reading the article…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.read", "Reading the article…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `feeds_read` — The text of one article (to summarise or answer about it); marks it read. params: `{ item_id?: string (omit for the article open in the Feeds window), full?: boolean (fetch the full article from the web page when the feed only has a teaser; done automatically for short items), max_chars?: number (default 12000), mark_read?: boolean (default true) }`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Read \"{}\"", d["title"].as_str().unwrap_or("article")) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let db = ctx.db();
        let mut it = target_item(ctx, req.user_id, p)?;
        let want_full = p.param_bool("full").unwrap_or(false);
        let mut note = None;
        if it.full_content.is_empty() && !it.url.is_empty() && (want_full || it.text().chars().count() < 600) {
            match service::extract_item(db, req.user_id, &it.id).await {
                Ok(x) => it = x,
                Err(e) => note = Some(format!("full text unavailable: {e}")),
            }
        }
        if p.param_bool("mark_read").unwrap_or(true) {
            store::mark(db, req.user_id, &[it.id.clone()], &Mark { read: Some(true), ..Default::default() })?;
        }
        let max = p.param_f64("max_chars").map(|m| m as usize).unwrap_or(12_000).clamp(500, 60_000);
        let text = it.text();
        let mut v = item_brief(&it);
        v["author"] = json!(it.author);
        v["text"] = json!(html::truncate(&text, max));
        v["truncated"] = json!(text.chars().count() > max);
        v["full_text"] = json!(!it.full_content.is_empty());
        if let Some(n) = note {
            v["note"] = json!(n);
        }
        Ok(ActionOutcome::ok("feeds_read", v))
    }
}

/* ── feeds_mark ─────────────────────────────────────────────── */

pub struct FeedsMark;

#[async_trait]
impl Tool for FeedsMark {
    fn name(&self) -> &str { "feeds_mark" }
    fn aliases(&self) -> &[&str] { &["feeds_mark_read", "feeds_star", "feeds_mark_all_read", "podcasts_mark_played"] }
    fn step_label(&self) -> &str { "Marking items…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.mark", "Marking items…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `feeds_mark` — Mark items. params: `{ item_ids?: string[], read?: boolean, starred?: boolean, played?: boolean }`, or mark everything read with `{ all: true, feed?: string, folder?: string, older_than_hours?: number }`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Marked {} items", d["changed"]) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let db = ctx.db();
        let changed = if p.param_bool("all").unwrap_or(false) {
            let feed_id = match first_str(p, &["feed", "feed_id"]) {
                Some(k) => Some(store::resolve_feed(db, req.user_id, &k)?.id),
                None => None,
            };
            let folder_id = match first_str(p, &["folder"]) {
                Some(n) => Some(
                    store::folders(db, req.user_id)?
                        .into_iter()
                        .find(|f| f.name.eq_ignore_ascii_case(&n) || f.id == n)
                        .map(|f| f.id)
                        .ok_or_else(|| AppError::NotFound(format!("no folder \"{n}\"")))?,
                ),
                None => None,
            };
            let before = p.param_f64("older_than_hours").map(|h| store::iso(chrono::Utc::now() - chrono::Duration::minutes((h * 60.0) as i64)));
            store::mark_all_read(db, req.user_id, feed_id.as_deref(), folder_id.as_deref(), before.as_deref())?
        } else {
            let ids = ids_param(p);
            if ids.is_empty() {
                return Err(AppError::BadRequest("item_ids required (or all: true)".into()));
            }
            let m = Mark { read: p.param_bool("read"), starred: p.param_bool("starred"), played: p.param_bool("played") };
            if m.read.is_none() && m.starred.is_none() && m.played.is_none() {
                return Err(AppError::BadRequest("say what to mark: read, starred or played".into()));
            }
            store::mark(db, req.user_id, &ids, &m)?
        };
        Ok(ActionOutcome::ok("feeds_mark", json!({ "changed": changed, "unread": store::view_counts(db, req.user_id)?["unread"] })))
    }
}

/* ── feeds_refresh ──────────────────────────────────────────── */

pub struct FeedsRefresh;

#[async_trait]
impl Tool for FeedsRefresh {
    fn name(&self) -> &str { "feeds_refresh" }
    fn aliases(&self) -> &[&str] { &["feeds_update_all", "refresh_feeds", "feeds_sync"] }
    fn step_label(&self) -> &str { "Checking for new items…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.refresh", "Checking for new items…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `feeds_refresh` — Check feeds for new items now (they also refresh by themselves in the background). params: `{ feed?: string }`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("{} new items", d["new_items"]) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let feed_id = match first_str(req.params, &["feed", "feed_id"]) {
            Some(k) => Some(store::resolve_feed(db, req.user_id, &k)?.id),
            None => None,
        };
        let r = service::refresh_now(db, req.user_id, feed_id.as_deref()).await?;
        Ok(ActionOutcome::ok("feeds_refresh", r))
    }
}

/* ── feeds_suggest ──────────────────────────────────────────── */

pub struct FeedsSuggest;

#[async_trait]
impl Tool for FeedsSuggest {
    fn name(&self) -> &str { "feeds_suggest" }
    fn aliases(&self) -> &[&str] { &["feeds_suggestions", "suggest_feeds"] }
    fn step_label(&self) -> &str { "Finding feeds to suggest…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.suggest", "Finding feeds to suggest…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `feeds_suggest` — Starter news sources and podcasts for a language (nothing is subscribed). params: `{ lang?: string (e.g. \"it\", default the conversation language) }`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("{} suggestions", d["suggestions"].as_array().map(|a| a.len()).unwrap_or(0)) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let lang = first_str(req.params, &["lang", "language"]).unwrap_or_else(|| if req.ctx.lang.is_empty() { "en".into() } else { req.ctx.lang.clone() });
        let feeds = store::feeds(ctx.db(), req.user_id)?;
        let list: Vec<Value> = crate::suggest::starters(&lang)
            .into_iter()
            .map(|mut s| {
                let url = s["url"].as_str().unwrap_or("").to_string();
                s["subscribed"] = json!(feeds.iter().any(|f| f.url == url));
                s
            })
            .collect();
        Ok(ActionOutcome::ok("feeds_suggest", json!({ "suggestions": list })))
    }
}

/* ── feeds_opml ─────────────────────────────────────────────── */

/// A path inside the user's home (relative paths start there).
fn home_path(uid: &str, os_home: Option<&str>, raw: &str) -> Result<PathBuf, AppError> {
    let home = service::home_for(uid, os_home);
    let raw = raw.trim();
    let raw = raw.strip_prefix("~/").unwrap_or(raw);
    let p = PathBuf::from(raw);
    let joined = if p.is_absolute() { p } else { home.join(p) };
    if joined.components().any(|c| matches!(c, Component::ParentDir)) || !joined.starts_with(&home) {
        return Err(AppError::BadRequest("the path must be inside the home folder".into()));
    }
    Ok(joined)
}

pub struct FeedsOpml;

#[async_trait]
impl Tool for FeedsOpml {
    fn name(&self) -> &str { "feeds_opml" }
    fn aliases(&self) -> &[&str] { &["feeds_import", "feeds_export", "opml"] }
    fn step_label(&self) -> &str { "Working on the OPML file…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.opml", "Working on the OPML file…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `feeds_opml` — Import subscriptions from an OPML file or export them to one, in the user's home. params: `{ op: \"import\"|\"export\", path?: string (default \"feeds.opml\" in the home folder) }`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        if d["op"] == "import" { format!("Imported {} feeds", d["added"]) } else { format!("Exported to {}", d["path"].as_str().unwrap_or("")) }
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let op = p.param_str("op").unwrap_or_else(|| "export".into());
        let path = home_path(req.user_id, req.os_home, &first_str(p, &["path", "file"]).unwrap_or_else(|| "feeds.opml".into()))?;
        let db = ctx.db();
        match op.as_str() {
            "import" => {
                let bytes = tokio::fs::read(&path).await.map_err(|e| AppError::NotFound(format!("cannot read {}: {e}", path.display())))?;
                let (added, skipped) = service::import_opml(db, req.user_id, &crate::parse::decode(&bytes, None))?;
                Ok(ActionOutcome::ok("feeds_opml", json!({ "op": "import", "added": added, "skipped": skipped })))
            }
            "export" => {
                let text = service::export_opml(db, req.user_id)?;
                if let Some(dir) = path.parent() {
                    tokio::fs::create_dir_all(dir).await?;
                }
                tokio::fs::write(&path, text).await?;
                Ok(ActionOutcome::ok("feeds_opml", json!({ "op": "export", "path": path.to_string_lossy() })))
            }
            other => Err(AppError::BadRequest(format!("unknown op '{other}' (import or export)"))),
        }
    }
}

/* ── feeds_settings ─────────────────────────────────────────── */

pub struct FeedsSettings;

#[async_trait]
impl Tool for FeedsSettings {
    fn name(&self) -> &str { "feeds_settings" }
    fn aliases(&self) -> &[&str] { &["feeds_preferences"] }
    fn step_label(&self) -> &str { "Updating feed settings…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.settings", "Updating feed settings…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `feeds_settings` — Read or change settings. params: `{ refresh_minutes?: number (15..1440), keep_days?: number, keep_items?: number (per feed), speed?: number (podcast speed 0.5..3), mark_on_scroll?: boolean, proxy_images?: boolean }`; no params reads them.")
    }
    fn humanize(&self, _r: &str, _d: &Value) -> String { "Feed settings".into() }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let patch = SettingsPatch {
            refresh_minutes: p.param_f64("refresh_minutes").map(|x| x as i64),
            keep_days: p.param_f64("keep_days").map(|x| x as i64),
            keep_items: p.param_f64("keep_items").map(|x| x as i64),
            speed: p.param_f64("speed"),
            mark_on_scroll: p.param_bool("mark_on_scroll"),
            proxy_images: p.param_bool("proxy_images"),
        };
        let s = store::save_settings(ctx.db(), req.user_id, &patch)?;
        service::wake();
        Ok(ActionOutcome::ok("feeds_settings", s.json()))
    }
}

/* ── podcasts ───────────────────────────────────────────────── */

pub struct PodcastsPlay;

#[async_trait]
impl Tool for PodcastsPlay {
    fn name(&self) -> &str { "podcasts_play" }
    fn aliases(&self) -> &[&str] { &["podcast_play", "play_podcast", "play_episode", "feeds_play"] }
    fn step_label(&self) -> &str { "Starting the episode…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.play", "Starting the episode…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `podcasts_play` — Play an episode in the Feeds window (it resumes where the user stopped). params: `{ item_id?: string, podcast?: string (feed title: plays its newest unplayed episode), query?: string, from_start?: boolean }`. With no params plays the first episode of the queue. Call `show_plugin` with `{ name: \"feeds\" }` too so the player is on screen.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Playing \"{}\"", d["title"].as_str().unwrap_or("episode")) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let db = ctx.db();
        let it = if first_str(p, &["item_id", "id", "query", "title"]).is_some() {
            target_item(ctx, req.user_id, p)?
        } else if let Some(pod) = first_str(p, &["podcast", "feed", "show"]) {
            let f = store::resolve_feed(db, req.user_id, &pod)?;
            let eps = store::items(db, req.user_id, &ItemQuery { view: "podcasts".into(), feed_id: Some(f.id.clone()), limit: 50, ..Default::default() })?;
            eps.iter().find(|e| !e.played).or(eps.first()).cloned().ok_or_else(|| AppError::NotFound(format!("{} has no episodes", f.display_title())))?
        } else {
            store::queue(db, req.user_id)?.into_iter().next().ok_or_else(|| AppError::BadRequest("say which episode (item_id or podcast); the queue is empty".into()))?
        };
        if !it.is_media() {
            return Err(AppError::BadRequest(format!("\"{}\" is an article, not an episode", it.title)));
        }
        let from_start = p.param_bool("from_start").unwrap_or(false);
        let mut v = item_brief(&it);
        v["play_url"] = json!(it.play_url());
        v["video"] = json!(it.is_video());
        v["image"] = json!(it.image_url);
        v["start_at"] = json!(if from_start || it.played { 0.0 } else { it.position });
        Ok(ActionOutcome::ok("podcasts_play", v))
    }
}

pub struct PodcastsControl;

#[async_trait]
impl Tool for PodcastsControl {
    fn name(&self) -> &str { "podcasts_control" }
    fn aliases(&self) -> &[&str] { &["podcast_pause", "podcasts_pause", "podcasts_resume", "podcasts_speed", "podcasts_stop"] }
    fn step_label(&self) -> &str { "Controlling playback…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.control", "Controlling playback…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `podcasts_control` — Control the episode playing in the Feeds window. params: `{ op: \"pause\"|\"resume\"|\"stop\"|\"next\"|\"seek\"|\"skip\"|\"speed\", value?: number (seek: seconds from start; skip: seconds, negative = back; speed: 0.5..3) }`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Playback: {}", d["op"].as_str().unwrap_or("")) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let op = p.param_str("op").unwrap_or_else(|| "pause".into());
        if !["pause", "resume", "play", "stop", "next", "seek", "skip", "speed"].contains(&op.as_str()) {
            return Err(AppError::BadRequest(format!("unknown op '{op}'")));
        }
        let value = p.param_f64("value");
        if op == "speed" {
            let speed = value.unwrap_or(1.0).clamp(0.5, 3.0);
            store::save_settings(ctx.db(), req.user_id, &SettingsPatch { speed: Some(speed), ..Default::default() })?;
            return Ok(ActionOutcome::ok("podcasts_control", json!({ "op": op, "value": speed })));
        }
        Ok(ActionOutcome::ok("podcasts_control", json!({ "op": op, "value": value })))
    }
}

pub struct PodcastsQueue;

#[async_trait]
impl Tool for PodcastsQueue {
    fn name(&self) -> &str { "podcasts_queue" }
    fn aliases(&self) -> &[&str] { &["podcast_queue", "queue_episode", "up_next"] }
    fn step_label(&self) -> &str { "Updating the queue…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.queue", "Updating the queue…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `podcasts_queue` — The listening queue. params: `{ op?: \"list\"|\"add\"|\"next\"|\"remove\"|\"move\"|\"clear\" (default list), item_id?: string, index?: number }`. `next` puts the episode first.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("{} episodes queued", d["queue"].as_array().map(|a| a.len()).unwrap_or(0)) }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let op = p.param_str("op").unwrap_or_else(|| "list".into());
        let db = ctx.db();
        let list = if op == "list" {
            store::queue(db, req.user_id)?
        } else {
            let id = if matches!(op.as_str(), "clear") { None } else { Some(target_item(ctx, req.user_id, p)?.id) };
            store::queue_op(db, req.user_id, &op, id.as_deref(), p.param_f64("index").map(|x| x as i64))?
        };
        Ok(ActionOutcome::ok("podcasts_queue", json!({ "op": op, "queue": list.iter().map(item_brief).collect::<Vec<_>>() })))
    }
}

pub struct PodcastsDownload;

#[async_trait]
impl Tool for PodcastsDownload {
    fn name(&self) -> &str { "podcasts_download" }
    fn aliases(&self) -> &[&str] { &["podcast_download", "download_episode"] }
    fn step_label(&self) -> &str { "Downloading the episode…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.download", "Downloading the episode…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `podcasts_download` — Download an episode for offline listening (to ~/Podcasts/<podcast>/), in the background; or delete a download with `delete: true`. params: `{ item_id: string, delete?: boolean }`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        if d["deleted"] == true { "Download removed".into() } else { format!("Downloading \"{}\"", d["title"].as_str().unwrap_or("episode")) }
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let it = target_item(ctx, req.user_id, p)?;
        if p.param_bool("delete").unwrap_or(false) {
            let it = service::delete_download(ctx.db(), req.user_id, &it.id).await?;
            let mut v = item_brief(&it);
            v["deleted"] = json!(true);
            return Ok(ActionOutcome::ok("podcasts_download", v));
        }
        // Tools receive a borrowed context; downloads need an owned one.
        let owned = Arc::new(ctx.clone());
        let it = service::start_download(owned, req.user_id, &it.id, req.os_home)?;
        let mut v = item_brief(&it);
        v["path"] = json!(it.download_path);
        v["state"] = json!(it.download_state);
        Ok(ActionOutcome::ok("podcasts_download", v))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_tool_is_documented() {
        for t in all() {
            let doc = t.doc_fragment().unwrap_or("");
            assert!(doc.contains(&format!("`{}`", t.name())), "{} doc", t.name());
            assert!(t.step_ui().is_some());
        }
    }

    #[test]
    fn home_paths_stay_inside() {
        let p = home_path("u1", Some("/home/a"), "Documents/feeds.opml").unwrap();
        assert_eq!(p, PathBuf::from("/home/a/Documents/feeds.opml"));
        assert_eq!(home_path("u1", Some("/home/a"), "~/x.opml").unwrap(), PathBuf::from("/home/a/x.opml"));
        assert!(home_path("u1", Some("/home/a"), "../b/x").is_err());
        assert!(home_path("u1", Some("/home/a"), "/etc/passwd").is_err());
    }
}
