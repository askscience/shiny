//! The Videos plugin's agent tools: play, control, search the library, find
//! free videos to stream, read what is playing, manage the library folders,
//! and keep videos in lists (Watch later and the user's own).
//!
//! Playback happens in the window's `<video>` element, so the playback tools
//! return what to play (video ids, a command) and the window, listening to
//! the `agent:actions` event, does it.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::db::Db;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::discover::{self, Query, Source};
use crate::library::{self, Filter, Item};
use crate::{paths, state, store};

/// Videos described to the model in a result (the rest are only counted).
const BRIEF: usize = 12;
const MAX_QUEUE: usize = 500;

pub fn all() -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(Play),
        Arc::new(Control),
        Arc::new(NowPlaying),
        Arc::new(Search),
        Arc::new(DiscoverTool),
        Arc::new(Lists),
        Arc::new(LibraryTool),
    ]
}

fn home(req: &ToolRequest<'_>) -> PathBuf {
    paths::home_for(req.user_id, req.os_home)
}

fn ids_param(params: &Value, key: &str) -> Vec<String> {
    match params.get(key) {
        Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
        Some(Value::String(s)) => s.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect(),
        _ => Vec::new(),
    }
}

fn brief(items: &[Item]) -> Vec<Value> {
    items.iter().take(BRIEF).map(Item::brief).collect()
}

fn ci_contains(hay: &str, needle: &str) -> bool {
    hay.to_lowercase().contains(&needle.trim().to_lowercase())
}

/// What a request names, and words for it.
pub struct Selection {
    pub items: Vec<Item>,
    pub label: String,
    /// Index to start at.
    pub start: usize,
}

/// Resolve what to play, in this order: `video_ids`, `discover_ids`,
/// `path`/`paths`, `show` (+ `season`/`episode`, else the next episode),
/// `list`, `folder`, `view`, `query`.
pub async fn select(db: &Db, uid: &str, home: &Path, p: &Value) -> Result<Selection, String> {
    let err = |e: AppError| e.to_string();
    let ids = ids_param(p, "video_ids");
    if !ids.is_empty() {
        let items = library::by_ids(db, uid, &ids).map_err(err)?;
        return Ok(Selection { label: format!("{} videos", items.len()), items, start: 0 });
    }
    let dids = ids_param(p, "discover_ids");
    if !dids.is_empty() {
        let (items, _) = discover::resolve(db, uid, &dids).await.map_err(err)?;
        let label = items.first().map(|i| i.title.clone()).unwrap_or_else(|| "free videos".into());
        return Ok(Selection { items, label, start: 0 });
    }
    let mut raw = ids_param(p, "paths");
    if let Some(one) = p.param_str("path").filter(|s| !s.trim().is_empty()) {
        raw.insert(0, one);
    }
    if !raw.is_empty() {
        let (items, _) = library::open_paths(db, uid, home, &raw).await.map_err(err)?;
        let label = items.first().map(|i| i.title.clone()).unwrap_or_default();
        return Ok(Selection { items, label, start: 0 });
    }
    if let Some(show) = p.param_str("show").filter(|s| !s.trim().is_empty()) {
        let shows = library::shows(db, uid, None).map_err(err)?;
        let names: Vec<String> = shows.as_array().into_iter().flatten().filter_map(|s| s["name"].as_str().map(str::to_string)).collect();
        let name = names
            .iter()
            .find(|n| n.to_lowercase() == show.trim().to_lowercase())
            .or_else(|| names.iter().find(|n| ci_contains(n, &show)))
            .cloned()
            .ok_or_else(|| format!("No show called \"{show}\" in the library. videos_search lists what is there."))?;
        let eps = library::list(db, uid, &Filter { show: Some(name.clone()), limit: Some(5000), ..Default::default() }).map_err(err)?;
        let season = p.param_u32("season").map(i64::from);
        let episode = p.param_u32("episode").map(i64::from);
        let start = match (season, episode) {
            (Some(s), Some(e)) => eps.iter().position(|x| x.season == s && x.episode == e),
            (Some(s), None) => eps.iter().position(|x| x.season == s),
            (None, Some(e)) => eps.iter().position(|x| x.episode == e),
            (None, None) => library::next_episode(&eps).and_then(|n| eps.iter().position(|x| x.id == n.id)),
        }
        .ok_or_else(|| format!("{name} has no such episode."))?;
        let ep = &eps[start];
        let label = format!("{name} S{:02}E{:02}", ep.season, ep.episode);
        return Ok(Selection { items: eps, label, start });
    }
    if let Some(name) = p.param_str("list").filter(|s| !s.trim().is_empty()) {
        let (id, lname) = store::find(db, uid, &name)
            .map_err(err)?
            .ok_or_else(|| format!("No list called \"{name}\". videos_lists lists them."))?;
        let items = store::items(db, uid, &id).map_err(err)?;
        return Ok(Selection { items, label: format!("list {lname}"), start: 0 });
    }
    if let Some(f) = p.param_str("folder").filter(|s| !s.trim().is_empty()) {
        let dir = paths::resolve_folder(home, &f)?;
        let items = library::under(db, uid, &dir).map_err(err)?;
        return Ok(Selection { items, label: paths::display_folder(home, &dir), start: 0 });
    }
    if let Some(view) = p.param_str("view").filter(|s| !s.trim().is_empty()) {
        let items = library::list(db, uid, &Filter { view: Some(view.clone()), limit: Some(200), ..Default::default() }).map_err(err)?;
        return Ok(Selection { items, label: view, start: 0 });
    }
    if let Some(q) = p.param_str("query").filter(|s| !s.trim().is_empty()) {
        let items = library::list(db, uid, &Filter { q: Some(q.clone()), limit: Some(200), ..Default::default() }).map_err(err)?;
        if items.is_empty() {
            return Err(format!("No video matching \"{q}\" in the library. For free films and clips online, use videos_discover."));
        }
        return Ok(Selection { label: items[0].title.clone(), items, start: 0 });
    }
    Err("Say what to play: video_ids, discover_ids, path, show, list, folder, view or query.".into())
}

