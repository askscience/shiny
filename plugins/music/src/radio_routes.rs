//! The Radio section's routes: station search (Radio Browser), the "now
//! playing" ICY metadata proxy the window polls while a station plays
//! (browsers cannot read Shoutcast/Icecast metadata directly), the track's
//! artwork, and the user's favourite and recent stations.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::response::IntoResponse;
use serde::{Deserialize, Serialize};
use serde_json::json;

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, RouteHandler, user_id, take_query};
use shiny_plugin_sdk::services::PluginCtx;

const MAX_METADATA_READ: usize = 64 * 1024 + 4080;

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    match tag {
        "radio_nowplaying" => Some(nowplaying(ctx)),
        "radio_search" => Some(search(ctx)),
        "radio_artwork" => Some(artwork()),
        "radio_stations" => Some(stations(ctx)),
        "radio_played" => Some(played(ctx)),
        "radio_favorite" => Some(favorite(ctx)),
        _ => None,
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct StationsQuery {
    list: String,
    limit: Option<i64>,
}

/// `GET /api/music/radio/stations?list=favorites|recent`
fn stations(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<StationsQuery>(req).await?;
            let list = if q.list == "favorites" { "favorites" } else { "recent" };
            let stations = crate::store::stations(ctx.db(), &uid, list, q.limit.unwrap_or(60))?;
            Ok(axum::Json(json!({ "success": true, "data": { "stations": stations } })).into_response())
        }
    })
}

/// `POST /api/music/radio/played` with the station: it joins the recent list.
fn played(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let station: crate::store::StationInfo = crate::routes::json_body(req).await?;
            crate::store::station_played(ctx.db(), &uid, &station)?;
            Ok(axum::Json(json!({ "success": true, "data": { "ok": true } })).into_response())
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct FavoriteBody {
    station: crate::store::StationInfo,
    on: Option<bool>,
}

/// `POST /api/music/radio/favorite` `{ station, on }`.
fn favorite(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body: FavoriteBody = crate::routes::json_body(req).await?;
            let on = body.on.unwrap_or(true);
            crate::store::set_station_favorite(ctx.db(), &uid, &body.station, on)?;
            Ok(axum::Json(json!({ "success": true, "data": { "favorite": on } })).into_response())
        }
    })
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct SearchQuery {
    q: String,
    /// A Radio Browser tag (`jazz`, `news`).
    tag: String,
    /// An ISO 3166-1 alpha-2 country code.
    country: String,
    limit: Option<u32>,
    offset: Option<u32>,
}

/// The station grid: Radio Browser through the plugin's client, the same
/// hosts, ranking (votes, broken streams hidden) and User-Agent as the AI's
/// `music_radio_search`. An empty query lists the most voted stations. Each
/// station says whether the user keeps it as a favourite.
fn search(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
        let uid = user_id(&req)?;
        let (q, _) = take_query::<SearchQuery>(req).await?;
        let term = q.q.trim().to_string();
        let stations = crate::radio_browser::RadioBrowserClient::new()
            .search(&crate::radio_browser::StationQuery {
                name: Some(term.as_str()).filter(|t| !t.is_empty()),
                tag: Some(q.tag.trim()).filter(|t| !t.is_empty() && t.len() <= 40),
                countrycode: Some(q.country.trim()).filter(|t| !t.is_empty()),
                limit: q.limit.unwrap_or(24).clamp(1, 100),
                offset: q.offset.unwrap_or(0),
                ..Default::default()
            })
            .await?;
        let favorites = crate::store::favorite_station_ids(ctx.db(), &uid).unwrap_or_default();
        let stations: Vec<serde_json::Value> = stations
            .iter()
            .map(|s| {
                let mut v = serde_json::to_value(s).unwrap_or_default();
                v["favorite"] = json!(favorites.contains(&s.stationuuid));
                v
            })
            .collect();
        Ok(axum::Json(json!({ "success": true, "data": { "stations": stations } })).into_response())
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ArtworkQuery {
    title: String,
}

/// The now-playing track as artist and title, and its cover art (MusicBrainz
/// → Cover Art Archive, see `artwork.rs`).
fn artwork() -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        let _uid = user_id(&req)?;
        let (q, _) = take_query::<ArtworkQuery>(req).await?;
        let raw: String = q.title.chars().take(300).collect();
        let (artist, title) = crate::artwork::split_track_title(&raw);
        let cover = crate::artwork::cover_for(artist.as_deref(), &title).await;
        Ok(axum::Json(json!({ "success": true, "data": { "artist": artist, "title": title, "artwork": cover } })).into_response())
    })
}

#[derive(Deserialize)]
struct NowPlayingQuery {
    url: String,
}

