//! The Radio section's tools: search stations, tune one in, the user's
//! favourite and recent stations. Playback itself happens in the window,
//! which reacts to these results (see `web/plugin.js`).

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::artifacts::{Artifact, ArtifactAction, ArtifactSection};
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::radio_browser::{RadioBrowserClient, Station, StationQuery};

/// Compact per-station JSON the LLM sees (and the UI reuses).
fn station_json(s: &Station) -> Value {
    json!({
        "stationuuid": s.stationuuid,
        "name": s.name,
        "country": s.country,
        "language": s.language,
        "tags": s.tags,
        "codec": s.codec,
        "bitrate": s.bitrate,
        "votes": s.votes,
    })
}

/// The now-playing card. The Music window starts playback from the
/// `stream_url` inside the `music_radio_play` action params.
fn station_artifact(s: &Station, stream_url: &str) -> Artifact {
    let mut sections = Vec::new();
    let tags: Vec<&str> = s.tags.split(',').map(|t| t.trim()).filter(|t| !t.is_empty()).collect();
    if !tags.is_empty() {
        sections.push(ArtifactSection {
            label: "Genre".into(),
            value: tags.into_iter().take(4).collect::<Vec<_>>().join(", "),
        });
    }
    if !s.country.is_empty() || !s.language.is_empty() {
        sections.push(ArtifactSection {
            label: "Origin".into(),
            value: [s.country.as_str(), s.language.as_str()]
                .iter()
                .filter(|p| !p.is_empty())
                .cloned()
                .collect::<Vec<_>>()
                .join(" · "),
        });
    }
    if s.bitrate > 0 {
        sections.push(ArtifactSection {
            label: "Quality".into(),
            value: format!("{} kbps {}", s.bitrate, s.codec.to_uppercase()),
        });
    }

    let subtitle = [s.country.as_str(), s.tags.split(',').next().unwrap_or("").trim()]
        .iter()
        .filter(|p| !p.is_empty())
        .cloned()
        .collect::<Vec<_>>()
        .join(" · ");

    Artifact {
        id: uuid::Uuid::new_v4().to_string(),
        artifact_type: "music_station".into(),
        title: s.name.clone(),
        subtitle: if subtitle.is_empty() { None } else { Some(subtitle) },
        coordinates: None,
        sections,
        actions: vec![
            ArtifactAction {
                label: "Play".into(),
                tool: "music_radio_play".into(),
                params: json!({
                    "stationuuid": s.stationuuid,
                    "stream_url": stream_url,
                    "name": s.name,
                    "favicon": s.favicon,
                }),
            },
            ArtifactAction {
                label: "Stop".into(),
                tool: "music_stop".into(),
                params: json!({}),
            },
        ],
        days: vec![],
        route: None,
        geometry: vec![],
        narrative: None,
        theme: None,
        destination: None,
    }
}

/* ── music_radio_search ─────────────────────────────────────── */

pub struct RadioSearch;

#[async_trait]
impl Tool for RadioSearch {
    fn name(&self) -> &str { "music_radio_search" }
    fn step_label(&self) -> &str { "Searching radio stations…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_radio_search`: search internet radio stations (Radio Browser). params: `{ query?: string, tag?: string, country?: string, language?: string, limit?: number }`; returns stations ranked by votes, with the `stationuuid` `music_radio_play` takes.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Found {n} radio stations")
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let client = RadioBrowserClient::new();
        let stations = client
            .search(&StationQuery {
                name: req.params.param_str("query").as_deref(),
                tag: req.params.param_str("tag").as_deref(),
                country: req.params.param_str("country").as_deref(),
                language: req.params.param_str("language").as_deref(),
                limit: req.params.param_u32("limit").unwrap_or(10),
                ..Default::default()
            })
            .await?;

        let list: Vec<Value> = stations.iter().map(station_json).collect();
        Ok(ActionOutcome::ok(
            "music_radio_search",
            json!({ "stations": list, "count": list.len() }),
        ))
    }
}

/* ── music_radio_play ───────────────────────────────────────── */

pub struct RadioPlay;

#[async_trait]
impl Tool for RadioPlay {
    fn name(&self) -> &str { "music_radio_play" }
    fn aliases(&self) -> &[&str] { &["tune_radio"] }
    fn step_label(&self) -> &str { "Tuning the radio…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_radio_play`: tune in a station and play it in the Music window. params: `{ query?: string, tag?: string, stationuuid?: string, favorite?: string }`; `stationuuid` plays exactly that station, `favorite` one of the user's favourite stations by name, otherwise the most voted match for `query`/`tag` (query \"BBC\", tag \"jazz\").")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let name = data.get("station").and_then(|v| v.as_str()).unwrap_or("station");
        format!("Playing {name}")
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let client = RadioBrowserClient::new();

