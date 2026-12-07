//! Per-user preferences API. Backs the frontend's settings, desktop/tiling
//! layout, plugin window layout, assistant name/model — every user has an
//! isolated key/value space in `user_preferences` (scoped by user_id).

use axum::extract::{Extension, State};
use axum::Json;
use serde_json::Value;

use crate::api::AppState;
use crate::errors::AppError;
use crate::models::Traveler;

/// GET /api/preferences — all key/value pairs for the current user.
pub async fn get_preferences(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
) -> Result<Json<Value>, AppError> {
    let data = crate::services::preferences::PreferenceStore::new(&state.pool)
        .list(&traveler.id)
        .await?;
    Ok(Json(serde_json::json!({ "success": true, "data": data })))
}

/// PUT /api/preferences — upsert an object of key/value pairs for the current
/// user. Values are stored as strings (the frontend JSON-encodes structured
/// values such as workspaces and the tiling layout).
pub async fn put_preferences(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, AppError> {
    crate::services::preferences::PreferenceStore::new(&state.pool)
        .put(&traveler.id, &body)
        .await?;
    if let Some(value) = body.get(crate::services::ai_switch::PREF_KEY) {
        crate::services::ai_switch::on_preference_change(value);
    }
    // What the desktop search may keep changed: apply it now (what is no
    // longer allowed leaves the index before this returns).
    if body
        .get(crate::services::local_search::settings::KEY)
        .is_some()
    {
        let home = crate::services::local_search::home_for(&state, &traveler);
        crate::services::local_search::apply_settings(&state, &traveler.id, home).await?;
    }

    Ok(Json(serde_json::json!({ "success": true })))
}
