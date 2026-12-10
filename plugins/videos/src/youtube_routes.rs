//! YouTube routes: search, the personal home (topic chips and a shelf per
//! topic), one topic's videos, "up next" for the playing video, and the
//! watch report that teaches the ranker and stores the video as a row
//! (history, favourites and lists then take it like any other video).
//!
//! Every item is `{ id: "youtube:<id>", kind: "youtube", video_id, title,
//! channel, duration, duration_s, thumbnail, embed_url, page_url }`.

use std::sync::Arc;

use axum::extract::Request;
use futures::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_query, user_id, RouteHandler, RouteSpec};
use shiny_plugin_sdk::services::PluginCtx;

use crate::discover::youtube::{self, VideoResult};
use crate::discover::youtube_suggest::{self as suggest, Seed};
use crate::library;
use crate::routes::{home_of, json_body};

pub fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/videos/youtube/search", "youtube_search"),
        RouteSpec::get("/api/videos/youtube/home", "youtube_home"),
        RouteSpec::get("/api/videos/youtube/topic", "youtube_topic"),
        RouteSpec::get("/api/videos/youtube/suggest", "youtube_suggest"),
        RouteSpec::post("/api/videos/youtube/watched", "youtube_watched"),
        RouteSpec::post("/api/videos/youtube/forget", "youtube_forget"),
    ]
}

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    // A child's account: YouTube's results carry no reliable age rating, so
    // the window offers the other sources only. (The YouTube plugin itself
    // is rated and follows the family rules and the country's law.)
    if shiny_plugin_sdk::services::is_family_child() && tag.starts_with("youtube_") {
        return Some(bridged_route(|_req: Request| async {
            Err::<axum::response::Response, _>(AppError::BadRequest(
                "family: YouTube is off on a child's account".into(),
            ))
        }));
    }
    let ctx = ctx.clone();
    Some(match tag {
        "youtube_search" => search(ctx),
        "youtube_home" => home(ctx),
        "youtube_topic" => topic(ctx),
        "youtube_suggest" => suggest_route(ctx),
        "youtube_watched" => watched(ctx),
        "youtube_forget" => forget(ctx),
        _ => return None,
    })
}