#[derive(Serialize, Clone)]
struct NowPlayingData {
    title: Option<String>,
    station_name: Option<String>,
}

/// The window polls every 20 s; a slightly longer TTL turns every other poll
/// into a cache hit and avoids a fresh DNS + TCP + TLS + ICY read each time.
const NOW_PLAYING_TTL: Duration = Duration::from_secs(25);

fn now_playing_cache() -> &'static Mutex<HashMap<String, (Instant, NowPlayingData)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, NowPlayingData)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_now_playing(url: &str) -> Option<NowPlayingData> {
    let guard = now_playing_cache().lock().ok()?;
    let (at, data) = guard.get(url)?;
    if at.elapsed() > NOW_PLAYING_TTL {
        return None;
    }
    Some(data.clone())
}

fn store_now_playing(url: &str, data: &NowPlayingData) {
    if let Ok(mut guard) = now_playing_cache().lock() {
        if guard.len() >= 32 {
            guard.retain(|_, (at, _)| at.elapsed() <= NOW_PLAYING_TTL);
        }
        guard.insert(url.to_string(), (Instant::now(), data.clone()));
    }
}

fn nowplaying(_ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        async move {
            let _uid = user_id(&req)?;
            let (q, _) = take_query::<NowPlayingQuery>(req).await?;
            let url = q.url.trim().to_string();
            if let Some(data) = cached_now_playing(&url) {
                return Ok(axum::Json(json!({ "success": true, "data": data })).into_response());
            }
            // Reject anything that isn't a public http(s) host — this endpoint
            // makes a server-side GET, so it would otherwise be an SSRF
            // vector (http://127.0.0.1, http://169.254.169.254, LAN IPs, …).
            // The returned addresses are pinned on the HTTP client below so a
            // rebinding DNS answer cannot swap in a private address.
            let pin = validate_public_stream_host(&url).await?;

            let data = tokio::time::timeout(
                std::time::Duration::from_secs(8),
                fetch_icy_metadata(&url, pin),
            )
            .await
            .unwrap_or_else(|_| Ok(NowPlayingData { title: None, station_name: None }))?;

            store_now_playing(&url, &data);
            Ok(axum::Json(json!({ "success": true, "data": data })).into_response())
        }
    })
}

/// Require the URL to be http(s) with a host that resolves exclusively to
/// globally-routable addresses, and return the checked `(host, addrs)` so the
/// caller can pin them on its HTTP client. Pinning closes the DNS-rebinding
/// TOCTOU: the name cannot re-resolve to a private address between the check
/// and the connection.
async fn validate_public_stream_host(
    url: &str,
) -> Result<Option<(String, Vec<std::net::SocketAddr>)>, AppError> {
    let parsed = reqwest::Url::parse(url)
        .map_err(|_| AppError::BadRequest("invalid stream url".into()))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(AppError::BadRequest("url must be http(s)".into()));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| AppError::BadRequest("url must include a host".into()))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AppError::BadRequest("url must not include credentials".into()));
    }
    let port = parsed.port_or_known_default().unwrap_or(80);

    let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host, port))
        .await
        .map_err(|_| AppError::BadRequest("could not resolve stream host".into()))?
        .collect();
    if addrs.is_empty() {
        return Err(AppError::BadRequest("stream host resolved to no addresses".into()));
    }
    if addrs.iter().any(|a| !is_global_ip(a.ip())) {
        return Err(AppError::BadRequest("stream host is not a public address".into()));
    }
    Ok(Some((host.to_string(), addrs)))
}

/// True when the address is globally routable. Rejects loopback, private,
/// link-local, CGNAT (100.64/10), documentation, benchmarking, and reserved
/// ranges — the SSRF surface.
fn is_global_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => ipv4_is_global(v4),
        std::net::IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(mapped) => ipv4_is_global(mapped),
            None => ipv6_is_global(v6),
        },
    }
}

fn ipv4_is_global(ip: std::net::Ipv4Addr) -> bool {
    if ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_unspecified()
    {
        return false;
    }
    let o = ip.octets();
    match o {
        // 0.0.0.0/8 "this network"
        [0, ..] => false,
        // 100.64.0.0/10 shared address space (CGNAT)
        [100, b, ..] if b & 0b1100_0000 == 0b0100_0000 => false,
        // 192.0.0.0/24 IETF protocol assignments + 192.0.2.0/24 TEST-NET-1
        [192, 0, 0, _] | [192, 0, 2, _] => false,
        // 192.88.99.0/24 6to4 relay anycast (deprecated)
        [192, 88, 99, _] => false,
        // 198.18.0.0/15 benchmarking
        [198, 18 | 19, _, _] => false,
        // 198.51.100.0/24 TEST-NET-2
        [198, 51, 100, _] => false,
        // 203.0.113.0/24 TEST-NET-3
        [203, 0, 113, _] => false,
        // 240.0.0.0/4 reserved
        [240..=255, ..] => false,
        _ => true,
    }
}

