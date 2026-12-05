//! YouTube plugin tools: search videos, play in the YouTube window.

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::artifacts::{Artifact, ArtifactAction};
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::library::{self, Video};
use crate::suggest::{self, Seed};
use crate::youtube_client::{self, VideoResult};

const DEFAULT_LIMIT: u32 = 8;

/// Compact per-video JSON the LLM sees (and the UI reuses).
fn video_json(v: &VideoResult) -> Value {
    json!({
        "video_id": v.video_id,
        "title": v.title,
        "channel": v.channel,
        "duration": v.duration,
        "thumbnail": v.thumbnail,
    })
}

/// Tappable result card — its Play action starts playback in the YouTube window.
fn video_artifact(v: &VideoResult) -> Artifact {
    let subtitle = [v.channel.as_str(), v.duration.as_str()]
        .iter()
        .filter(|p| !p.is_empty())
        .cloned()
        .collect::<Vec<_>>()
        .join(" · ");

    Artifact {
        id: uuid::Uuid::new_v4().to_string(),
        artifact_type: "youtube_video".into(),
        title: v.title.clone(),
        subtitle: if subtitle.is_empty() { None } else { Some(subtitle) },
        coordinates: None,
        sections: vec![],
        actions: vec![ArtifactAction {
            label: "Play".into(),
            tool: "youtube_play".into(),
            params: json!({ "video_id": v.video_id, "title": v.title, "thumbnail": v.thumbnail }),
        }],
        days: vec![],
        route: None,
        geometry: vec![],
        narrative: None,
        theme: None,
        destination: None,
    }
}

/* ── youtube_search ─────────────────────────────────────────── */

pub struct YoutubeSearch;

#[async_trait]
impl Tool for YoutubeSearch {
    fn name(&self) -> &str { "youtube_search" }
    fn aliases(&self) -> &[&str] { &["search_youtube", "yt_search"] }
    fn step_label(&self) -> &str { "Searching YouTube…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `youtube_search` — Search YouTube for videos. params: `{ query: string, limit?: number }` — returns title, channel, duration and `video_id` per result (also one tappable card per video).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Found {n} YouTube videos")
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let query = req
            .params
            .param_str("query")
            .or_else(|| req.params.param_str("q"))
            .ok_or_else(|| AppError::BadRequest("query required".into()))?;
        let limit = req.params.param_u32("limit").unwrap_or(DEFAULT_LIMIT) as usize;

        // The AI's searches are category signals too, same as the user's.
        suggest::remember_query(req.user_id, &query);
        let results = youtube_client::search(&query, limit).await?;
        let list: Vec<Value> = results.iter().map(video_json).collect();
        let cards: Vec<Artifact> = results.iter().map(video_artifact).collect();

        Ok(ActionOutcome::ok(
            "youtube_search",
            json!({ "results": list, "count": list.len() }),
        )
        .with_extra_artifacts(cards))
    }
}

/* ── youtube_play ───────────────────────────────────────────── */

pub struct YoutubePlay;

