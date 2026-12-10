//! Turn-by-turn guidance API for the Traveler window
//! ([`crate::services::guidance`]): start a session on a planned route (or a
//! destination), report positions, read the session back after a reload,
//! stop it.

use axum::extract::State;
use axum::{Extension, Json};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::api::AppState;
use crate::errors::AppError;
use crate::models::Traveler;
use crate::services::guidance::{self, Destination, StartRequest};
use crate::services::position::Report;
use crate::services::osm::Avoid;

#[derive(Deserialize)]
pub struct Point {
    pub lat: f64,
    pub lon: f64,
    #[serde(default)]
    pub name: String,
}

#[derive(Deserialize)]
pub struct GuideBody {
    /// A route of the last `GET /api/map/directions` answer.
    pub route_index: Option<usize>,
    pub from: Option<Point>,
    pub to: Option<Point>,
    pub profile: Option<String>,
    pub lang: Option<String>,
    /// Comma list of `tolls`, `highways`, `ferries`.
    pub avoid: Option<String>,
}

fn valid(lat: f64, lon: f64) -> bool {
    lat.is_finite() && lon.is_finite() && (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon)
}

/// POST /api/navigate/guide
pub async fn start(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
    Json(body): Json<GuideBody>,
) -> Result<Json<Value>, AppError> {
    if body.from.as_ref().is_some_and(|p| !valid(p.lat, p.lon)) || body.to.as_ref().is_some_and(|p| !valid(p.lat, p.lon)) {
        return Err(AppError::BadRequest("invalid coordinates".into()));
    }
    let req = StartRequest {
        route_index: body.route_index,
        from: body.from.map(|p| (p.lat, p.lon)),
        to: body.to.map(|p| Destination { lat: p.lat, lon: p.lon, name: p.name }),
        profile: body.profile.unwrap_or_else(|| "car".into()),
        lang: body.lang.unwrap_or_else(|| "en".into()),
        avoid: Avoid::parse(body.avoid.as_deref().unwrap_or("")),
    };
    let view = guidance::start(&state.osm, &traveler.id, req).await?;
    Ok(Json(json!({ "success": true, "data": view })))
}

#[derive(Deserialize)]
pub struct ProgressBody {
    pub lat: f64,
    pub lon: f64,
    pub speed: Option<f64>,
    pub accuracy: Option<f64>,
    /// Course over ground from the receiver, degrees.
    pub heading: Option<f64>,
}

impl ProgressBody {
    pub fn report(&self) -> Report {
        let finite = |v: Option<f64>| v.filter(|x| x.is_finite());
        Report { lat: self.lat, lon: self.lon, accuracy: finite(self.accuracy), speed: finite(self.speed), heading: finite(self.heading) }
    }
}

/// POST /api/navigate/progress
pub async fn progress(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
    Json(body): Json<ProgressBody>,
) -> Result<Json<Value>, AppError> {
    if !valid(body.lat, body.lon) {
        return Err(AppError::BadRequest("invalid coordinates".into()));
    }
    let view = guidance::progress(&state.osm, &traveler.id, body.report()).await?;
    Ok(Json(json!({ "success": true, "data": view })))
}

/// GET /api/navigate/guide
pub async fn current(Extension(traveler): Extension<Traveler>) -> Json<Value> {
    Json(json!({ "success": true, "data": guidance::current(&traveler.id) }))
}

/// POST /api/navigate/stop
pub async fn stop(Extension(traveler): Extension<Traveler>) -> Json<Value> {
    guidance::stop(&traveler.id);
    Json(json!({ "success": true }))
}
