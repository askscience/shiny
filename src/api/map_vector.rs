//! `GET /api/map/vector/*path` — OpenFreeMap vector map assets (styles,
//! TileJSON, `.pbf` tiles, glyphs, sprites) fetched by the server and cached
//! on disk.
//!
//! OpenFreeMap (`tiles.openfreemap.org`) is free and keyless. The web UI
//! loads the style from `/api/map/vector/styles/<name>` and rewrites every
//! `https://tiles.openfreemap.org/` URL it meets to `/api/map/vector/` with
//! MapLibre's `transformRequest`; this proxy never rewrites JSON bodies.
//! Only a fixed set of path shapes is forwarded (see [`classify`]), and
//! bytes are always served decoded (upstream gzip is undone here).

use std::io::Read;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

use axum::extract::Path;
use axum::http::header;
use axum::response::{IntoResponse, Response};
use axum::Extension;
use tokio::sync::Semaphore;

use crate::errors::AppError;
use crate::models::Traveler;

const UPSTREAM: &str = "https://tiles.openfreemap.org";
const STYLES: &[&str] = &["liberty", "positron", "dark", "bright", "fiord"];
const DAY: Duration = Duration::from_secs(24 * 3600);
const MONTH: Duration = Duration::from_secs(30 * 24 * 3600);

/// What a request path asks for, with how long a cached copy stays fresh.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Asset {
    Style,
    TileJson,
    Tile,
    Font,
    SpriteJson,
    Png,
}

impl Asset {
    fn content_type(self) -> &'static str {
        match self {
            Asset::Style | Asset::TileJson | Asset::SpriteJson => "application/json",
            Asset::Tile | Asset::Font => "application/x-protobuf",
            Asset::Png => "image/png",
        }
    }
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(concat!("Shiny/", env!("CARGO_PKG_VERSION"), " (traveler map)"))
            .timeout(Duration::from_secs(20))
            .build()
            .unwrap_or_default()
    })
}

fn downloads() -> &'static Semaphore {
    static SLOTS: OnceLock<Semaphore> = OnceLock::new();
    SLOTS.get_or_init(|| Semaphore::new(6))
}

