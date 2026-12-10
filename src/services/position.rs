//! The steady position of each traveller: every raw GPS report the Traveler
//! window receives (the phone's own GPS or the computer's) goes through one
//! [`shiny_osm::smooth::Smoother`] per traveller, outside navigation
//! (`POST /api/gps/smooth`) and during it (`POST /api/navigate/progress`),
//! so the puck neither trembles standing still nor jumps on a bad report.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use shiny_osm::smooth::{Raw, Smoother, Steady};

struct Store {
    clock: Instant,
    travelers: HashMap<String, Smoother>,
}

fn store() -> &'static Mutex<Store> {
    static STORE: OnceLock<Mutex<Store>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(Store { clock: Instant::now(), travelers: HashMap::new() }))
}

/// A raw report, without its time (the server's clock gives it).
#[derive(Debug, Clone, Copy, Default)]
pub struct Report {
    pub lat: f64,
    pub lon: f64,
    pub accuracy: Option<f64>,
    pub speed: Option<f64>,
    pub heading: Option<f64>,
}

/// Feed one report; the steady position to draw.
pub fn steady(traveler: &str, r: Report) -> Steady {
    let mut s = match store().lock() {
        Ok(s) => s,
        Err(poisoned) => poisoned.into_inner(),
    };
    let t = s.clock.elapsed().as_secs_f64();
    let raw = Raw { lat: r.lat, lon: r.lon, accuracy: r.accuracy, speed: r.speed, heading: r.heading, t };
    s.travelers.entry(traveler.to_string()).or_default().update(raw)
}