#[async_trait]
impl Tool for YoutubePlay {
    fn name(&self) -> &str { "youtube_play" }
    fn aliases(&self) -> &[&str] { &["play_youtube", "watch_youtube"] }
    fn step_label(&self) -> &str { "Playing on YouTube…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `youtube_play` — Start playing a video in the YouTube window. params: `{ video_id?: string, query?: string }` — with `video_id` plays exactly that video; otherwise plays the first search hit for `query`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("video");
        format!("Playing {title} on YouTube")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        if let Some(video_id) = req.params.param_str("video_id") {
            let title = req
                .params
                .param_str("title")
                .unwrap_or_else(|| "YouTube video".into());
            let channel = req.params.param_str("channel").unwrap_or_default();
            let thumbnail = req.params.param_str("thumbnail").unwrap_or_default();
            // Remember the watch so `youtube_suggest` can personalise later.
            suggest::remember(
                req.user_id,
                &Seed { video_id: video_id.clone(), title: title.clone(), channel: channel.clone() },
            );
            library::record(ctx, req.user_id, library::Video {
                video_id: video_id.clone(),
                title: title.clone(),
                channel: channel.clone(),
                duration: String::new(),
                thumbnail: thumbnail.clone(),
            });
            return Ok(ActionOutcome::ok(
                "youtube_play",
                json!({
                    "video_id": video_id,
                    "title": title,
                    "channel": channel,
                    "thumbnail": thumbnail,
                }),
            ));
        }

        let query = req
            .params
            .param_str("query")
            .or_else(|| req.params.param_str("q"))
            .ok_or_else(|| AppError::BadRequest("video_id or query required".into()))?;

        suggest::remember_query(req.user_id, &query);
        let mut hits = youtube_client::search(&query, 1).await?;
        if hits.is_empty() {
            return Ok(ActionOutcome::error(
                "youtube_play",
                "No video matched that query — try a different search.",
            ));
        }
        let first = hits.remove(0);
        library::record(ctx, req.user_id, library::Video::from(&first));
        suggest::remember(
            req.user_id,
            &Seed {
                video_id: first.video_id.clone(),
                title: first.title.clone(),
                channel: first.channel.clone(),
            },
        );
        Ok(ActionOutcome::ok(
            "youtube_play",
            json!({
                "video_id": first.video_id,
                "title": first.title,
                "channel": first.channel,
                "thumbnail": first.thumbnail,
                "query": query,
            }),
        ))
    }
}

/* ── youtube_suggest ────────────────────────────────────────── */

pub struct YoutubeSuggest;

#[async_trait]
impl Tool for YoutubeSuggest {
    fn name(&self) -> &str { "youtube_suggest" }
    fn aliases(&self) -> &[&str] { &["suggest_videos", "recommend_youtube", "youtube_recommend"] }
    fn step_label(&self) -> &str { "Finding videos you might like…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `youtube_suggest` — Recommend videos to watch next, using a simple keyword/channel similarity ranker over YouTube search results. params: `{ video_id?: string, title?: string, channel?: string, query?: string, limit?: number }` — seed it with the video in question, or with a `query` for a topic; with no seed it falls back to what the user watched most recently (and to trending videos for a brand-new user). Returns title, channel, duration and `video_id` per result (also one tappable card per video).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        let based_on = data
            .get("based_on")
            .and_then(|b| b.get("title"))
            .and_then(|t| t.as_str())
            .unwrap_or("");
        if based_on.is_empty() {
            format!("Suggested {n} videos")
        } else {
            format!("Suggested {n} videos based on “{based_on}”")
        }
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let limit = req.params.param_u32("limit").unwrap_or(DEFAULT_LIMIT) as usize;
        let seed = Seed {
            video_id: req.params.param_str("video_id").unwrap_or_default(),
            title: req
                .params
                .param_str("title")
                .or_else(|| req.params.param_str("query"))
                .unwrap_or_default(),
            channel: req.params.param_str("channel").unwrap_or_default(),
        };

        let (results, seed) = suggest::suggest(req.user_id, Some(seed), limit).await?;
        let list: Vec<Value> = results.iter().map(video_json).collect();
        let cards: Vec<Artifact> = results.iter().map(video_artifact).collect();

        Ok(ActionOutcome::ok(
            "youtube_suggest",
            json!({
                "results": list,
                "count": list.len(),
                "based_on": {
                    "video_id": seed.video_id,
                    "title": seed.title,
                    "channel": seed.channel,
                },
            }),
        )
        .with_extra_artifacts(cards))
    }
}

/* ── Library tools: history, queue, playlists ────────────────────
 *
 * They read and change the user's library directly (src/library.rs). The
 * window hears each outcome through `agent:actions`: it refreshes the view
 * that changed, and plays `data.play` when a call starts a video (the queue's
 * `next`, a playlist's `play`).
 */

