//! Host GPS through gpsd: keeps the latest TPV fix in memory for
//! `GET /api/gps` (the Traveler window's "host" position source).
//!
//! The connection is retried with a growing pause (5 s up to 60 s), so a
//! receiver plugged in later is picked up. There is no invented position:
//! without gpsd, or without a 2D/3D fix, the snapshot has no fix. A moving
//! test position is available only on request (`SHINY_GPS_MOCK=1`).

use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::Mutex;

/// A fix this old is no longer reported.
const FIX_MAX_AGE: Duration = Duration::from_secs(30);

#[derive(Debug, Clone)]
pub struct GpsPosition {
    pub latitude: f64,
    pub longitude: f64,
    pub altitude: Option<f64>,
    /// Metres per second.
    pub speed: Option<f64>,
    /// Degrees from true north.
    pub heading: Option<f64>,
    /// Horizontal error estimate in metres, when gpsd gives one.
    pub accuracy: Option<f64>,
    pub timestamp: String,
}

#[derive(Default)]
struct State {
    fix: Option<(GpsPosition, Instant)>,
    connected: bool,
    mock: bool,
}

/// What `GET /api/gps` reports.
#[derive(Debug, Clone, serde::Serialize)]
pub struct GpsSnapshot {
    /// A real (or requested mock) fix younger than 30 s.
    pub available: bool,
    pub connected: bool,
    pub mock: bool,
    pub fix: Option<FixJson>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct FixJson {
    pub lat: f64,
    pub lon: f64,
    pub alt: Option<f64>,
    pub speed: Option<f64>,
    pub heading: Option<f64>,
    pub accuracy: Option<f64>,
    pub time: String,
    pub age_ms: u64,
}

#[derive(Clone)]
pub struct GpsdService {
    host: String,
    port: u16,
    state: Arc<Mutex<State>>,
}

impl GpsdService {
    pub fn new(host: String, port: u16) -> Self {
        Self { host, port, state: Arc::new(Mutex::new(State::default())) }
    }

    pub async fn start(&self) {
        self.start_tracked().await;
    }

    pub async fn start_tracked(&self) -> Option<tokio::task::JoinHandle<()>> {
        let state = self.state.clone();
        if std::env::var("SHINY_GPS_MOCK").map(|v| v == "1").unwrap_or(false) {
            tracing::info!("GPS: SHINY_GPS_MOCK=1, reporting a moving test position");
            return Some(tokio::spawn(mock_loop(state)));
        }
        let addr = format!("{}:{}", self.host, self.port);
        Some(tokio::spawn(async move {
            let mut pause = Duration::from_secs(5);
            let mut warned = false;
            loop {
                match TcpStream::connect(&addr).await {
                    Ok(stream) => {
                        tracing::info!("Connected to gpsd at {}", addr);
                        warned = false;
                        pause = Duration::from_secs(5);
                        state.lock().await.connected = true;
                        read_stream(stream, &state).await;
                        let mut s = state.lock().await;
                        s.connected = false;
                        s.fix = None;
                    }
                    Err(e) => {
                        if !warned {
                            tracing::info!("gpsd not reachable at {} ({}); host GPS off, retrying", addr, e);
                            warned = true;
                        }
                    }
                }
                tokio::time::sleep(pause).await;
                pause = (pause * 2).min(Duration::from_secs(60));
            }
        }))
    }

    pub async fn is_connected(&self) -> bool {
        self.state.lock().await.connected
    }

    pub async fn snapshot(&self) -> GpsSnapshot {
        let s = self.state.lock().await;
        let fix = s.fix.as_ref().and_then(|(p, at)| {
            let age = at.elapsed();
            (age <= FIX_MAX_AGE).then(|| FixJson {
                lat: p.latitude,
                lon: p.longitude,
                alt: p.altitude,
                speed: p.speed,
                heading: p.heading,
                accuracy: p.accuracy,
                time: p.timestamp.clone(),
                age_ms: age.as_millis() as u64,
            })
        });
        GpsSnapshot { available: fix.is_some(), connected: s.connected, mock: s.mock, fix }
    }
}

async fn read_stream(stream: TcpStream, state: &Arc<Mutex<State>>) {
    let (reader, mut writer) = stream.into_split();
    if let Err(e) = writer.write_all(b"?WATCH={\"enable\":true,\"json\":true}\n").await {
        tracing::warn!("gpsd watch command failed: {}", e);
        return;
    }
    let mut lines = BufReader::new(reader).lines();
    loop {
        match lines.next_line().await {
            Ok(Some(line)) => {
                if let Some(update) = parse_tpv(&line) {
                    state.lock().await.fix = update.map(|p| (p, Instant::now()));
                }
            }
            Ok(None) => {
                tracing::info!("gpsd connection closed");
                return;
            }
            Err(e) => {
                tracing::warn!("gpsd read error: {}", e);
                return;
            }
        }
    }
}

async fn mock_loop(state: Arc<Mutex<State>>) {
    let (mut lat, mut lon) = (45.4642_f64, 9.19_f64);
    {
        let mut s = state.lock().await;
        s.mock = true;
        s.connected = true;
    }
    loop {
        lat += 0.00008;
        lon += 0.00005;
        let pos = GpsPosition {
            latitude: lat,
            longitude: lon,
            altitude: Some(120.0),
            speed: Some(9.0),
            heading: Some(32.0),
            accuracy: Some(8.0),
            timestamp: chrono::Utc::now().to_rfc3339(),
        };
        state.lock().await.fix = Some((pos, Instant::now()));
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

/// `None` for lines that are not TPV reports; `Some(None)` for a TPV
/// without a usable fix (mode below 2), which clears the last one.
fn parse_tpv(line: &str) -> Option<Option<GpsPosition>> {
    if !line.contains("\"TPV\"") {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(line).ok()?;
    if v.get("class").and_then(|c| c.as_str()) != Some("TPV") {
        return None;
    }
    let mode = v.get("mode").and_then(|m| m.as_i64()).unwrap_or(0);
    let (Some(lat), Some(lon)) = (
        v.get("lat").and_then(|x| x.as_f64()),
        v.get("lon").and_then(|x| x.as_f64()),
    ) else {
        return Some(None);
    };
    if mode < 2 {
        return Some(None);
    }
    let num = |k: &str| v.get(k).and_then(|x| x.as_f64());
    let accuracy = match (num("eph"), num("epx"), num("epy")) {
        (Some(h), _, _) => Some(h),
        (None, Some(x), Some(y)) => Some(x.max(y)),
        _ => None,
    };
    Some(Some(GpsPosition {
        latitude: lat,
        longitude: lon,
        altitude: num("altMSL").or_else(|| num("alt")),
        speed: num("speed"),
        heading: num("track"),
        accuracy,
        timestamp: v
            .get("time")
            .and_then(|t| t.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| chrono::Utc::now().to_rfc3339()),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tpv_with_fix() {
        let p = parse_tpv(r#"{"class":"TPV","mode":3,"lat":45.1,"lon":9.2,"track":90.5,"speed":3.0,"eph":6.0,"time":"2026-12-10T10:00:00Z"}"#)
            .unwrap()
            .unwrap();
        assert_eq!(p.latitude, 45.1);
        assert_eq!(p.heading, Some(90.5));
        assert_eq!(p.accuracy, Some(6.0));
    }

    #[test]
    fn tpv_without_fix_clears() {
        assert!(parse_tpv(r#"{"class":"TPV","mode":1}"#).unwrap().is_none());
        assert!(parse_tpv(r#"{"class":"SKY","satellites":[]}"#).is_none());
    }
}
