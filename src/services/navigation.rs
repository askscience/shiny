use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::errors::AppError;
use crate::services::osm::{OsmService, RouteStep};

#[derive(Serialize, Deserialize, Clone)]
pub struct NavigationSession {
    pub destination: String,
    pub to_lat: f64,
    pub to_lon: f64,
    /// `[lat, lon]` points (legacy Leaflet order).
    pub geometry: Vec<[f64; 2]>,
    /// The same points as `[lon, lat]` (MapLibre/GeoJSON order). Step
    /// `begin`/`end` index both arrays.
    #[serde(default)]
    pub route_geometry: Vec<[f64; 2]>,
    pub steps: Vec<RouteStep>,
    pub distance_km: f64,
    pub duration_min: f64,
    pub profile: String,
    /// `valhalla` or `osrm` (OSRM steps have an empty `instruction`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// UI language the instructions are written in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions_lang: Option<String>,
}

fn param_str(params: &Value, key: &str) -> Option<String> {
    params.get(key).and_then(|v| v.as_str()).map(String::from)
}

fn param_f64(params: &Value, key: &str) -> Option<f64> {
    params.get(key).and_then(|v| v.as_f64())
}

/// Geocode (if needed), route from GPS → destination, return navigator payload.
/// `params.lang` (UI language code) picks the instruction language.
pub async fn build_navigation_session(
    osm: &OsmService,
    from_lat: f64,
    from_lon: f64,
    params: &Value,
) -> Result<NavigationSession, AppError> {
    let profile = shiny_osm::route_profile(params.get("profile").and_then(|v| v.as_str()));
    let lang = param_str(params, "lang").unwrap_or_else(|| "en".into());

    let (to_lat, to_lon, dest_name) = if let Some(dest) = param_str(params, "destination") {
        let place = osm.geocode_near(&dest, from_lat, from_lon, Some(8)).await?;
        (place.lat, place.lon, crate::services::osm::place_label(&place))
    } else {
        let to_lat = param_f64(params, "to_lat")
            .ok_or_else(|| AppError::BadRequest("destination or to_lat/to_lon required".into()))?;
        let to_lon = param_f64(params, "to_lon")
            .ok_or_else(|| AppError::BadRequest("to_lon required".into()))?;
        let name = param_str(params, "name")
            .unwrap_or_else(|| format!("{:.4}, {:.4}", to_lat, to_lon));
        (to_lat, to_lon, name)
    };

    let route = osm
        .route_in(from_lat, from_lon, to_lat, to_lon, profile, &lang)
        .await?;

    Ok(NavigationSession {
        destination: dest_name,
        to_lat,
        to_lon,
        geometry: route.geometry,
        route_geometry: route.route_geometry,
        steps: route.steps,
        distance_km: route.total_distance_meters / 1000.0,
        duration_min: route.total_duration_seconds / 60.0,
        profile: profile.to_string(),
        provider: Some(route.provider),
        instructions_lang: Some(route.instructions_lang),
    })
}