/* ── videos_play ─────────────────────────────────────────────── */

pub struct Play;

#[async_trait]
impl Tool for Play {
    fn name(&self) -> &str { "videos_play" }
    fn aliases(&self) -> &[&str] { &["play_video", "watch_video"] }
    fn step_label(&self) -> &str { "Starting the video…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `videos_play`: play videos in the Videos window (resumes where the user left off). params: one of `video_ids` (from `videos_search`), `discover_ids` (from `videos_discover`), `path`/`paths` (video files or folders in the user's home, e.g. `Downloads/clip.mp4`), `show` (+ `season?`, `episode?`; without them the next episode to watch), `list` (`Watch later` or a list name), `folder`, `view` (`continue`, `recent`, `favorites`, `unwatched`, `films`), `query`; plus `start_at_s?` (a position in seconds, overriding the resume point), `fullscreen?: boolean`.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result != "ok" {
            return "Could not start the video".into();
        }
        format!("Playing {}", data.get("label").and_then(|v| v.as_str()).unwrap_or("the video"))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let home = home(&req);
        let sel = match select(ctx.db(), req.user_id, &home, req.params).await {
            Ok(s) => s,
            Err(e) => return Ok(ActionOutcome::error("videos_play", e)),
        };
        if sel.items.is_empty() {
            return Ok(ActionOutcome::error(
                "videos_play",
                format!("Nothing to play for {}. The library may be empty: videos_library shows the folders and can scan them.", sel.label),
            ));
        }
        let ids: Vec<&str> = sel.items.iter().take(MAX_QUEUE).map(|v| v.id.as_str()).collect();
        let mut data = json!({
            "label": sel.label,
            "count": sel.items.len(),
            "video_ids": ids,
            "start": sel.start.min(ids.len().saturating_sub(1)),
            "fullscreen": req.params.param_bool("fullscreen").unwrap_or(false),
            "videos": brief(&sel.items[sel.start.min(sel.items.len() - 1)..]),
        });
        if let Some(at) = req.params.get("start_at_s").and_then(|v| v.as_f64()).filter(|v| *v >= 0.0) {
            data["start_at_s"] = json!(at);
        }
        Ok(ActionOutcome::ok("videos_play", data))
    }
}