/// The video a call names: `video_id` (+ `title`/`channel`/`thumbnail`), or
/// the first search hit for `query`.
async fn video_from_params(params: &Value) -> Result<Video, AppError> {
    if let Some(id) = params.param_str("video_id") {
        return Video {
            video_id: id,
            title: params.param_str("title").unwrap_or_default(),
            channel: params.param_str("channel").unwrap_or_default(),
            duration: params.param_str("duration").unwrap_or_default(),
            thumbnail: params.param_str("thumbnail").unwrap_or_default(),
        }
        .clean()
        .ok_or_else(|| AppError::BadRequest("invalid video_id".into()));
    }
    let query = params
        .param_str("query")
        .or_else(|| params.param_str("q"))
        .ok_or_else(|| AppError::BadRequest("video_id or query required".into()))?;
    let hits = youtube_client::search(&query, 1).await?;
    hits.first()
        .map(Video::from)
        .and_then(Video::clean)
        .ok_or_else(|| AppError::BadRequest("no video matched that query".into()))
}

fn action_of(params: &Value, default: &str) -> String {
    params.param_str("action").unwrap_or_else(|| default.to_string()).trim().to_ascii_lowercase()
}

pub struct YoutubeHistory;

#[async_trait]
impl Tool for YoutubeHistory {
    fn name(&self) -> &str { "youtube_history" }
    fn aliases(&self) -> &[&str] { &["youtube_watch_history"] }
    fn step_label(&self) -> &str { "Checking YouTube history…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `youtube_history` — The user's YouTube watch history (kept on this machine). params: `{ action?: \"list\" | \"remove\" | \"clear\", limit?: number, video_id?: string }` — `list` (default) returns the most recent first; `remove` forgets one video; `clear` forgets everything (only when the user asks).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        match data.get("action").and_then(|v| v.as_str()) {
            Some("clear") => "Cleared the YouTube history".into(),
            Some("remove") => "Removed a video from the YouTube history".into(),
            _ => format!("Read {} videos from the YouTube history", data.get("count").and_then(|v| v.as_u64()).unwrap_or(0)),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let action = action_of(req.params, "list");
        let data = match action.as_str() {
            "list" => {
                let limit = req.params.param_u32("limit").unwrap_or(20) as i64;
                let history = library::history(ctx, req.user_id, limit);
                json!({ "action": "list", "count": history.len(), "history": history })
            }
            "remove" => {
                let id = req.params.param_str("video_id").or_else(|| req.params.param_str("id"))
                    .ok_or_else(|| AppError::BadRequest("video_id required".into()))?;
                json!({ "action": "remove", "removed": library::history_remove(ctx, req.user_id, &id) })
            }
            "clear" => json!({ "action": "clear", "cleared": library::history_clear(ctx, req.user_id) }),
            other => return Err(AppError::BadRequest(format!("unknown action {other}; use list, remove or clear"))),
        };
        Ok(ActionOutcome::ok("youtube_history", data))
    }
}

pub struct YoutubeQueue;

