//! Discover routes: the sources and their views, a page of videos, and the
//! step that turns chosen videos into playable rows.

use std::sync::Arc;

use axum::extract::Request;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_query, user_id, RouteHandler, RouteSpec};
use shiny_plugin_sdk::services::PluginCtx;

use crate::discover::{self, Query, Source, SOURCES};
use crate::routes::{home_of, ids_of, items_json, json_body};

pub fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/videos/discover/sources", "discover_sources"),
        RouteSpec::get("/api/videos/discover/browse", "discover_browse"),
        RouteSpec::post("/api/videos/discover/resolve", "discover_resolve"),
    ]
}

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "discover_sources" => sources(),
        "discover_browse" => browse(),
        "discover_resolve" => resolve(ctx),
        _ => return None,
    })
}

fn sources() -> RouteHandler {
    bridged_route(move |req: Request| async move {
        user_id(&req)?;
        let list: Vec<Json> = SOURCES
            .iter()
            .map(|s| json!({ "id": s.key(), "name": s.name(), "views": s.views() }))
            .collect();
        Ok(ok(json!({ "sources": list })))
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct BrowseQuery {
    source: Option<String>,
    view: Option<String>,
    q: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
}

fn browse() -> RouteHandler {
    bridged_route(move |req: Request| async move {
        user_id(&req)?;
        let (q, _) = take_query::<BrowseQuery>(req).await?;
        let source = q.source.as_deref().map(|s| Source::parse(s).ok_or_else(|| AppError::BadRequest(format!("unknown source {s}"))));
        let source = match source {
            Some(s) => s?,
            None => Source::Archive,
        };
        let query = Query {
            view: q.view.unwrap_or_default(),
            query: q.q.unwrap_or_default().chars().take(200).collect(),
            limit: q.limit.unwrap_or(24),
            offset: q.offset.unwrap_or(0),
        };
        let page = discover::browse(source, &query).await?;
        Ok(ok(serde_json::to_value(&page).unwrap_or_else(|_| json!({}))))
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ResolveBody {
    ids: Json,
}

/// Discover ids → rows the player opens like files (`stream_url` points at
/// `/api/videos/stream/:id`, which redirects to the source).
fn resolve(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let home = home_of(&req, &uid);
            let b: ResolveBody = json_body(req).await?;
            let ids = ids_of(&b.ids);
            if ids.is_empty() {
                return Err(AppError::BadRequest("no ids".into()));
            }
            let (items, failed) = discover::resolve(ctx.db(), &uid, &ids).await?;
            if items.is_empty() {
                return Err(AppError::NotFound("these videos could not be opened".into()));
            }
            Ok(ok(json!({ "videos": items_json(&items, &home), "failed": failed })))
        }
    })
}
