//! Physical keyboard settings API: layout and key repeat of Settings →
//! Keyboard. Reads are open to any authenticated client (a remote one is told
//! the host is unavailable); a change is accepted only from the local machine,
//! like the pointer panel. See `services/hw_keyboard.rs`.

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, State};
use axum::Json;
use serde_json::Value;

use crate::api::AppState;
use crate::errors::AppError;

/// GET /api/physical-keyboard
pub async fn status(State(state): State<AppState>, headers: axum::http::HeaderMap) -> Json<Value> {
    let data = crate::api::remote::gate_host_status(state.hw_keyboard.status().await, &headers);
    Json(serde_json::json!({ "success": true, "data": data }))
}

/// PUT /api/physical-keyboard — e.g. `{ "layout": "it" }`, `{ "repeat_delay": 300 }`;
/// `null` returns an option to the system's own.
pub async fn update(
    State(state): State<AppState>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: axum::http::HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, AppError> {
    if !remote.ip().is_loopback() || crate::api::remote::is_remote(&headers) {
        return Err(AppError::Unauthorized(
            "keyboard changes are only allowed from the local machine".into(),
        ));
    }
    let data = state.hw_keyboard.update(body).await.map_err(AppError::BadRequest)?;
    Ok(Json(serde_json::json!({ "success": true, "data": data })))
}