/* ── videos_control ──────────────────────────────────────────── */

pub const COMMANDS: &[&str] = &[
    "play", "pause", "toggle", "stop", "next", "previous", "seek", "forward", "back", "volume", "mute", "unmute",
    "fullscreen", "exit_fullscreen", "speed", "subtitles",
];

pub struct Control;

#[async_trait]
impl Tool for Control {
    fn name(&self) -> &str { "videos_control" }
    fn step_label(&self) -> &str { "Controlling the video…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `videos_control`: control the Videos player. params: `command` (`play`, `pause`, `toggle`, `stop`, `next`, `previous`, `seek` with `value` seconds from the start, `forward`/`back` with `value` seconds (default 10), `volume` with `value` 0-100, `mute`, `unmute`, `fullscreen`, `exit_fullscreen`, `speed` with `value` 0.25-3, `subtitles` with `value` `off` or a language code).")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result != "ok" {
            return "Could not control the video".into();
        }
        format!("Video: {}", data["command"].as_str().unwrap_or("done"))
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let command = req.params.param_str("command").unwrap_or_default().trim().to_lowercase();
        if !COMMANDS.contains(&command.as_str()) {
            return Ok(ActionOutcome::error("videos_control", format!("Unknown command \"{command}\". Use one of: {}.", COMMANDS.join(", "))));
        }
        let value = req.params.get("value").cloned().unwrap_or(Value::Null);
        Ok(ActionOutcome::ok("videos_control", json!({ "command": command, "value": value })))
    }
}

/* ── videos_now_playing ──────────────────────────────────────── */

pub struct NowPlaying;

#[async_trait]
impl Tool for NowPlaying {
    fn name(&self) -> &str { "videos_now_playing" }
    fn step_label(&self) -> &str { "Checking what is playing…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `videos_now_playing`: what the Videos window is playing (title, show, position, duration, volume, speed, fullscreen, subtitles). params: `{}`")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        match data.get("kind").and_then(|v| v.as_str()) {
            Some("video") => format!("Now playing {}", data["title"].as_str().unwrap_or("a video")),
            _ => "No video is playing".into(),
        }
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        Ok(ActionOutcome::ok("videos_now_playing", state::current(req.user_id)))
    }
}

/* ── videos_search ───────────────────────────────────────────── */

pub struct Search;

#[async_trait]
impl Tool for Search {
    fn name(&self) -> &str { "videos_search" }
    fn step_label(&self) -> &str { "Searching your videos…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `videos_search`: search the user's own videos (titles, shows, file names) or list a view. params: `query?`, `view?` (`continue`, `recent`, `favorites`, `unwatched`, `films`, `added`), `show?` (its episodes), `limit?`. Returns videos with ids and the matching shows.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("videos").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
        format!("Found {n} videos in the library")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let p = req.params;
        let limit = i64::from(p.param_u32("limit").unwrap_or(20)).clamp(1, 100);
        let q = p.param_str("query").filter(|s| !s.trim().is_empty());
        let f = Filter { q: q.clone(), view: p.param_str("view"), show: p.param_str("show"), limit: Some(limit), ..Default::default() };
        let items = library::list(db, req.user_id, &f)?;
        let shows = library::shows(db, req.user_id, q.as_deref())?;
        let shows: Vec<Value> = shows
            .as_array()
            .into_iter()
            .flatten()
            .take(BRIEF)
            .map(|s| json!({ "name": s["name"], "episodes": s["episodes"], "watched": s["watched"] }))
            .collect();
        let mut data = json!({
            "videos": items.iter().map(Item::brief).collect::<Vec<_>>(),
            "shows": shows,
            "summary": library::summary(db, req.user_id)?,
        });
        if items.is_empty() && shows.is_empty() {
            data["hint"] = json!("Nothing in the library: try fewer words, videos_library to scan the folders, or videos_discover for free videos online.");
        }
        Ok(ActionOutcome::ok("videos_search", data))
    }
}

