use serde::{Deserialize, Serialize};

/// Turn-by-turn session the navigator UI consumes. Mirrors core's
/// `services::navigation::NavigationSession` field for field (core re-parses
/// the plugin's JSON into its own type).
#[derive(Serialize, Deserialize, Clone, Debug)]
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
    // Deconstructed `RouteStep` to keep SDK self-contained.
    pub steps: Vec<RouteStepDto>,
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

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct RouteStepDto {
    pub distance: f64,
    pub duration: f64,
    pub instruction: String,
    /// depart, arrive, continue, turn, slight, sharp, uturn, merge, ramp,
    /// fork, roundabout, ferry, stay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// left, right or straight.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verbal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verbal_alert: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub street: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub begin: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bearing_after: Option<f64>,
}
