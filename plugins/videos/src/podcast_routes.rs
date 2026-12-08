//! Video podcast routes: a starter shelf, search (iTunes, video feeds
//! only), one show with its episodes, and the user's subscriptions.
//!
//! A show is `{ id, feed_url, title, author, artwork, description, genre,
//! page_url, license, latest_at, episode_count, episodes? }`; an episode is
//! a Discover video (`podcast:<feed key>/<guid key>`, `kind: "video"`,
//! `stream_url` the enclosure) that `POST /discover/resolve` turns into a
//! row like any other.

use std::sync::Arc;

use axum::extract::Request;
use serde::Deserialize;
use serde_json::json;

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_query, user_id, RouteHandler, RouteSpec};
use shiny_plugin_sdk::services::PluginCtx;

use crate::discover::podcast::{self, Show};
use crate::discover::{feed, DVideo};
use crate::routes::json_body;

pub fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/videos/podcasts/featured", "podcast_featured"),
        RouteSpec::get("/api/videos/podcasts/search", "podcast_search"),
        RouteSpec::get("/api/videos/podcasts/show", "podcast_show"),
        RouteSpec::get("/api/videos/podcasts/subscriptions", "podcast_subscriptions"),
        RouteSpec::post("/api/videos/podcasts/subscribe", "podcast_subscribe"),
        RouteSpec::post("/api/videos/podcasts/unsubscribe", "podcast_unsubscribe"),
    ]
}

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "podcast_featured" => featured(),
        "podcast_search" => search(),
        "podcast_show" => show(ctx),
        "podcast_subscriptions" => subscriptions(ctx),
        "podcast_subscribe" => subscribe(ctx),
        "podcast_unsubscribe" => unsubscribe(ctx),
        _ => return None,
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ListQuery {
    q: Option<String>,
    url: Option<String>,
    id: Option<String>,
    limit: Option<usize>,
    episodes: Option<usize>,
}

/// The starter shows, each with its newest episodes.
fn featured() -> RouteHandler {
    bridged_route(move |req: Request| async move {
        user_id(&req)?;
        let (q, _) = take_query::<ListQuery>(req).await?;
        let per = q.episodes.unwrap_or(3).clamp(0, 20);
        let urls = podcast::STARTERS.iter().map(|(_, u)| u.to_string()).collect();
        let mut shows = podcast::open_many(urls, per).await;
        shows.sort_by_key(|x| std::cmp::Reverse(x.latest_at));
        Ok(ok(json!({ "shows": shows, "count": shows.len() })))
    })
}

fn search() -> RouteHandler {
    bridged_route(move |req: Request| async move {
        user_id(&req)?;
        let (q, _) = take_query::<ListQuery>(req).await?;
        let term: String = q.q.unwrap_or_default().trim().chars().take(200).collect();
        let shows = podcast::search(&term, q.limit.unwrap_or(20)).await?;
        Ok(ok(json!({ "query": term, "shows": shows, "count": shows.len() })))
    })
}

/// A feed URL from `url`, or a known show's `id`.
fn feed_url(ctx: &PluginCtx, url: Option<String>, id: Option<String>) -> Result<String, AppError> {
    if let Some(u) = url.map(|u| u.trim().to_string()).filter(|u| !u.is_empty()) {
        if u.len() > 2000 || !(u.starts_with("https://") || u.starts_with("http://")) {
            return Err(AppError::BadRequest("not a feed URL".into()));
        }
        return Ok(u);
    }
    let id = id.unwrap_or_default();
    podcast::url_from_db(ctx.db(), id.trim()).ok_or_else(|| AppError::NotFound("unknown podcast".into()))
}

/// One show with its video episodes, newest first.
fn show(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<ListQuery>(req).await?;
            let url = feed_url(&ctx, q.url, q.id)?;
            let show = podcast::open(&url, q.limit.unwrap_or(50).clamp(1, 300)).await?;
            podcast::ensure_schema(ctx.db());
            podcast::save_feed(ctx.db(), &show);
            let subscribed = podcast::is_subscribed(ctx.db(), &uid, &show.id);
            Ok(ok(json!({ "show": show, "subscribed": subscribed })))
        }
    })
}

/// The user's shows (each with its newest episodes; a feed that does not
/// answer keeps what was stored) and their newest episodes together.
fn subscriptions(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<ListQuery>(req).await?;
            let per = q.episodes.unwrap_or(3).clamp(0, 20);
            let stored = podcast::subscriptions(ctx.db(), &uid)?;
            let fresh = podcast::open_many(stored.iter().map(|s| s.feed_url.clone()).collect(), 10).await;
            let mut latest: Vec<DVideo> = fresh.iter().flat_map(|s| s.episodes.iter().cloned()).collect();
            latest.sort_by_key(|x| std::cmp::Reverse(x.published));
            latest.truncate(q.limit.unwrap_or(30).clamp(1, 100));
            let shows: Vec<Show> = stored
                .into_iter()
                .map(|s| match fresh.iter().find(|f| f.id == s.id) {
                    Some(f) => Show { episodes: f.episodes.iter().take(per).cloned().collect(), ..f.clone() },
                    None => s,
                })
                .collect();
            Ok(ok(json!({ "shows": shows, "latest": latest, "count": shows.len() })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SubBody {
    url: Option<String>,
    id: Option<String>,
}

/// Follow a show by feed URL (pasted or from search). Only video feeds.
fn subscribe(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: SubBody = json_body(req).await?;
            let url = feed_url(&ctx, b.url, b.id)?;
            let show = podcast::open(&url, 3).await?;
            podcast::subscribe(ctx.db(), &uid, &show)?;
            Ok(ok(json!({ "show": show, "subscribed": true })))
        }
    })
}

fn unsubscribe(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let b: SubBody = json_body(req).await?;
            let key = match (b.id.filter(|i| !i.trim().is_empty()), b.url.filter(|u| !u.trim().is_empty())) {
                (Some(id), _) => id.trim().to_string(),
                (None, Some(url)) => feed::key_of(&url),
                _ => return Err(AppError::BadRequest("id or url required".into())),
            };
            let removed = podcast::unsubscribe(ctx.db(), &uid, &key)?;
            Ok(ok(json!({ "removed": removed })))
        }
    })
}