/* ── videos_discover ─────────────────────────────────────────── */

pub struct DiscoverTool;

#[async_trait]
impl Tool for DiscoverTool {
    fn name(&self) -> &str { "videos_discover" }
    fn step_label(&self) -> &str { "Looking for free videos…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `videos_discover`: find free, legal videos to stream (not the user's own). params: `source?` (`archive` default: Internet Archive, public-domain feature films, cartoons, documentaries, classic TV, silent films; `peertube`: videos makers publish on PeerTube; `commons`: Wikimedia Commons, nature, space, history; `nasa`: NASA's videos; `ted`: TED talks; `podcast`: the newest episodes of well-known video podcasts), `query?`, `view?` (archive: films, animation, documentary, tv, silent, scifi, comedy; peertube: popular, recent, films, science, education, animals, art; commons: nature, space, history, animals, science, cities; nasa: space, earth, mars, moon, launches, telescopes; ted: latest, science, society, education, arts, kids, music, news, teded), `limit?`. Returns videos with ids; play them with `videos_play { discover_ids: [...] }`.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result != "ok" {
            return "Could not reach the free video sources".into();
        }
        let n = data["videos"].as_array().map(|a| a.len()).unwrap_or(0);
        format!("Found {n} videos on {}", data["source_name"].as_str().unwrap_or("Discover"))
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let source = match p.param_str("source").filter(|s| !s.trim().is_empty()) {
            Some(s) => match Source::parse(&s) {
                Some(src) => src,
                None => return Ok(ActionOutcome::error("videos_discover", format!("Unknown source \"{s}\": use archive, peertube, commons, nasa, ted or podcast."))),
            },
            None => Source::Archive,
        };
        let q = Query {
            view: p.param_str("view").unwrap_or_default().to_lowercase(),
            query: p.param_str("query").unwrap_or_default().chars().take(200).collect(),
            limit: p.param_u32("limit").unwrap_or(15) as usize,
            offset: 0,
        };
        match discover::browse(source, &q).await {
            Ok(page) => {
                let mut data = json!({
                    "source": source.key(),
                    "source_name": source.name(),
                    "view": page.view,
                    "videos": page.videos.iter().take(20).map(discover::brief).collect::<Vec<_>>(),
                });
                if page.videos.is_empty() {
                    data["hint"] = json!("Nothing found: try fewer words, another view or another source.");
                }
                Ok(ActionOutcome::ok("videos_discover", data))
            }
            Err(e) => Ok(ActionOutcome::error("videos_discover", e.to_string())),
        }
    }
}

/* ── videos_lists ────────────────────────────────────────────── */

pub struct Lists;

