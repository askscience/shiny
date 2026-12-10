//! Live turn-by-turn guidance, one per traveller, kept in memory.
//!
//! The Traveler window plans with `GET /api/map/directions` (the answer is
//! remembered here so a route can be picked by index), starts guidance with
//! `POST /api/navigate/guide`, then reports every position to
//! `POST /api/navigate/progress`. The arithmetic is
//! [`shiny_osm::guidance::Guide`]; this module adds the per-traveller state
//! and the detour: off the route for two reports, it asks for a new route
//! from where the traveller is (at most every 8 seconds).

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use shiny_osm::guidance::{Fix, Guide, Progress};

use crate::errors::AppError;
use crate::services::osm::{Avoid, Directions, DirectionsRequest, OsmService};
use crate::services::position::{self, Report};
use shiny_osm::DirectionsRoute;

const REROUTE_EVERY: Duration = Duration::from_secs(8);

#[derive(Debug, Clone, Serialize)]
pub struct Destination {
    pub lat: f64,
    pub lon: f64,
    pub name: String,
}

struct Active {
    guide: Guide,
    destination: Destination,
    profile: String,
    lang: String,
    avoid: Avoid,
    last_reroute: Option<Instant>,
    last: Option<Progress>,
}

struct Planned {
    directions: Directions,
    request: DirectionsRequest,
}

#[derive(Default)]
struct Store {
    active: HashMap<String, Active>,
    planned: HashMap<String, Planned>,
}

fn store() -> &'static Mutex<Store> {
    static STORE: OnceLock<Mutex<Store>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(Store::default()))
}

/// Remember the traveller's last planned directions (for `route_index`).
pub fn remember_plan(traveler: &str, request: &DirectionsRequest, directions: &Directions) {
    if let Ok(mut s) = store().lock() {
        s.planned.insert(traveler.to_string(), Planned { directions: directions.clone(), request: request.clone() });
    }
}

/// What the window needs to draw a guidance session.
#[derive(Debug, Clone, Serialize)]
pub struct GuideView {
    pub route: DirectionsRoute,
    pub destination: Destination,
    pub profile: String,
    pub instructions_lang: String,
    pub progress: Option<Progress>,
}

/// How a guidance session is asked for.
pub struct StartRequest {
    /// Pick this route of the last planned directions.
    pub route_index: Option<usize>,
    pub from: Option<(f64, f64)>,
    pub to: Option<Destination>,
    pub profile: String,
    pub lang: String,
    pub avoid: Avoid,
}

pub async fn start(osm: &OsmService, traveler: &str, req: StartRequest) -> Result<GuideView, AppError> {
    let planned = req.route_index.and_then(|i| {
        let s = store().lock().ok()?;
        let p = s.planned.get(traveler)?;
        let route = p.directions.routes.get(i)?.clone();
        Some((route, p.request.clone(), p.directions.instructions_lang.clone()))
    });
    let (route, request, lang) = match planned {
        Some(found) => found,
        None => {
            let to = req.to.as_ref().ok_or_else(|| AppError::BadRequest("no destination".into()))?;
            let from = req.from.ok_or_else(|| AppError::BadRequest("no starting position".into()))?;
            let mut request = DirectionsRequest::new(from, (to.lat, to.lon), &req.profile);
            request.lang = req.lang.clone();
            request.avoid = req.avoid.clone();
            let directions = osm.directions(&request).await?;
            let lang = directions.instructions_lang.clone();
            let route = directions.routes.into_iter().next().ok_or_else(|| AppError::NotFound("no route found".into()))?;
            (route, request, lang)
        }
    };
    let destination = req.to.unwrap_or(Destination { lat: request.to.0, lon: request.to.1, name: String::new() });
    let view = GuideView {
        route: route.clone(),
        destination: destination.clone(),
        profile: request.profile.to_string(),
        instructions_lang: lang,
        progress: None,
    };
    let active = Active {
        guide: Guide::new(route),
        destination,
        profile: request.profile.to_string(),
        lang: request.lang.clone(),
        avoid: request.avoid.clone(),
        last_reroute: None,
        last: None,
    };
    store().lock().map_err(|_| AppError::Internal("guidance lock".into()))?.active.insert(traveler.to_string(), active);
    Ok(view)
}

