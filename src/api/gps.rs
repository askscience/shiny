//! Host GPS API: the latest gpsd fix for the Traveler window's "host"
//! position source. `available` is true only for a real fix younger than
//! 30 s ([`crate::services::gpsd`]); there is no invented position.

use axum::extract::State;
use axum::{Extension, Json};
use serde_json::Value;

use crate::api::guidance::ProgressBody;
use crate::api::AppState;
use crate::errors::AppError;
use crate::models::Traveler;
use crate::services::position;

/// GET /api/gps
pub async fn current(State(state): State<AppState>) -> Json<Value> {
    let snap = state.gpsd.snapshot().await;
    Json(serde_json::json!({ "success": true, "data": snap }))
}

/// POST /api/gps/smooth — one raw report in (`lat`, `lon`, and when known
/// `accuracy`, `speed`, `heading`), the steady position to draw out
/// ([`crate::services::position`]).
pub async fn smooth(Extension(traveler): Extension<Traveler>, Json(body): Json<ProgressBody>) -> Result<Json<Value>, AppError> {
    if !(body.lat.is_finite() && body.lon.is_finite() && (-90.0..=90.0).contains(&body.lat) && (-180.0..=180.0).contains(&body.lon)) {
        return Err(AppError::BadRequest("invalid coordinates".into()));
    }
    let steady = position::steady(&traveler.id, body.report());
    Ok(Json(serde_json::json!({ "success": true, "data": steady })))
}