        // One of the user's favourites, by name.
        let favorite_uuid = req.params.param_str("favorite").and_then(|name| {
            let favs = crate::store::stations(_ctx.db(), req.user_id, "favorites", 500).ok()?;
            let name = name.to_lowercase();
            favs.as_array()?
                .iter()
                .find(|s| s["name"].as_str().is_some_and(|n| n.to_lowercase().contains(&name)))
                .and_then(|s| s["stationuuid"].as_str().map(str::to_string))
        });
        let station = if let Some(uuid) = favorite_uuid.or_else(|| req.params.param_str("stationuuid")) {
            client
                .by_uuid(&uuid)
                .await?
                .ok_or_else(|| AppError::NotFound("Station not found".into()))?
        } else {
            let query = req.params.param_str("query");
            let tag = req.params.param_str("tag");
            if query.is_none() && tag.is_none() {
                return Ok(ActionOutcome::error(
                    "music_radio_play",
                    "Give a station name or a genre, for example query \"BBC\" or tag \"jazz\".",
                ));
            }
            let mut matches = client
                .search(&StationQuery {
                    name: query.as_deref(),
                    tag: tag.as_deref(),
                    country: None,
                    language: None,
                    limit: 1,
                    ..Default::default()
                })
                .await?;
            if matches.is_empty() {
                return Ok(ActionOutcome::error(
                    "music_radio_play",
                    "No working station matched. Try another name or genre.",
                ));
            }
            matches.remove(0)
        };

        // Register the click with Radio Browser; the resolved URL is what the
        // player's <audio> element opens.
        let stream_url = client
            .register_click(&station.stationuuid)
            .await
            .unwrap_or_else(|_| station.url_resolved.clone());

        Ok(ActionOutcome::ok(
            "music_radio_play",
            json!({
                "station": station.name,
                "stationuuid": station.stationuuid,
                "stream_url": stream_url,
                "favicon": station.favicon,
                "tags": station.tags,
                "country": station.country,
                "codec": station.codec,
                "bitrate": station.bitrate,
            }),
        )
        .with_artifact(station_artifact(&station, &stream_url)))
    }
}


/* ── music_radio_stations ───────────────────────────────────── */

pub struct RadioStations;

#[async_trait]
impl Tool for RadioStations {
    fn name(&self) -> &str { "music_radio_stations" }
    fn step_label(&self) -> &str { "Reading your stations…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_radio_stations`: the user's favourite or recently played stations. params: `{ list?: \"favorites\" | \"recent\" }` (default favorites).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Listed {n} stations")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let list = if req.params.param_str("list").as_deref() == Some("recent") { "recent" } else { "favorites" };
        let stations = crate::store::stations(ctx.db(), req.user_id, list, 50)?;
        let brief: Vec<Value> = stations
            .as_array()
            .map(|a| {
                a.iter()
                    .map(|s| json!({
                        "stationuuid": s["stationuuid"], "name": s["name"], "country": s["country"],
                        "tags": s["tags"], "favorite": s["favorite"], "play_count": s["play_count"],
                    }))
                    .collect()
            })
            .unwrap_or_default();
        Ok(ActionOutcome::ok("music_radio_stations", json!({ "list": list, "count": brief.len(), "stations": brief })))
    }
}

/* ── music_radio_favorite ───────────────────────────────────── */

pub struct RadioFavorite;

#[async_trait]
impl Tool for RadioFavorite {
    fn name(&self) -> &str { "music_radio_favorite" }
    fn step_label(&self) -> &str { "Updating your stations…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_radio_favorite`: keep a station as a favourite or drop it. params: `{ stationuuid?: string, on?: boolean }`; without `stationuuid` it is the station playing now; `on` defaults to true.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let name = data.get("station").and_then(|v| v.as_str()).unwrap_or("station");
        if data.get("favorite").and_then(|v| v.as_bool()) == Some(false) {
            format!("Removed {name} from favourite stations")
        } else {
            format!("Added {name} to favourite stations")
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let on = req.params.param_bool("on").unwrap_or(true);
        let uuid = req.params.param_str("stationuuid").or_else(|| {
            let now = crate::state::current(req.user_id);
            (now["kind"] == "station").then(|| now["stationuuid"].as_str().map(str::to_string)).flatten()
        });
        let Some(uuid) = uuid.filter(|u| !u.trim().is_empty()) else {
            return Ok(ActionOutcome::error("music_radio_favorite", "No station is playing. Pass a stationuuid from music_radio_search."));
        };
        let mut info = crate::store::StationInfo { stationuuid: uuid.clone(), ..Default::default() };
        if let Ok(Some(s)) = RadioBrowserClient::new().by_uuid(&uuid).await {
            info = crate::store::StationInfo {
                stationuuid: s.stationuuid.clone(),
                name: s.name.clone(),
                stream_url: s.url_resolved.clone(),
                favicon: s.favicon.clone(),
                tags: s.tags.clone(),
                country: s.country.clone(),
                codec: s.codec.clone(),
                bitrate: s.bitrate as i64,
            };
        }
        crate::store::set_station_favorite(ctx.db(), req.user_id, &info, on)?;
        Ok(ActionOutcome::ok(
            "music_radio_favorite",
            json!({ "stationuuid": uuid, "station": info.name, "favorite": on }),
        ))
    }
}