/// Where to draw the traveller: on the route while on it (turned with the
/// road), else the steady position.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct Puck {
    pub lat: f64,
    pub lon: f64,
    pub heading: Option<f64>,
    pub speed: f64,
    pub still: bool,
}

/// Snapped onto the route until the guide says the traveller left it (two
/// reports far off), so one stray report never pulls the puck off the road.
fn puck(p: &Progress, steady: &shiny_osm::smooth::Steady) -> Puck {
    if p.off_route {
        return Puck { lat: steady.lat, lon: steady.lon, heading: steady.heading, speed: steady.speed, still: steady.still };
    }
    let heading = if steady.still { steady.heading.or(Some(p.route_bearing)) } else { Some(p.route_bearing) };
    Puck { lat: p.snapped[1], lon: p.snapped[0], heading, speed: steady.speed, still: steady.still }
}

/// The answer to a position report.
#[derive(Debug, Clone, Serialize)]
pub struct ProgressView {
    #[serde(flatten)]
    pub progress: Progress,
    /// Where to draw the traveller.
    pub position: Puck,
    /// A new route after a detour (draw it instead of the old one).
    pub route: Option<DirectionsRoute>,
    pub rerouting: bool,
}

pub async fn progress(osm: &OsmService, traveler: &str, report: Report) -> Result<ProgressView, AppError> {
    // The guide follows the steady position, not the raw report; the
    // report's own error still says how far off the route is too far.
    let steady = position::steady(traveler, report);
    let fix = Fix { lat: steady.lat, lon: steady.lon, speed: Some(steady.speed), accuracy: report.accuracy };
    // Decide under the lock, ask for a new route without it.
    let detour = {
        let mut s = store().lock().map_err(|_| AppError::Internal("guidance lock".into()))?;
        let active = s.active.get_mut(traveler).ok_or_else(|| AppError::NotFound("no guidance".into()))?;
        let p = active.guide.update(fix);
        active.last = Some(p.clone());
        let due = p.off_route && !p.arrived && active.last_reroute.is_none_or(|t| t.elapsed() >= REROUTE_EVERY);
        if !due {
            return Ok(ProgressView { position: puck(&p, &steady), progress: p, route: None, rerouting: false });
        }
        active.last_reroute = Some(Instant::now());
        let mut request = DirectionsRequest::new((fix.lat, fix.lon), (active.destination.lat, active.destination.lon), &active.profile);
        request.lang = active.lang.clone();
        request.avoid = active.avoid.clone();
        (request, p)
    };
    let (request, old) = detour;
    let route = match osm.directions(&request).await {
        Ok(d) => d.routes.into_iter().next(),
        Err(e) => {
            tracing::debug!("reroute failed: {e}");
            None
        }
    };
    let Some(route) = route else {
        return Ok(ProgressView { position: puck(&old, &steady), progress: old, route: None, rerouting: true });
    };
    let mut s = store().lock().map_err(|_| AppError::Internal("guidance lock".into()))?;
    let active = s.active.get_mut(traveler).ok_or_else(|| AppError::NotFound("no guidance".into()))?;
    active.guide = Guide::new(route.clone());
    let p = active.guide.update(fix);
    active.last = Some(p.clone());
    Ok(ProgressView { position: puck(&p, &steady), progress: p, route: Some(route), rerouting: false })
}

pub fn current(traveler: &str) -> Option<GuideView> {
    let s = store().lock().ok()?;
    let a = s.active.get(traveler)?;
    Some(GuideView {
        route: a.guide.route.clone(),
        destination: a.destination.clone(),
        profile: a.profile.clone(),
        instructions_lang: a.lang.clone(),
        progress: a.last.clone(),
    })
}

pub fn stop(traveler: &str) {
    if let Ok(mut s) = store().lock() {
        s.active.remove(traveler);
    }
}
