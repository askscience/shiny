//! YouTube plugin REST routes — served through the plugin's `RouteSpec`s.

use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, RouteHandler, ok, user_id, take_query};
use shiny_plugin_sdk::services::PluginCtx;

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    match tag {
        "yt_search" => Some(yt_search(ctx)),
        "yt_suggest" => Some(yt_suggest(ctx)),
        "yt_categories" => Some(yt_categories(ctx)),
        "yt_home" => Some(yt_home(ctx)),
        other => library_handle(&ctx, other),
    }
}
fn yt_search(_ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize)]
    struct SearchQuery {
        q: String,
    }

    bridged_route(move |req: axum::extract::Request| {
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<SearchQuery>(req).await?;
            let query = q.q.trim().to_string();
            if query.is_empty() {
                return Err(AppError::BadRequest("q required".into()));
            }
            // A search is a strong category signal — it feeds the homepage chips.
            crate::suggest::remember_query(&uid, &query);
            let results = crate::youtube_client::search(&query, 12).await?;
            // `{ results, count }` — the shape the AI tool and the window both
            // read. (This used to return a bare array, which is why the in-tile
            // search always said "no videos found".)
            let count = results.len();
            Ok(ok(json!({ "results": results, "count": count })))
        }
    })
}

/// Category chips for the YouTube window's idle homepage. Ranked by how much
/// the user watches/searches each topic — most-used first, at most 20.
fn yt_categories(_ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize)]
    struct CatsQuery {
        limit: Option<usize>,
    }

    bridged_route(move |req: axum::extract::Request| {
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<CatsQuery>(req).await?;
            let categories = crate::suggest::categories(&uid, q.limit.unwrap_or(20));
            let count = categories.len();
            Ok(ok(json!({ "categories": categories, "count": count })))
        }
    })
}

/// The idle homepage: a shelf of videos per category, most-watched first.
/// Categories are fetched concurrently (bounded) and search results are
/// cached, so re-opening the window is quick.
fn yt_home(_ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize)]
    struct HomeQuery {
        per_category: Option<usize>,
        max_categories: Option<usize>,
    }

    bridged_route(move |req: axum::extract::Request| {
        async move {
            use futures::StreamExt;

            let uid = user_id(&req)?;
            let (q, _) = take_query::<HomeQuery>(req).await?;
            let per = q.per_category.unwrap_or(12).clamp(1, 24);
            let max = q.max_categories.unwrap_or(20).clamp(1, 20);

            let cats = crate::suggest::categories(&uid, max);
            let names: Vec<String> = cats.into_iter().map(|c| c.name).collect();
            let uid_ref = uid.as_str();
            let fetches = names.into_iter().enumerate().map(|(i, name)| async move {
                let videos = crate::suggest::videos_for(uid_ref, &name, per)
                    .await
                    .unwrap_or_default();
                (i, name, videos)
            });
            let mut got: Vec<(usize, String, Vec<crate::youtube_client::VideoResult>)> =
                futures::stream::iter(fetches)
                    .buffer_unordered(5)
                    .collect()
                    .await;
            got.sort_by_key(|(i, _, _)| *i); // keep the category ranking

            let mut sections: Vec<Value> = got
                .into_iter()
                .filter(|(_, _, videos)| !videos.is_empty())
                .map(|(_, category, videos)| {
                    json!({ "category": category, "count": videos.len(), "videos": videos })
                })
                .collect();

            // Brand-new user: no categories yet, so show what's trending.
            if sections.is_empty() {
                if let Ok((videos, seed)) = crate::suggest::suggest(&uid, None, per).await {
                    if !videos.is_empty() {
                        sections.push(json!({
                            "category": seed.title,
                            "count": videos.len(),
                            "videos": videos,
                        }));
                    }
                }
            }

            let count = sections.len();
            Ok(ok(json!({ "sections": sections, "count": count })))
        }
    })
}

/// Recommended videos for the YouTube window's "Up next" rail. The seed is the
/// video currently playing; with no seed the ranking falls back to the user's
/// most recent watch. Asking for suggestions also records the seed as watched.
fn yt_suggest(_ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize)]
    struct SuggestQuery {
        video_id: Option<String>,
        title: Option<String>,
        query: Option<String>,
        channel: Option<String>,
        limit: Option<usize>,
    }

    bridged_route(move |req: axum::extract::Request| {
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<SuggestQuery>(req).await?;
            let limit = q.limit.unwrap_or(12).clamp(1, 24);
            let seed = crate::suggest::Seed {
                video_id: q.video_id.unwrap_or_default(),
                title: q.title.or(q.query).unwrap_or_default(),
                channel: q.channel.unwrap_or_default(),
            };
            let (results, seed) = crate::suggest::suggest(&uid, Some(seed), limit).await?;
            let count = results.len();
            Ok(ok(json!({
                "results": results,
                "count": count,
                "based_on": {
                    "video_id": seed.video_id,
                    "title": seed.title,
                    "channel": seed.channel,
                },
            })))
        }
    })
}

/* ── Library: history, queue, playlists (src/library.rs) ──────────── */

use crate::library::{self, Video};