#[async_trait]
impl Tool for YoutubeQueue {
    fn name(&self) -> &str { "youtube_queue" }
    fn aliases(&self) -> &[&str] { &["youtube_up_next", "youtube_add_to_queue"] }
    fn step_label(&self) -> &str { "Updating the YouTube queue…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `youtube_queue` — The YouTube window's play queue (videos that play one after another). params: `{ action?: \"list\" | \"add\" | \"next\" | \"remove\" | \"clear\", video_id?: string, title?: string, query?: string, play_next?: bool }` — `add` queues `video_id` (or the first search hit for `query`), first in line with `play_next: true`; `next` plays the next queued video now; `remove` takes `video_id` out; `list` is the default.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        match data.get("action").and_then(|v| v.as_str()) {
            Some("add") => format!("Queued {}", data.pointer("/video/title").and_then(|v| v.as_str()).unwrap_or("a video")),
            Some("next") => match data.pointer("/play/title").and_then(|v| v.as_str()) {
                Some(t) => format!("Playing {t}"),
                None => "The queue is empty".into(),
            },
            Some("clear") => "Cleared the queue".into(),
            Some("remove") => "Removed a video from the queue".into(),
            _ => format!("{} videos in the queue", data.get("count").and_then(|v| v.as_u64()).unwrap_or(0)),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let action = action_of(req.params, "list");
        let data = match action.as_str() {
            "list" => {
                let queue = library::queue(ctx, req.user_id);
                json!({ "action": "list", "count": queue.len(), "queue": queue })
            }
            "add" => {
                let video = video_from_params(req.params).await?;
                let next = req.params.param_bool("play_next").unwrap_or(false);
                let queue = library::queue_add(ctx, req.user_id, video.clone(), next)
                    .ok_or_else(|| AppError::BadRequest("the queue is full".into()))?;
                json!({ "action": "add", "video": video, "count": queue.len(), "queue": queue })
            }
            "next" | "skip" | "play" => {
                let next = library::queue_next(ctx, req.user_id);
                if let Some(item) = &next {
                    library::record(ctx, req.user_id, item.video.clone());
                }
                let queue = library::queue(ctx, req.user_id);
                json!({ "action": "next", "play": next.map(|i| i.video), "count": queue.len(), "queue": queue })
            }
            "remove" => {
                let id = req.params.param_str("video_id").or_else(|| req.params.param_str("id"))
                    .ok_or_else(|| AppError::BadRequest("video_id required".into()))?;
                let removed = library::queue_remove(ctx, req.user_id, &id);
                let queue = library::queue(ctx, req.user_id);
                json!({ "action": "remove", "removed": removed, "count": queue.len(), "queue": queue })
            }
            "clear" => json!({ "action": "clear", "cleared": library::queue_clear(ctx, req.user_id), "count": 0, "queue": [] }),
            other => return Err(AppError::BadRequest(format!("unknown action {other}; use list, add, next, remove or clear"))),
        };
        Ok(ActionOutcome::ok("youtube_queue", data))
    }
}

pub struct YoutubePlaylists;