#[async_trait]
impl Tool for Lists {
    fn name(&self) -> &str { "videos_lists" }
    fn step_label(&self) -> &str { "Updating your video lists…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `videos_lists`: the user's video lists (`Watch later` and their own). params: `action` (`list` default, `show` a list's videos, `add`, `remove`, `create`, `delete`), `list?` (a name; `Watch later` for the built-in one), `name?` (for `create`), `video_ids?` / `discover_ids?` (for `add`, `remove`, `create`).")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result != "ok" {
            return "Could not update the lists".into();
        }
        match data["action"].as_str() {
            Some("add") => format!("Added to {}", data["name"].as_str().unwrap_or("the list")),
            Some("remove") => format!("Removed from {}", data["name"].as_str().unwrap_or("the list")),
            Some("create") => format!("Made the list {}", data["name"].as_str().unwrap_or("")),
            Some("delete") => "List deleted".into(),
            _ => "Your video lists".into(),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let uid = req.user_id;
        let p = req.params;
        let action = p.param_str("action").unwrap_or_else(|| "list".into()).to_lowercase();
        let mut ids = ids_param(p, "video_ids");
        let dids = ids_param(p, "discover_ids");
        if !dids.is_empty() {
            let (items, _) = discover::resolve(db, uid, &dids).await?;
            ids.extend(items.into_iter().map(|i| i.id));
        }
        let named = |db: &Db| -> Result<Option<(String, String)>, AppError> {
            match p.param_str("list").filter(|s| !s.trim().is_empty()) {
                Some(n) => store::find(db, uid, &n),
                None => Ok(Some((store::later_id(db, uid)?, "Watch later".into()))),
            }
        };
        let out = match action.as_str() {
            "create" => {
                let name = p.param_str("name").or_else(|| p.param_str("list")).unwrap_or_default();
                let id = store::create(db, uid, &name)?;
                if !ids.is_empty() {
                    store::add(db, uid, &id, &ids)?;
                }
                json!({ "action": "create", "id": id, "name": name.trim() })
            }
            "add" | "remove" | "show" | "delete" => {
                let Some((id, name)) = named(db)? else {
                    return Ok(ActionOutcome::error("videos_lists", "No such list. Use action list to see them."));
                };
                match action.as_str() {
                    "add" => {
                        let added = store::add(db, uid, &id, &ids)?;
                        json!({ "action": "add", "id": id, "name": name, "added": added })
                    }
                    "remove" => {
                        for v in &ids {
                            store::remove_video(db, uid, &id, v)?;
                        }
                        json!({ "action": "remove", "id": id, "name": name })
                    }
                    "delete" => {
                        store::delete(db, uid, &id)?;
                        json!({ "action": "delete", "id": id, "name": name })
                    }
                    _ => {
                        let items = store::items(db, uid, &id)?;
                        json!({ "action": "show", "id": id, "name": name, "videos": items.iter().take(40).map(Item::brief).collect::<Vec<_>>(), "count": items.len() })
                    }
                }
            }
            _ => json!({ "action": "list", "lists": store::lists(db, uid)? }),
        };
        Ok(ActionOutcome::ok("videos_lists", out))
    }
}

/* ── videos_library ──────────────────────────────────────────── */

pub struct LibraryTool;

#[async_trait]
impl Tool for LibraryTool {
    fn name(&self) -> &str { "videos_library" }
    fn step_label(&self) -> &str { "Checking the video library…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `videos_library`: the video library's folders and size, and scanning them. params: `action` (`status` default, `scan`, `set_folders` with `folders: [\"~/Videos\", ...]`), `full?: boolean` (scan reads every file again).")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result != "ok" {
            return "Could not reach the video library".into();
        }
        match data["action"].as_str() {
            Some("scan") => "Scanning the video folders".into(),
            Some("set_folders") => "Video folders updated".into(),
            _ => format!("{} videos in the library", data["summary"]["videos"].as_i64().unwrap_or(0)),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let home = home(&req);
        let db = ctx.db();
        let uid = req.user_id;
        let action = req.params.param_str("action").unwrap_or_else(|| "status".into()).to_lowercase();
        if action == "set_folders" {
            let folders = ids_param(req.params, "folders");
            if folders.is_empty() {
                return Ok(ActionOutcome::error("videos_library", "Give `folders`, e.g. [\"~/Videos\"]."));
            }
            if let Err(e) = library::set_folders(db, uid, &home, &folders) {
                return Ok(ActionOutcome::error("videos_library", e.to_string()));
            }
        }
        if action == "scan" || action == "set_folders" {
            if let Some(shared) = crate::plugin::shared_ctx() {
                crate::routes::start_scan(shared, uid.to_string(), home.clone(), req.params.param_bool("full").unwrap_or(false));
            }
        }
        Ok(ActionOutcome::ok(
            "videos_library",
            json!({
                "action": action,
                "summary": library::summary(db, uid)?,
                "scan": library::scan_status(uid),
                "library": library::folders_json(db, uid, &home),
            }),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tools_have_unique_names_and_docs() {
        let tools = all();
        let mut names: Vec<&str> = tools.iter().map(|t| t.name()).collect();
        assert!(tools.iter().all(|t| t.doc_fragment().is_some_and(|d| d.contains(t.name()))));
        names.sort();
        names.dedup();
        assert_eq!(names.len(), tools.len());
        assert!(names.iter().all(|n| n.starts_with("videos_")));
    }
}