async fn json_body<T: serde::de::DeserializeOwned>(req: axum::extract::Request) -> Result<T, AppError> {
    let bytes = axum::body::to_bytes(req.into_body(), 256 * 1024)
        .await
        .map_err(|e| AppError::BadRequest(format!("could not read body: {e}")))?;
    serde_json::from_slice(&bytes).map_err(|e| AppError::BadRequest(format!("invalid body: {e}")))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct LibraryBody {
    /// A row id, a video id or a playlist id/name, depending on the route.
    id: Option<String>,
    item_id: Option<String>,
    name: Option<String>,
    video: Option<Video>,
    next: Option<bool>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct LibraryQuery {
    id: Option<String>,
    limit: Option<i64>,
}

fn need(value: Option<String>, what: &str) -> Result<String, AppError> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .ok_or_else(|| AppError::BadRequest(format!("{what} required")))
}

fn need_video(video: Option<Video>) -> Result<Video, AppError> {
    video
        .and_then(Video::clean)
        .ok_or_else(|| AppError::BadRequest("video with a valid video_id required".into()))
}

/// Library routes, by tag. Every route answers for the signed-in user only.
pub fn library_handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    let tag = tag.to_string();
    if !tag.starts_with("yt_lib_") {
        return None;
    }
    Some(bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        let tag = tag.clone();
        async move {
            let uid = user_id(&req)?;
            let get = req.method() == axum::http::Method::GET;
            let (query, req) = take_query::<LibraryQuery>(req).await?;
            let body: LibraryBody = if get { LibraryBody::default() } else { json_body(req).await? };
            let data = match tag.as_str() {
                "yt_lib_history" => json!({ "history": library::history(&ctx, &uid, query.limit.unwrap_or(100)) }),
                "yt_lib_history_add" => {
                    // The window's suggestions request already feeds the
                    // ranker, so only the history row is written here.
                    let video = need_video(body.video)?;
                    json!({ "entry": library::record(&ctx, &uid, video) })
                }
                "yt_lib_history_remove" => {
                    json!({ "removed": library::history_remove(&ctx, &uid, &need(body.id, "id")?) })
                }
                "yt_lib_history_clear" => json!({ "cleared": library::history_clear(&ctx, &uid) }),
                "yt_lib_queue" => json!({ "queue": library::queue(&ctx, &uid) }),
                "yt_lib_queue_add" => {
                    let video = need_video(body.video)?;
                    let queue = library::queue_add(&ctx, &uid, video, body.next.unwrap_or(false))
                        .ok_or_else(|| AppError::BadRequest("the queue is full".into()))?;
                    json!({ "queue": queue })
                }
                "yt_lib_queue_next" => {
                    let next = library::queue_next(&ctx, &uid);
                    json!({ "next": next, "queue": library::queue(&ctx, &uid) })
                }
                "yt_lib_queue_remove" => {
                    let removed = library::queue_remove(&ctx, &uid, &need(body.id, "id")?);
                    json!({ "removed": removed, "queue": library::queue(&ctx, &uid) })
                }
                "yt_lib_queue_clear" => json!({ "cleared": library::queue_clear(&ctx, &uid), "queue": [] }),
                "yt_lib_playlists" => json!({ "playlists": library::playlists(&ctx, &uid) }),
                "yt_lib_playlist_create" => {
                    let list = library::playlist_create(&ctx, &uid, &need(body.name, "name")?)
                        .ok_or_else(|| AppError::BadRequest("could not create the playlist".into()))?;
                    json!({ "playlist": list })
                }
                "yt_lib_playlist_rename" => {
                    let list = library::playlist_rename(&ctx, &uid, &need(body.id, "id")?, &need(body.name, "name")?)
                        .ok_or_else(|| AppError::NotFound("playlist not found".into()))?;
                    json!({ "playlist": list })
                }
                "yt_lib_playlist_delete" => {
                    json!({ "deleted": library::playlist_delete(&ctx, &uid, &need(body.id, "id")?) })
                }
                "yt_lib_playlist_items" => {
                    let list = library::find_playlist(&ctx, &uid, &need(query.id, "id")?)
                        .ok_or_else(|| AppError::NotFound("playlist not found".into()))?;
                    let items = library::playlist_items(&ctx, &list.id);
                    json!({ "playlist": list, "items": items })
                }
                "yt_lib_playlist_add" => {
                    let list = library::find_playlist(&ctx, &uid, &need(body.id, "id")?)
                        .ok_or_else(|| AppError::NotFound("playlist not found".into()))?;
                    let items = library::playlist_add(&ctx, &list.id, need_video(body.video)?)
                        .ok_or_else(|| AppError::BadRequest("the playlist is full".into()))?;
                    json!({ "playlist": library::find_playlist(&ctx, &uid, &list.id), "items": items })
                }
                "yt_lib_playlist_remove" => {
                    let list = library::find_playlist(&ctx, &uid, &need(body.id, "id")?)
                        .ok_or_else(|| AppError::NotFound("playlist not found".into()))?;
                    let removed = library::playlist_remove(&ctx, &list.id, &need(body.item_id, "item_id")?);
                    json!({ "removed": removed, "items": library::playlist_items(&ctx, &list.id) })
                }
                "yt_lib_playlist_play" => {
                    let list = library::find_playlist(&ctx, &uid, &need(body.id, "id")?)
                        .ok_or_else(|| AppError::NotFound("playlist not found".into()))?;
                    let videos: Vec<Video> =
                        library::playlist_items(&ctx, &list.id).into_iter().map(|i| i.video).collect();
                    library::queue_replace(&ctx, &uid, &videos);
                    let next = library::queue_next(&ctx, &uid);
                    json!({ "playlist": list, "next": next, "queue": library::queue(&ctx, &uid) })
                }
                _ => return Err(AppError::NotFound("unknown library route".into())),
            };
            Ok(ok(data))
        }
    }))
}