#[async_trait]
impl Tool for YoutubePlaylists {
    fn name(&self) -> &str { "youtube_playlists" }
    fn aliases(&self) -> &[&str] { &["youtube_playlist"] }
    fn step_label(&self) -> &str { "Updating YouTube playlists…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `youtube_playlists` — The user's local YouTube playlists. params: `{ action?: \"list\" | \"create\" | \"rename\" | \"delete\" | \"items\" | \"add\" | \"remove\" | \"play\", playlist?: string (name or id), name?: string, video_id?: string, title?: string, query?: string }` — `create` makes `name`; `add` puts `video_id` (or the first hit for `query`) into `playlist` (created when missing); `remove` takes `video_id` out; `items` lists a playlist; `play` replaces the queue with the playlist and starts it; `rename` sets `name`; `delete` removes the playlist (only when the user asks). `list` is the default.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let name = data.pointer("/playlist/name").and_then(|v| v.as_str()).unwrap_or("the playlist");
        match data.get("action").and_then(|v| v.as_str()) {
            Some("create") => format!("Created {name}"),
            Some("add") => format!("Added to {name}"),
            Some("remove") => format!("Removed from {name}"),
            Some("play") => format!("Playing {name}"),
            Some("delete") => "Deleted the playlist".into(),
            Some("rename") => format!("Renamed to {name}"),
            Some("items") => format!("{name}: {} videos", data.get("count").and_then(|v| v.as_u64()).unwrap_or(0)),
            _ => format!("{} playlists", data.get("count").and_then(|v| v.as_u64()).unwrap_or(0)),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let action = action_of(req.params, "list");
        let uid = req.user_id;
        let which = || {
            req.params
                .param_str("playlist")
                .or_else(|| req.params.param_str("playlist_id"))
                .or_else(|| if action == "create" { None } else { req.params.param_str("name") })
                .ok_or_else(|| AppError::BadRequest("playlist required".into()))
        };
        let find = |key: &str| {
            library::find_playlist(ctx, uid, key).ok_or_else(|| AppError::NotFound(format!("no playlist named {key}")))
        };
        let data = match action.as_str() {
            "list" => {
                let lists = library::playlists(ctx, uid);
                json!({ "action": "list", "count": lists.len(), "playlists": lists })
            }
            "create" => {
                let name = req.params.param_str("name").or_else(|| req.params.param_str("playlist"))
                    .ok_or_else(|| AppError::BadRequest("name required".into()))?;
                let list = library::playlist_create(ctx, uid, &name)
                    .ok_or_else(|| AppError::BadRequest("could not create the playlist".into()))?;
                json!({ "action": "create", "playlist": list })
            }
            "rename" => {
                let key = req.params.param_str("playlist").or_else(|| req.params.param_str("playlist_id"))
                    .ok_or_else(|| AppError::BadRequest("playlist required".into()))?;
                let name = req.params.param_str("name").ok_or_else(|| AppError::BadRequest("name required".into()))?;
                let list = library::playlist_rename(ctx, uid, &find(&key)?.id, &name)
                    .ok_or_else(|| AppError::BadRequest("invalid name".into()))?;
                json!({ "action": "rename", "playlist": list })
            }
            "delete" => {
                let list = find(&which()?)?;
                json!({ "action": "delete", "deleted": library::playlist_delete(ctx, uid, &list.id), "playlist": list })
            }
            "items" => {
                let list = find(&which()?)?;
                let items = library::playlist_items(ctx, &list.id);
                json!({ "action": "items", "playlist": list, "count": items.len(), "items": items })
            }
            "add" => {
                let key = which()?;
                // Adding to a playlist that does not exist yet creates it.
                let list = match library::find_playlist(ctx, uid, &key) {
                    Some(list) => list,
                    None => library::playlist_create(ctx, uid, &key)
                        .ok_or_else(|| AppError::BadRequest("could not create the playlist".into()))?,
                };
                let video = video_from_params(req.params).await?;
                let items = library::playlist_add(ctx, &list.id, video.clone())
                    .ok_or_else(|| AppError::BadRequest("the playlist is full".into()))?;
                json!({ "action": "add", "playlist": list, "video": video, "count": items.len() })
            }
            "remove" => {
                let list = find(&which()?)?;
                let id = req.params.param_str("video_id").or_else(|| req.params.param_str("item_id"))
                    .ok_or_else(|| AppError::BadRequest("video_id required".into()))?;
                let removed = library::playlist_remove(ctx, &list.id, &id);
                json!({ "action": "remove", "playlist": list, "removed": removed })
            }
            "play" => {
                let list = find(&which()?)?;
                let videos: Vec<Video> = library::playlist_items(ctx, &list.id).into_iter().map(|i| i.video).collect();
                if videos.is_empty() {
                    return Ok(ActionOutcome::error("youtube_playlists", "That playlist is empty."));
                }
                library::queue_replace(ctx, uid, &videos);
                let next = library::queue_next(ctx, uid);
                if let Some(item) = &next {
                    library::record(ctx, uid, item.video.clone());
                }
                json!({ "action": "play", "playlist": list, "play": next.map(|i| i.video), "count": videos.len() })
            }
            other => return Err(AppError::BadRequest(format!("unknown action {other}"))),
        };
        Ok(ActionOutcome::ok("youtube_playlists", data))
    }
}

#[cfg(test)]
mod library_tool_tests {
    use super::*;

    #[test]
    fn library_tools_are_documented() {
        assert!(YoutubeHistory.doc_fragment().is_some());
        assert!(YoutubeQueue.doc_fragment().is_some());
        assert!(YoutubePlaylists.doc_fragment().is_some());
    }

    #[test]
    fn actions_default_and_normalize() {
        assert_eq!(action_of(&json!({}), "list"), "list");
        assert_eq!(action_of(&json!({"action": " ADD "}), "list"), "add");
    }
}