/// `$XDG_CACHE_HOME/shiny/map-vector`, else `~/.cache/shiny/map-vector`
/// (next to the raster `map-tiles` cache).
fn cache_dir() -> PathBuf {
    std::env::var_os("XDG_CACHE_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .unwrap_or_else(|| PathBuf::from(".cache"))
        .join("shiny")
        .join("map-vector")
}

fn safe_segment(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && s.len() <= 128
        && s.chars().all(|c| c.is_ascii_alphanumeric() || " _-.,@".contains(c))
}

fn is_dated_build(s: &str) -> bool {
    // e.g. `20251231_001001_pt`.
    s.len() >= 15 && s[..8].bytes().all(|b| b.is_ascii_digit()) && s.as_bytes()[8] == b'_'
}

fn is_tile_coords(z: &str, x: &str, y: &str, ext: &str) -> bool {
    let Some(y) = y.strip_suffix(ext) else { return false };
    match (z.parse::<u32>(), x.parse::<u32>(), y.parse::<u32>()) {
        (Ok(z), Ok(x), Ok(y)) if z <= 22 => x < (1u32 << z) && y < (1u32 << z),
        _ => false,
    }
}

/// Validate a request path and say what it is with its freshness window.
/// Anything outside the allowed shapes is `None` (served as 404).
pub fn classify(path: &str) -> Option<(Asset, Duration)> {
    if path.starts_with('/') || path.contains('\\') || path.contains("//") {
        return None;
    }
    let segs: Vec<&str> = path.split('/').collect();
    if !segs.iter().all(|s| safe_segment(s)) {
        return None;
    }
    match segs.as_slice() {
        ["styles", name] if STYLES.contains(name) => Some((Asset::Style, DAY)),
        ["planet"] => Some((Asset::TileJson, DAY)),
        ["planet", build, z, x, y] if is_tile_coords(z, x, y, ".pbf") => {
            Some((Asset::Tile, if is_dated_build(build) { MONTH } else { DAY }))
        }
        ["planet", ..] if !path.ends_with(".pbf") => Some((Asset::TileJson, DAY)),
        ["fonts", _stack, range] => {
            let (a, b) = range.strip_suffix(".pbf")?.split_once('-')?;
            (a.parse::<u32>().is_ok() && b.parse::<u32>().is_ok()).then_some((Asset::Font, MONTH))
        }
        ["sprites", .., last] if last.ends_with(".json") => Some((Asset::SpriteJson, MONTH)),
        ["sprites", .., last] if last.ends_with(".png") => Some((Asset::Png, MONTH)),
        // The styles' low-zoom shaded-relief raster layer.
        ["natural_earth", set, z, x, y] if safe_segment(set) && is_tile_coords(z, x, y, ".png") => {
            Some((Asset::Png, MONTH))
        }
        _ => None,
    }
}

/// Cache file for a validated path. Extensionless names (`styles/liberty`,
/// `planet`) get `.json` so `planet` the file and `planet/` the folder of
/// tiles never collide.
fn cache_path(path: &str) -> PathBuf {
    let last = path.rsplit('/').next().unwrap_or(path);
    let mut p = cache_dir().join(path);
    if !last.contains('.') {
        p.set_extension("json");
    }
    p
}

fn upstream_url(path: &str) -> String {
    let encoded: Vec<String> = path
        .split('/')
        .map(|s| shiny_plugin_sdk::services::percent_encode(s))
        .collect();
    format!("{UPSTREAM}/{}", encoded.join("/"))
}

fn respond(asset: Asset, fresh_for: Duration, bytes: Vec<u8>) -> Response {
    let cache = format!("private, max-age={}", fresh_for.as_secs().min(7 * 24 * 3600));
    (
        [
            (header::CONTENT_TYPE, asset.content_type().to_string()),
            (header::CACHE_CONTROL, cache),
        ],
        bytes,
    )
        .into_response()
}

pub async fn asset(
    Extension(_traveler): Extension<Traveler>,
    Path(path): Path<String>,
) -> Result<Response, AppError> {
    let path = path.trim_start_matches('/').to_string();
    let (asset, fresh_for) =
        classify(&path).ok_or_else(|| AppError::NotFound("map asset not found".into()))?;
    let file = cache_path(&path);

    let cached = tokio::fs::read(&file).await.ok();
    let fresh = tokio::fs::metadata(&file)
        .await
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .is_some_and(|age| age < fresh_for);
    if let (Some(bytes), true) = (&cached, fresh) {
        return Ok(respond(asset, fresh_for, bytes.clone()));
    }

    match fetch(&path).await {
        Ok(bytes) => {
            if let Some(parent) = file.parent() {
                let _ = tokio::fs::create_dir_all(parent).await;
            }
            // Unique temp name: parallel requests for one asset never clash.
            let mut tmp = file.clone().into_os_string();
            tmp.push(format!(".{:08x}.part", rand::random::<u32>()));
            if tokio::fs::write(&tmp, &bytes).await.is_ok() {
                let _ = tokio::fs::rename(&tmp, &file).await;
            }
            Ok(respond(asset, fresh_for, bytes))
        }
        // Offline or refused: a stale copy beats a blank map.
        Err(err) => match cached {
            Some(bytes) => Ok(respond(asset, fresh_for, bytes)),
            None => Err(err),
        },
    }
}

/// Undo gzip if upstream sent it anyway (OpenFreeMap stores tiles gzipped).
pub fn decode_body(bytes: Vec<u8>, gzip_header: bool) -> Vec<u8> {
    if gzip_header || bytes.starts_with(&[0x1f, 0x8b]) {
        let mut out = Vec::with_capacity(bytes.len() * 2);
        if flate2::read::MultiGzDecoder::new(&bytes[..]).read_to_end(&mut out).is_ok() {
            return out;
        }
    }
    bytes
}

async fn fetch(path: &str) -> Result<Vec<u8>, AppError> {
    let _slot = downloads()
        .acquire()
        .await
        .map_err(|_| AppError::Internal("map downloads closed".into()))?;
    let resp = client()
        .get(upstream_url(path))
        .header(header::ACCEPT_ENCODING, "identity")
        .send()
        .await?;
    if !resp.status().is_success() {
        tracing::debug!("map vector {path}: OpenFreeMap answered {}", resp.status());
        return Err(AppError::NotFound("map asset unavailable".into()));
    }
    let gzip = resp
        .headers()
        .get(header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("gzip"));
    Ok(decode_body(resp.bytes().await?.to_vec(), gzip))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_only_known_shapes() {
        assert_eq!(classify("styles/liberty"), Some((Asset::Style, DAY)));
        assert_eq!(classify("styles/fiord"), Some((Asset::Style, DAY)));
        assert_eq!(classify("styles/evil"), None);
        assert_eq!(classify("planet"), Some((Asset::TileJson, DAY)));
        assert_eq!(
            classify("planet/20251231_001001_pt/14/8710/5921.pbf"),
            Some((Asset::Tile, MONTH))
        );
        assert_eq!(classify("planet/latest/14/8710/5921.pbf"), Some((Asset::Tile, DAY)));
        assert_eq!(classify("planet/20251231_001001_pt/2/9/0.pbf"), None);
        assert_eq!(classify("fonts/Noto Sans Regular/0-255.pbf"), Some((Asset::Font, MONTH)));
        assert_eq!(classify("fonts/Noto Sans Regular/abc.pbf"), None);
        assert_eq!(classify("sprites/ofm_f384/ofm@2x.json"), Some((Asset::SpriteJson, MONTH)));
        assert_eq!(classify("sprites/ofm_f384/ofm.png"), Some((Asset::Png, MONTH)));
        assert_eq!(classify("sprites/ofm_f384/ofm.svg"), None);
        assert_eq!(classify("natural_earth/ne2sr/2/1/1.png"), Some((Asset::Png, MONTH)));
    }

    #[test]
    fn rejects_traversal_and_junk() {
        for bad in [
            "",
            "/planet",
            "planet/../styles/liberty",
            "sprites/../../etc/passwd.json",
            "sprites/./ofm.json",
            "styles//liberty",
            "fonts/a\\b/0-255.pbf",
            "planet?x=1",
            "fonts/Noto%2F..%2F/0-255.pbf",
            "other/thing",
        ] {
            assert_eq!(classify(bad), None, "{bad}");
        }
    }

    #[test]
    fn cache_paths_do_not_collide() {
        assert!(cache_path("planet").ends_with("map-vector/planet.json"));
        assert!(cache_path("styles/dark").ends_with("map-vector/styles/dark.json"));
        assert!(cache_path("planet/b/1/0/0.pbf").ends_with("map-vector/planet/b/1/0/0.pbf"));
    }

    #[test]
    fn encodes_upstream_segments() {
        assert_eq!(
            upstream_url("fonts/Noto Sans Regular/0-255.pbf"),
            "https://tiles.openfreemap.org/fonts/Noto%20Sans%20Regular/0-255.pbf"
        );
    }

    #[test]
    fn gunzips_when_needed() {
        use std::io::Write;
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        enc.write_all(b"\x1a\x02hi").unwrap();
        let gz = enc.finish().unwrap();
        assert_eq!(decode_body(gz.clone(), true), b"\x1a\x02hi");
        assert_eq!(decode_body(gz, false), b"\x1a\x02hi");
        assert_eq!(decode_body(b"\x1a\x02hi".to_vec(), false), b"\x1a\x02hi");
    }
}
