//! The desktop search API (`services/local_search`).
//!
//! - `GET /api/search/local?q=`: the user's matches, grouped by source on the
//!   client; starts a background refresh when the index is stale.
//! - `GET /api/search/local/status`: what the index holds, per source, and
//!   whether a refresh is running (Settings > Launcher).
//! - `POST /api/search/local/rebuild`: forget the user's index and build it
//!   again from scratch.
//! - `POST /api/search/items`: a plugin's changes, with its host token (the
//!   token names the plugin, like `/api/notify`).
//!
//! Changing `search.settings` through `PUT /api/preferences` applies the
//! choice at once (`preferences.rs`).

use axum::extract::{ConnectInfo, Extension, Query, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use shiny_plugin_protocol as proto;
use std::net::SocketAddr;

use crate::api::AppState;
use crate::errors::AppError;
use crate::models::Traveler;
use crate::services::local_search;

#[derive(Deserialize)]
pub struct SearchQuery {
    #[serde(default)]
    q: String,
}

/// GET /api/search/local?q=
pub async fn search(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Value>, AppError> {
    let home = local_search::home_for(&state, &traveler);
    local_search::refresh(&state, &traveler.id, home, false);
    let text: String = query.q.chars().take(200).collect();
    let hits = local_search::search(&state, &traveler.id, &text).await?;
    Ok(Json(json!({
        "success": true,
        "data": { "hits": hits, "indexing": local_search::is_indexing(&traveler.id) },
    })))
}

/// GET /api/search/local/status
pub async fn status(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
) -> Result<Json<Value>, AppError> {
    let home = local_search::home_for(&state, &traveler);
    local_search::refresh(&state, &traveler.id, home, false);
    let counts: serde_json::Map<String, Value> =
        local_search::store::counts(&state.pool, &traveler.id)
            .await?
            .into_iter()
            .map(|(source, n)| (source, json!(n)))
            .collect();
    let sources: Vec<Value> = state
        .plugins
        .searchable()
        .into_iter()
        .map(|(name, _, level)| json!({ "name": name, "default": level }))
        .collect();
    Ok(Json(json!({
        "success": true,
        "data": {
            "indexing": local_search::is_indexing(&traveler.id),
            "counts": counts,
            "sources": sources,
        },
    })))
}

/// POST /api/search/local/rebuild
pub async fn rebuild(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
) -> Result<Json<Value>, AppError> {
    if local_search::is_indexing(&traveler.id) {
        return Ok(Json(
            json!({ "success": true, "data": { "indexing": true } }),
        ));
    }
    local_search::store::clear_user(&state.pool, &traveler.id).await?;
    let home = local_search::home_for(&state, &traveler);
    local_search::refresh(&state, &traveler.id, home, true);
    Ok(Json(
        json!({ "success": true, "data": { "indexing": true } }),
    ))
}

fn reply(status: StatusCode, message: &str) -> Response {
    (
        status,
        Json(json!({ "success": false, "data": null, "error": message })),
    )
        .into_response()
}

/// POST /api/search/items
pub async fn items(State(state): State<AppState>, request: Request) -> Response {
    let local = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .is_some_and(|c| crate::api::remote::is_local(&c.0, request.headers()));
    let presented = request
        .headers()
        .get(proto::HOST_TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let Some(plugin) = presented
        .as_deref()
        .and_then(crate::api::notify::plugin_for_token)
        .filter(|_| local)
    else {
        return reply(StatusCode::UNAUTHORIZED, "unknown plugin token");
    };
    let bytes = match axum::body::to_bytes(request.into_body(), 32 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(_) => return reply(StatusCode::PAYLOAD_TOO_LARGE, "update too large"),
    };
    let update: proto::SearchUpdate = match serde_json::from_slice(&bytes) {
        Ok(update) => update,
        Err(error) => {
            return reply(
                StatusCode::BAD_REQUEST,
                &format!("unreadable update: {error}"),
            )
        }
    };
    match local_search::apply_update(&state, &plugin, update).await {
        Ok(()) => Json(json!({ "success": true, "data": null, "error": null })).into_response(),
        Err(AppError::BadRequest(message)) => reply(StatusCode::BAD_REQUEST, &message),
        Err(error) => {
            tracing::warn!("search update from '{plugin}': {error}");
            reply(
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not store the update",
            )
        }
    }
}