fn ipv6_is_global(ip: std::net::Ipv6Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return false;
    }
    let s = ip.segments();
    // fe80::/10 link-local, fec0::/10 (deprecated site-local)
    let top10 = s[0] & 0xffc0;
    if top10 == 0xfe80 || top10 == 0xfec0 {
        return false;
    }
    // fc00::/7 unique-local
    if (s[0] & 0xfe00) == 0xfc00 {
        return false;
    }
    // 2001:db8::/32 documentation
    if s[0] == 0x2001 && s[1] == 0x0db8 {
        return false;
    }
    true
}

async fn fetch_icy_metadata(
    url: &str,
    pin: Option<(String, Vec<std::net::SocketAddr>)>,
) -> Result<NowPlayingData, AppError> {
    let mut builder = reqwest::Client::builder()
        .user_agent(crate::artwork::USER_AGENT)
        .timeout(std::time::Duration::from_secs(6));
    if let Some((host, addrs)) = pin {
        builder = builder.resolve_to_addrs(&host, &addrs);
    }
    let client = builder.build().unwrap_or_default();

    let resp = client
        .get(url)
        .header("Icy-MetaData", "1")
        .send()
        .await?;

    let station_name = resp
        .headers()
        .get("icy-name")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let metaint: usize = resp
        .headers()
        .get("icy-metaint")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);

    let empty = || NowPlayingData { title: None, station_name: station_name.clone() };
    if metaint == 0 {
        return Ok(empty());
    }

    let to_read = metaint.saturating_add(4080).min(MAX_METADATA_READ);
    let mut buf: Vec<u8> = Vec::with_capacity(to_read.min(32 * 1024));
    let mut stream = resp.bytes_stream();

    use futures::StreamExt;
    while buf.len() < to_read {
        let Some(chunk) = stream.next().await else { break };
        let Ok(bytes) = chunk else { break };
        buf.extend_from_slice(&bytes);
        if let Some(title) = parse_stream_title(&buf, metaint) {
            return Ok(NowPlayingData { title: Some(title), station_name });
        }
    }
    Ok(empty())
}

fn parse_stream_title(buf: &[u8], metaint: usize) -> Option<String> {
    if buf.len() <= metaint {
        return None;
    }
    let len_byte = *buf.get(metaint)? as usize;
    let len = len_byte * 16;
    if len == 0 || buf.len() < metaint + 1 + len {
        return None;
    }
    let block = &buf[metaint + 1..metaint + 1 + len];
    let text = String::from_utf8_lossy(block);

    let key = "StreamTitle='";
    let start = text.find(key)? + key.len();
    let end = text[start..].find("';")? + start;
    let title = text[start..end].trim().to_string();
    if title.is_empty() || title == "-" {
        None
    } else {
        Some(title)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v4(a: u8, b: u8, c: u8, d: u8) -> std::net::IpAddr {
        std::net::IpAddr::V4(std::net::Ipv4Addr::new(a, b, c, d))
    }

    #[test]
    fn public_ips_pass() {
        for ip in [
            v4(8, 8, 8, 8),          // public DNS
            v4(104, 26, 10, 78),     // public CDN
            v4(140, 82, 112, 4),     // public
            "2606:4700:4700::1111".parse().unwrap(),
        ] {
            assert!(is_global_ip(ip), "{ip} should be global");
        }
    }

    #[test]
    fn private_and_reserved_ips_fail() {
        for ip in [
            v4(127, 0, 0, 1),        // loopback
            v4(10, 0, 0, 1),         // private
            v4(172, 16, 0, 1),       // private
            v4(192, 168, 1, 1),      // private
            v4(169, 254, 169, 254),  // link-local (cloud metadata)
            v4(100, 64, 0, 1),       // CGNAT
            v4(192, 0, 2, 1),        // TEST-NET-1
            v4(198, 51, 100, 1),     // TEST-NET-2
            v4(203, 0, 113, 1),      // TEST-NET-3
            v4(0, 0, 0, 0),          // unspecified
            v4(255, 255, 255, 255),  // broadcast
            "::1".parse().unwrap(),  // v6 loopback
            "fe80::1".parse().unwrap(),   // v6 link-local
            "fc00::1".parse().unwrap(),   // v6 unique-local
            "::ffff:127.0.0.1".parse().unwrap(), // v4-mapped loopback
            "2001:db8::1".parse().unwrap(),      // documentation
        ] {
            assert!(!is_global_ip(ip), "{ip} must NOT be treated as global");
        }
    }
}