fn clean(s: Option<String>, n: usize) -> String {
    s.unwrap_or_default().trim().chars().take(n).collect()
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SearchQuery {
    q: Option<String>,
    limit: Option<usize>,
}

/// A search is a strong topic signal: it feeds the home's chips.
fn search(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<SearchQuery>(req).await?;
            let query = clean(q.q, 200);
            if query.is_empty() {
                return Err(AppError::BadRequest("q required".into()));
            }
            suggest::record_query(ctx.db(), &uid, &query);
            let results = youtube::search(&query, q.limit.unwrap_or(20).clamp(1, 40)).await?;
            Ok(ok(json!({ "query": query, "results": youtube::items(&results), "count": results.len() })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct HomeQuery {
    per_topic: Option<usize>,
    max_topics: Option<usize>,
}

/// The home: the user's topic chips (most used first) and a ranked shelf
/// per topic, fetched five at a time (searches are cached, so coming back
/// is quick). A user the ranker knows nothing about gets trending.
fn home(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<HomeQuery>(req).await?;
            let per = q.per_topic.unwrap_or(12).clamp(1, 24);
            let max = q.max_topics.unwrap_or(8).clamp(1, 20);
            suggest::ensure_loaded(ctx.db(), &uid);

            let chips = suggest::categories(&uid, 20);
            let names: Vec<String> = chips.iter().take(max).map(|c| c.name.clone()).collect();
            let fetches = names.into_iter().enumerate().map(|(i, name)| {
                let uid = uid.clone();
                async move {
                    let videos = suggest::videos_for(&uid, &name, per).await.unwrap_or_default();
                    (i, name, videos)
                }
            });
            let mut got: Vec<(usize, String, Vec<VideoResult>)> = futures::stream::iter(fetches).buffer_unordered(5).collect().await;
            got.sort_by_key(|(i, _, _)| *i);
            let mut sections: Vec<Json> = got
                .into_iter()
                .filter(|(_, _, v)| !v.is_empty())
                .map(|(_, topic, v)| json!({ "topic": topic, "kind": "topic", "videos": youtube::items(&v) }))
                .collect();

            // "Up next" from the last watch leads when there is one.
            if let Some(last) = suggest::recent(&uid, 1).into_iter().next() {
                let history = suggest::recent(&uid, 12);
                let mut candidates = Vec::new();
                for query in suggest::queries_for(&last) {
                    if let Ok(mut hits) = youtube::search(&query, 12).await {
                        candidates.append(&mut hits);
                    }
                }
                let ranked = suggest::rank(&last, &history, candidates, per);
                if !ranked.is_empty() {
                    sections.insert(0, json!({ "topic": last.title, "kind": "because", "videos": youtube::items(&ranked) }));
                }
            }
            if sections.is_empty() {
                if let Ok((videos, seed)) = suggest::trending(per).await {
                    sections.push(json!({ "topic": seed.title, "kind": "trending", "videos": youtube::items(&videos) }));
                }
            }
            let recent: Vec<Json> = suggest::recent(&uid, 20)
                .into_iter()
                .filter(|s| youtube::valid_id(&s.video_id))
                .map(|s| json!({ "id": format!("youtube:{}", s.video_id), "video_id": s.video_id, "title": s.title, "channel": s.channel }))
                .collect();
            Ok(ok(json!({ "chips": chips, "sections": sections, "recent": recent, "count": sections.len() })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct TopicQuery {
    name: Option<String>,
    limit: Option<usize>,
}

/// One chip's videos. Records nothing: browsing is not watching.
fn topic(_ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| async move {
        let uid = user_id(&req)?;
        let (q, _) = take_query::<TopicQuery>(req).await?;
        let name = clean(q.name, 200);
        let videos = suggest::videos_for(&uid, &name, q.limit.unwrap_or(24)).await?;
        Ok(ok(json!({ "topic": name, "results": youtube::items(&videos), "count": videos.len() })))
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SuggestQuery {
    video: Option<String>,
    video_id: Option<String>,
    title: Option<String>,
    channel: Option<String>,
    limit: Option<usize>,
}

/// "Up next" for the playing video (or, with no seed, the last watch, the
/// strongest topic, then trending). The seed counts as a watch.
fn suggest_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<SuggestQuery>(req).await?;
            let video = clean(q.video.or(q.video_id), 40);
            let video = video.strip_prefix("youtube:").unwrap_or(&video).to_string();
            let seed = Seed {
                video_id: if youtube::valid_id(&video) { video } else { String::new() },
                title: clean(q.title, 300),
                channel: clean(q.channel, 200),
            };
            let (results, seed) = suggest::suggest(ctx.db(), &uid, Some(seed), q.limit.unwrap_or(12)).await?;
            Ok(ok(json!({
                "results": youtube::items(&results),
                "count": results.len(),
                "based_on": { "video_id": seed.video_id, "title": seed.title, "channel": seed.channel },
            })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WatchBody {
    id: Option<String>,
    video_id: Option<String>,
    title: Option<String>,
    channel: Option<String>,
    duration: Option<String>,
    thumbnail: Option<String>,
}

/// The window started a YouTube video: the ranker learns from it and the
/// video becomes the user's row (played now), so Recently watched,
/// favourites and lists take it. Answers the row.
fn watched(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let b: WatchBody = json_body(req).await?;
            let raw = clean(b.video_id.or(b.id), 40);
            let vid = raw.strip_prefix("youtube:").unwrap_or(&raw).to_string();
            if !youtube::valid_id(&vid) {
                return Err(AppError::BadRequest("video_id required".into()));
            }
            let hit = VideoResult {
                video_id: vid.clone(),
                title: clean(b.title, 300),
                channel: clean(b.channel, 200),
                duration: clean(b.duration, 20),
                thumbnail: Some(clean(b.thumbnail, 500)).filter(|t| t.starts_with("https://")),
            };
            let mut v = hit.dvideo();
            if v.title.is_empty() {
                // Nothing to show or learn from: ask YouTube for the title.
                if let Ok(d) = youtube::detail(&vid).await {
                    v = d;
                }
            }
            let db = ctx.db();
            suggest::record_watch(db, &uid, &Seed { video_id: vid, title: v.title.clone(), channel: v.author.clone() });
            let row = crate::discover::store(db, &uid, &v)?;
            library::played(db, &uid, &row)?;
            let item = library::item(db, &uid, &row)?.ok_or_else(|| AppError::NotFound("video not found".into()))?;
            Ok(ok(json!({ "video": item.json(&home) })))
        }
    })
}

/// Forget what the ranker learnt (the rows in history stay).
fn forget(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            suggest::forget(ctx.db(), &uid);
            Ok(ok(json!({ "forgotten": true })))
        }
    })
}
