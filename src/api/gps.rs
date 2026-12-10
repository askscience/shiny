//! Host GPS API: the latest gpsd fix for the Traveler window's "host"
//! position source. `available` is true only for a real fix younger than
//! 30 s ([`crate::services::gpsd`]); there is no invented position.

use axum::extract::State;
use axum::Json;
use serde_json::Value;

use crate::api::AppState;

/// GET /api/gps
pub async fn current(State(state): State<AppState>) -> Json<Value> {
    let snap = state.gpsd.snapshot().await;
    Json(serde_json::json!({ "success": true, "data": snap }))
}
