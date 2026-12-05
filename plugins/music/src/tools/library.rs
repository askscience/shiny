//! Library, playback, queue, favourites, playlists, lookup and tag tools.

use std::path::{Path, PathBuf};

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::artifacts::{Artifact, ArtifactAction, ArtifactSection};
use shiny_plugin_sdk::db::Db;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::library::{self, AlbumFilter, Track, TrackFilter};
use crate::{enrich, paths, state, store};

/// The most track ids a playback result carries.
const MAX_QUEUE: usize = 1000;
/// Tracks described to the model in a result (the rest are only counted).
const BRIEF: usize = 12;

fn home(req: &ToolRequest<'_>) -> PathBuf {
    paths::home_for(req.user_id, req.os_home)
}

/// `["a","b"]` or `"a,b"` → ids.
fn ids_param(params: &Value, key: &str) -> Vec<String> {
    match params.get(key) {
        Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
        Some(Value::String(s)) => s.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect(),
        _ => Vec::new(),
    }
}

fn brief(tracks: &[Track]) -> Vec<Value> {
    tracks.iter().take(BRIEF).map(Track::brief).collect()
}

/// The tracks a request names, and words for what they are.
pub struct Selection {
    pub tracks: Vec<Track>,
    pub label: String,
}

fn ci_eq(a: &str, b: &str) -> bool {
    a.trim().to_lowercase() == b.trim().to_lowercase()
}

/// Resolve what to play from the params, in this order: `track_ids`,
/// `playlist`, `album` (with `artist`), `artist`, `genre`, `folder`,
/// `favorites`, `view` (`recent`, `top`, `added`), `query`. Names match
/// loosely (case, part of the name). With nothing named: the whole library.
pub fn select(db: &Db, uid: &str, home: &Path, p: &Value) -> Result<Selection, String> {
    let err = |e: AppError| e.to_string();
    let ids = ids_param(p, "track_ids");
    if !ids.is_empty() {
        let tracks = library::tracks(db, uid, &TrackFilter { ids: Some(ids.join(",")), limit: Some(5000), ..Default::default() })
            .map_err(err)?;
        return Ok(Selection { label: format!("{} tracks", tracks.len()), tracks });
    }
    if let Some(name) = p.param_str("playlist").filter(|s| !s.trim().is_empty()) {
        let (id, pname) = store::find_playlist(db, uid, &name)
            .map_err(err)?
            .ok_or_else(|| format!("No playlist called \"{name}\". Use music_playlists to list them."))?;
        let tracks = store::playlist_tracks(db, uid, &id).map_err(err)?;
        return Ok(Selection { tracks, label: format!("playlist {pname}") });
    }
    let artist = p.param_str("artist").filter(|s| !s.trim().is_empty());
    if let Some(album) = p.param_str("album").filter(|s| !s.trim().is_empty()) {
        let found = library::albums(db, uid, &AlbumFilter { q: Some(album.clone()), limit: Some(200), ..Default::default() })
            .map_err(err)?;
        let list = found.as_array().cloned().unwrap_or_default();
        let artist_ok = |a: &Value| {
            artist.as_deref().is_none_or(|want| a["artist"].as_str().is_some_and(|x| x.to_lowercase().contains(&want.to_lowercase())))
        };
        let pick = list
            .iter()
            .filter(|a| artist_ok(a))
            .find(|a| a["name"].as_str().is_some_and(|n| ci_eq(n, &album)))
            .or_else(|| list.iter().find(|a| artist_ok(a)))
            .ok_or_else(|| format!("No album matching \"{album}\" in the library."))?;
        let name = pick["name"].as_str().unwrap_or("").to_string();
        let by = pick["artist"].as_str().unwrap_or("").to_string();
        let tracks = library::album_tracks(db, uid, &name, Some(&by)).map_err(err)?;
        return Ok(Selection { tracks, label: if by.is_empty() { name } else { format!("{name} by {by}") } });
    }
    if let Some(a) = artist {
        let list = library::artists(db, uid, Some(&a)).map_err(err)?;
        let list = list.as_array().cloned().unwrap_or_default();
        let pick = list
            .iter()
            .find(|x| x["name"].as_str().is_some_and(|n| ci_eq(n, &a)))
            .or_else(|| list.first());
        let tracks = match pick.and_then(|x| x["name"].as_str()) {
            Some(name) => library::tracks(db, uid, &TrackFilter { artist: Some(name.to_string()), limit: Some(5000), ..Default::default() }),
            // Not an album artist: a track artist ("featuring") then.
            None => library::tracks(db, uid, &TrackFilter { q: Some(a.clone()), limit: Some(5000), ..Default::default() }),
        }
        .map_err(err)?;
        if tracks.is_empty() {
            return Err(format!("No music by \"{a}\" in the library."));
        }
        let name = pick.and_then(|x| x["name"].as_str()).unwrap_or(&a).to_string();
        return Ok(Selection { tracks, label: name });
    }
    if let Some(g) = p.param_str("genre").filter(|s| !s.trim().is_empty()) {
        let list = library::genres(db, uid).map_err(err)?;
        let list = list.as_array().cloned().unwrap_or_default();
        let want = g.to_lowercase();
        let pick = list
            .iter()
            .find(|x| x["name"].as_str().is_some_and(|n| ci_eq(n, &g)))
            .or_else(|| list.iter().find(|x| x["name"].as_str().is_some_and(|n| n.to_lowercase().contains(&want))))
            .and_then(|x| x["name"].as_str().map(str::to_string))
            .ok_or_else(|| format!("No {g} music in the library."))?;
        let tracks = library::tracks(db, uid, &TrackFilter { genre: Some(pick.clone()), limit: Some(5000), ..Default::default() })
            .map_err(err)?;
        return Ok(Selection { tracks, label: pick });
    }
    if let Some(f) = p.param_str("folder").filter(|s| !s.trim().is_empty()) {
        let dir = paths::resolve_folder(home, &f)?;
        let tracks = library::tracks_under(db, uid, &dir).map_err(err)?;
        return Ok(Selection { tracks, label: paths::display_folder(home, &dir) });
    }
    if p.param_bool("favorites") == Some(true) {
        let tracks = library::tracks(db, uid, &TrackFilter { favorites: Some(true), limit: Some(5000), ..Default::default() })
            .map_err(err)?;
        return Ok(Selection { tracks, label: "favourites".into() });
    }
    match p.param_str("view").as_deref() {
        Some("recent") => {
            let tracks = library::recent(db, uid, 100).map_err(err)?;
            return Ok(Selection { tracks, label: "recently played".into() });
        }
        Some("top") => {
            let tracks = library::tracks(db, uid, &TrackFilter { sort: Some("plays".into()), limit: Some(100), ..Default::default() })
                .map_err(err)?
                .into_iter()
                .filter(|t| t.play_count > 0)
                .collect();
            return Ok(Selection { tracks, label: "most played".into() });
        }
        Some("added") => {
            let tracks = library::tracks(db, uid, &TrackFilter { sort: Some("added".into()), limit: Some(100), ..Default::default() })
                .map_err(err)?;
            return Ok(Selection { tracks, label: "recently added".into() });
        }
        _ => {}
    }
    if let Some(q) = p.param_str("query").filter(|s| !s.trim().is_empty()) {
        let tracks = library::tracks(db, uid, &TrackFilter { q: Some(q.clone()), limit: Some(5000), ..Default::default() })
            .map_err(err)?;
        return Ok(Selection { tracks, label: format!("\"{q}\"") });
    }
    let tracks = library::tracks(db, uid, &TrackFilter { limit: Some(5000), ..Default::default() }).map_err(err)?;
    Ok(Selection { tracks, label: "the whole library".into() })
}

/// `path` / `paths`: files or folders on disk (home-relative, `~/...` or
/// absolute in the home), indexed on the spot when needed. `None` when the
/// params name no path, so the library selection applies.
async fn select_paths(db: &Db, uid: &str, home: &Path, p: &Value) -> Option<Result<Selection, String>> {
    let mut raw = ids_param(p, "paths");
    if let Some(one) = p.param_str("path").filter(|s| !s.trim().is_empty()) {
        raw.insert(0, one);
    }
    if raw.is_empty() {
        return None;
    }
    let label = match raw.as_slice() {
        [one] => Path::new(one).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| one.clone()),
        many => format!("{} files", many.len()),
    };
    Some(
        library::open_paths(db, uid, home, &raw)
            .await
            .map(|o| Selection { tracks: o.tracks, label })
            .map_err(|e| e.to_string()),
    )
}

/// `discover_ids`: results of `music_discover` (tracks, or whole Archive
/// items, Audius playlists, Jamendo albums), stored as playable rows.
async fn select_discover(db: &Db, uid: &str, p: &Value) -> Option<Result<Selection, String>> {
    let ids = ids_param(p, "discover_ids");
    if ids.is_empty() {
        return None;
    }
    let found = match crate::discover::resolve(db, uid, &ids).await {
        Ok(f) => f,
        Err(e) => return Some(Err(e.to_string())),
    };
    Some(crate::discover::store_tracks(db, uid, &found).map_err(|e| e.to_string()).map(|tracks| {
        let label = match tracks.as_slice() {
            [one] => format!("{} by {}", one.title, one.artist),
            _ => tracks
                .first()
                .map(|t| if t.album.is_empty() { format!("{} streamed tracks", tracks.len()) } else { t.album.clone() })
                .unwrap_or_else(|| "streamed tracks".into()),
        };
        Selection { tracks, label }
    }))
}

/// [`select_discover`] or [`select_paths`] when the params name streamed
/// results or a path, else [`select`].
pub async fn select_any(db: &Db, uid: &str, home: &Path, p: &Value) -> Result<Selection, String> {
    if let Some(r) = select_discover(db, uid, p).await {
        return r;
    }
    match select_paths(db, uid, home, p).await {
        Some(r) => r,
        None => select(db, uid, home, p),
    }
}

/* ── music_play ──────────────────────────────────────────────── */

pub struct Play;

#[async_trait]
impl Tool for Play {
    fn name(&self) -> &str { "music_play" }
    fn aliases(&self) -> &[&str] { &["play_music", "play_song"] }
    fn step_label(&self) -> &str { "Starting the music…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_play`: play music from the user's library in the Music window; replaces the queue. params: one of `track_ids`, `discover_ids` (ids from `music_discover`: streamed tracks, or a whole concert, album or playlist), `playlist`, `album` (+`artist`), `artist`, `genre`, `folder`, `favorites`, `view`, `query`, `path`/`paths` (audio files or folders anywhere in the user's home, e.g. `Downloads/song.mp3`; played even when outside the library), plus `shuffle?: boolean`, `start?: number` (index to start at). Nothing named plays the whole library.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result != "ok" {
            return "Could not start the music".into();
        }
        let what = data.get("label").and_then(|v| v.as_str()).unwrap_or("music");
        format!("Playing {what}")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let home = home(&req);
        let sel = match select_any(ctx.db(), req.user_id, &home, req.params).await {
            Ok(s) => s,
            Err(e) => return Ok(ActionOutcome::error("music_play", e)),
        };
        if sel.tracks.is_empty() {
            return Ok(ActionOutcome::error(
                "music_play",
                format!("Nothing to play for {}. The library may be empty: music_library shows the folders and can scan them.", sel.label),
            ));
        }
        let shuffle = req.params.param_bool("shuffle").unwrap_or(false);
        let start = req.params.param_u32("start").unwrap_or(0) as usize;
        let ids: Vec<&str> = sel.tracks.iter().take(MAX_QUEUE).map(|t| t.id.as_str()).collect();
        Ok(ActionOutcome::ok(
            "music_play",
            json!({
                "label": sel.label,
                "count": sel.tracks.len(),
                "track_ids": ids,
                "start": start.min(ids.len().saturating_sub(1)),
                "shuffle": shuffle,
                "tracks": brief(&sel.tracks),
            }),
        )
        .with_artifact(selection_artifact(&sel, &ids, shuffle)))
    }
}

/// Track ids an artifact card keeps to replay the selection from the chat.
const ARTIFACT_IDS: usize = 500;

/// The card `music_play` leaves in the chat: it brings the Music window
/// forward, and its Play button plays the same tracks again.
fn selection_artifact(sel: &Selection, ids: &[&str], shuffle: bool) -> Artifact {
    let first = sel.tracks.first();
    let artists: Vec<&str> = {
        let mut seen: Vec<&str> = Vec::new();
        for t in sel.tracks.iter().take(200) {
            let a = t.artist.as_str();
            if !a.is_empty() && !seen.contains(&a) {
                seen.push(a);
            }
        }
        seen
    };
    let mut sections = vec![ArtifactSection { label: "Tracks".into(), value: sel.tracks.len().to_string() }];
    if !artists.is_empty() {
        sections.push(ArtifactSection {
            label: "Artists".into(),
            value: artists.iter().take(4).cloned().collect::<Vec<_>>().join(", "),
        });
    }
    let label = sel.label.trim_matches('"');
    let mut chars = label.chars();
    let title = chars.next().map(|c| c.to_uppercase().chain(chars).collect::<String>()).unwrap_or_default();
    Artifact {
        id: uuid::Uuid::new_v4().to_string(),
        artifact_type: "music_selection".into(),
        title: if title.is_empty() { "Music".into() } else { title },
        subtitle: first.map(|t| t.album.clone()).filter(|a| !a.is_empty() && sel.tracks.len() > 1),
        coordinates: None,
        sections,
        actions: vec![
            ArtifactAction {
                label: "Play".into(),
                tool: "music_play".into(),
                params: json!({
                    "track_ids": ids.iter().take(ARTIFACT_IDS).collect::<Vec<_>>(),
                    "shuffle": shuffle,
                }),
            },
            ArtifactAction { label: "Stop".into(), tool: "music_stop".into(), params: json!({}) },
        ],
        days: vec![],
        route: None,
        geometry: vec![],
        narrative: None,
        theme: None,
        destination: None,
    }
}

/* ── music_queue ─────────────────────────────────────────────── */

pub struct QueueAdd;

#[async_trait]
impl Tool for QueueAdd {
    fn name(&self) -> &str { "music_queue" }
    fn step_label(&self) -> &str { "Adding to the queue…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_queue`: add music to the play queue without interrupting. params: the same selection as `music_play` (`track_ids`, `discover_ids`, `album`, `artist`, `playlist`, `query`, `path`/`paths`, ...), `position?: \"next\"|\"end\"` (default end).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        if data.get("position").and_then(|v| v.as_str()) == Some("next") {
            format!("Queued {n} tracks to play next")
        } else {
            format!("Added {n} tracks to the queue")
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let home = home(&req);
        let has_selection = ["track_ids", "discover_ids", "playlist", "album", "artist", "genre", "folder", "favorites", "view", "query", "path", "paths"]
            .iter()
            .any(|k| req.params.get(*k).is_some_and(|v| !v.is_null()));
        if !has_selection {
            return Ok(ActionOutcome::error("music_queue", "Say what to add: track_ids, discover_ids, an album, an artist, a playlist or a query."));
        }
        let sel = match select_any(ctx.db(), req.user_id, &home, req.params).await {
            Ok(s) => s,
            Err(e) => return Ok(ActionOutcome::error("music_queue", e)),
        };
        if sel.tracks.is_empty() {
            return Ok(ActionOutcome::error("music_queue", format!("Nothing found for {}.", sel.label)));
        }
        let position = if req.params.param_str("position").as_deref() == Some("next") { "next" } else { "end" };
        let ids: Vec<&str> = sel.tracks.iter().take(MAX_QUEUE).map(|t| t.id.as_str()).collect();
        Ok(ActionOutcome::ok(
            "music_queue",
            json!({ "label": sel.label, "count": ids.len(), "track_ids": ids, "position": position, "tracks": brief(&sel.tracks) }),
        ))
    }
}

/* ── music_control ───────────────────────────────────────────── */

pub struct Control;

const COMMANDS: &[&str] = &[
    "pause", "resume", "toggle", "next", "previous", "seek", "volume", "mute", "unmute", "shuffle", "repeat",
];

#[async_trait]
impl Tool for Control {
    fn name(&self) -> &str { "music_control" }
    fn step_label(&self) -> &str { "Controlling playback…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_control`: control what the Music window plays (a track or a station). params: `{ command: \"pause\"|\"resume\"|\"toggle\"|\"next\"|\"previous\"|\"seek\"|\"volume\"|\"mute\"|\"unmute\"|\"shuffle\"|\"repeat\", value?: number|string|boolean }`; `seek` takes seconds (`\"+30\"`/`\"-10\"` for relative), `volume` 0 to 100 (`\"+10\"`/`\"-10\"` relative), `shuffle` true/false, `repeat` \"off\"|\"all\"|\"one\".")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let c = data.get("command").and_then(|v| v.as_str()).unwrap_or("command");
        format!("Playback: {c}")
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let command = req.params.param_str("command").map(|c| c.trim().to_lowercase());
        let Some(command) = command.filter(|c| COMMANDS.contains(&c.as_str())) else {
            return Ok(ActionOutcome::error("music_control", format!("command must be one of: {}", COMMANDS.join(", "))));
        };
        let value = req.params.get("value").cloned().unwrap_or(Value::Null);
        let value = match command.as_str() {
            "repeat" => {
                let v = value.as_str().unwrap_or(if value.as_bool() == Some(true) { "all" } else { "off" }).to_lowercase();
                if !["off", "all", "one"].contains(&v.as_str()) {
                    return Ok(ActionOutcome::error("music_control", "repeat takes \"off\", \"all\" or \"one\"."));
                }
                json!(v)
            }
            "shuffle" => json!(value.as_bool().unwrap_or(value.as_str() != Some("false") && value.as_str() != Some("off"))),
            "volume" | "seek" => {
                let ok = value.is_number()
                    || value.as_str().is_some_and(|s| s.trim().trim_start_matches(['+', '-']).parse::<f64>().is_ok());
                if !ok {
                    return Ok(ActionOutcome::error("music_control", format!("{command} needs a number value.")));
                }
                value
            }
            _ => Value::Null,
        };
        let now = state::current(req.user_id);
        Ok(ActionOutcome::ok("music_control", json!({ "command": command, "value": value, "was": now })))
    }
}

/* ── music_stop ──────────────────────────────────────────────── */

pub struct Stop;

#[async_trait]
impl Tool for Stop {
    fn name(&self) -> &str { "music_stop" }
    fn aliases(&self) -> &[&str] { &["stop_music"] }
    fn step_label(&self) -> &str { "Stopping the music…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_stop`: stop playback in the Music window (a track or a radio station). params: `{}`")
    }
    fn humanize(&self, _r: &str, _d: &Value) -> String {
        "Music stopped".into()
    }

    async fn invoke(&self, _ctx: &PluginCtx, _req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        // The window observes this action (agent:actions) and stops.
        Ok(ActionOutcome::ok("music_stop", json!({ "stopped": true })))
    }
}

/* ── music_now_playing ───────────────────────────────────────── */

pub struct NowPlaying;

#[async_trait]
impl Tool for NowPlaying {
    fn name(&self) -> &str { "music_now_playing" }
    fn step_label(&self) -> &str { "Checking what is playing…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_now_playing`: what the Music window is playing (track or station, position, volume, shuffle, repeat, queue length). params: `{}`")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        match data.get("kind").and_then(|v| v.as_str()) {
            Some("track") => format!(
                "Now playing {} by {}",
                data["title"].as_str().unwrap_or("a track"),
                data["artist"].as_str().unwrap_or("unknown artist")
            ),
            Some("station") => format!("Now playing the station {}", data["station"].as_str().unwrap_or("")),
            _ => "Nothing is playing".into(),
        }
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        Ok(ActionOutcome::ok("music_now_playing", state::current(req.user_id)))
    }
}

/* ── music_search ────────────────────────────────────────────── */

pub struct Search;

#[async_trait]
impl Tool for Search {
    fn name(&self) -> &str { "music_search" }
    fn step_label(&self) -> &str { "Searching your music…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_search`: search the user's music library (titles, artists, albums, genres, file names). params: `{ query: string, limit?: number }`; returns matching tracks (with ids), albums and artists.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("tracks").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
        format!("Found {n} tracks in the library")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let Some(q) = req.params.param_str("query").filter(|q| !q.trim().is_empty()) else {
            return Ok(ActionOutcome::error("music_search", "query required"));
        };
        let limit = req.params.param_u32("limit").unwrap_or(20).clamp(1, 100) as i64;
        let db = ctx.db();
        let tracks = library::tracks(db, req.user_id, &TrackFilter { q: Some(q.clone()), limit: Some(limit), sort: Some("title".into()), ..Default::default() })?;
        let albums = library::albums(db, req.user_id, &AlbumFilter { q: Some(q.clone()), limit: Some(10), ..Default::default() })?;
        let artists = library::artists(db, req.user_id, Some(&q))?;
        let compact = |v: &Value, keys: &[&str]| -> Vec<Value> {
            v.as_array()
                .map(|a| {
                    a.iter()
                        .take(10)
                        .map(|x| Value::Object(keys.iter().map(|k| (k.to_string(), x[*k].clone())).collect()))
                        .collect()
                })
                .unwrap_or_default()
        };
        Ok(ActionOutcome::ok(
            "music_search",
            json!({
                "query": q,
                "tracks": tracks.iter().map(Track::brief).collect::<Vec<_>>(),
                "albums": compact(&albums, &["name", "artist", "year", "tracks"]),
                "artists": compact(&artists, &["name", "albums", "tracks"]),
            }),
        ))
    }
}

/* ── music_browse ────────────────────────────────────────────── */

pub struct Browse;

#[async_trait]
impl Tool for Browse {
    fn name(&self) -> &str { "music_browse" }
    fn step_label(&self) -> &str { "Browsing your music…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_browse`: list the library. params: `{ view: \"artists\"|\"albums\"|\"songs\"|\"genres\"|\"folders\"|\"favorites\"|\"recent\"|\"top\"|\"added\"|\"summary\", artist?: string, album?: string, genre?: string, folder?: string, limit?: number }`; `albums` can be narrowed by `artist`/`genre`, `songs` by `artist`/`album`/`genre`, `folders` lists a `folder`'s sub-folders and tracks.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let v = data.get("view").and_then(|v| v.as_str()).unwrap_or("library");
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Listed {n} {v}")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let uid = req.user_id;
        let home = home(&req);
        let p = req.params;
        let limit = p.param_u32("limit").unwrap_or(50).clamp(1, 500) as usize;
        let view = p.param_str("view").unwrap_or_else(|| "summary".into());
        let take = |v: Value, keys: &[&str]| -> Vec<Value> {
            v.as_array()
                .map(|a| a.iter().take(limit).map(|x| Value::Object(keys.iter().map(|k| (k.to_string(), x[*k].clone())).collect())).collect())
                .unwrap_or_default()
        };
        let items: Vec<Value> = match view.as_str() {
            "artists" => take(library::artists(db, uid, None)?, &["name", "albums", "tracks"]),
            "albums" => take(
                library::albums(db, uid, &AlbumFilter { artist: p.param_str("artist"), genre: p.param_str("genre"), ..Default::default() })?,
                &["name", "artist", "year", "tracks"],
            ),
            "genres" => take(library::genres(db, uid)?, &["name", "tracks", "albums"]),
            "folders" => {
                let folder = match p.param_str("folder").filter(|f| !f.trim().is_empty()) {
                    Some(f) => Some(paths::resolve_folder(&home, &f).map_err(AppError::BadRequest)?.to_string_lossy().into_owned()),
                    None => None,
                };
                let v = library::folder_view(db, uid, &home, folder.as_deref())?;
                let mut items: Vec<Value> = v["folders"]
                    .as_array()
                    .map(|a| a.iter().map(|f| json!({ "folder": f["path"], "name": f["name"], "tracks": f["tracks"] })).collect())
                    .unwrap_or_default();
                items.extend(v["tracks"].as_array().cloned().unwrap_or_default().into_iter().map(|t| {
                    json!({ "id": t["id"], "title": t["title"], "artist": t["artist"], "album": t["album"] })
                }));
                items.into_iter().take(limit).collect()
            }
            "songs" | "favorites" | "recent" | "top" | "added" => {
                let tracks = match view.as_str() {
                    "recent" => library::recent(db, uid, limit as i64)?,
                    _ => {
                        let mut f = TrackFilter { limit: Some(limit as i64), ..Default::default() };
                        match view.as_str() {
                            "favorites" => f.favorites = Some(true),
                            "top" => f.sort = Some("plays".into()),
                            "added" => f.sort = Some("added".into()),
                            _ => {
                                f.artist = p.param_str("artist");
                                f.album = p.param_str("album");
                                f.genre = p.param_str("genre");
                            }
                        }
                        library::tracks(db, uid, &f)?
                    }
                };
                tracks.iter().map(Track::brief).collect()
            }
            _ => {
                let summary = library::summary(db, uid)?;
                let folders = library::folders_json(db, uid, &home);
                return Ok(ActionOutcome::ok(
                    "music_browse",
                    json!({ "view": "summary", "count": summary["tracks"], "summary": summary, "folders": folders["folders"] }),
                ));
            }
        };
        Ok(ActionOutcome::ok("music_browse", json!({ "view": view, "count": items.len(), "items": items })))
    }
}

/* ── music_favorite ──────────────────────────────────────────── */

pub struct Favorite;

#[async_trait]
impl Tool for Favorite {
    fn name(&self) -> &str { "music_favorite" }
    fn step_label(&self) -> &str { "Updating favourites…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_favorite`: mark tracks as favourites or unmark them. params: `{ track_ids?: string[], on?: boolean }`; without `track_ids` it is the track playing now; `on` defaults to true. `music_play` with `favorites: true` plays them.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("changed").and_then(|v| v.as_u64()).unwrap_or(0);
        if data.get("favorite").and_then(|v| v.as_bool()) == Some(false) {
            format!("Removed {n} tracks from favourites")
        } else {
            format!("Added {n} tracks to favourites")
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let mut ids = ids_param(req.params, "track_ids");
        if ids.is_empty() {
            if let Some(id) = req.params.param_str("track_id") {
                ids.push(id);
            }
        }
        if ids.is_empty() {
            let now = state::current(req.user_id);
            if let Some(id) = now["track_id"].as_str().filter(|_| now["kind"] == "track") {
                ids.push(id.to_string());
            }
        }
        if ids.is_empty() {
            return Ok(ActionOutcome::error("music_favorite", "No track is playing. Pass track_ids from music_search."));
        }
        let on = req.params.param_bool("on").unwrap_or(true);
        let n = store::set_favorite(ctx.db(), req.user_id, &ids, on)?;
        Ok(ActionOutcome::ok("music_favorite", json!({ "changed": n, "favorite": on, "track_ids": ids })))
    }
}

/* ── playlists ───────────────────────────────────────────────── */

pub struct Playlists;

#[async_trait]
impl Tool for Playlists {
    fn name(&self) -> &str { "music_playlists" }
    fn step_label(&self) -> &str { "Reading your playlists…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_playlists`: the user's playlists, or one playlist's tracks. params: `{ playlist?: string }` (id or name).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        match data.get("name").and_then(|v| v.as_str()) {
            Some(name) => format!("Read the playlist {name}"),
            None => format!("Listed {} playlists", data.get("count").and_then(|v| v.as_u64()).unwrap_or(0)),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        if let Some(name) = req.params.param_str("playlist").filter(|s| !s.trim().is_empty()) {
            let Some((id, pname)) = store::find_playlist(db, req.user_id, &name)? else {
                return Ok(ActionOutcome::error("music_playlists", format!("No playlist called \"{name}\".")));
            };
            let tracks = store::playlist_tracks(db, req.user_id, &id)?;
            return Ok(ActionOutcome::ok(
                "music_playlists",
                json!({ "id": id, "name": pname, "count": tracks.len(), "tracks": tracks.iter().take(200).map(Track::brief).collect::<Vec<_>>() }),
            ));
        }
        let list = store::playlists(db, req.user_id)?;
        let brief: Vec<Value> = list
            .as_array()
            .map(|a| a.iter().map(|p| json!({ "id": p["id"], "name": p["name"], "tracks": p["tracks"] })).collect())
            .unwrap_or_default();
        Ok(ActionOutcome::ok("music_playlists", json!({ "count": brief.len(), "playlists": brief })))
    }
}

pub struct PlaylistCreate;

#[async_trait]
impl Tool for PlaylistCreate {
    fn name(&self) -> &str { "music_playlist_create" }
    fn step_label(&self) -> &str { "Creating the playlist…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_playlist_create`: create a playlist. params: `{ name: string }` plus, to fill it, the same selection as `music_play` (`track_ids`, `album`, `artist`, `genre`, `query`, `favorites`, ...); with no selection it starts empty.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!(
            "Created the playlist {} with {} tracks",
            data["name"].as_str().unwrap_or(""),
            data["count"].as_u64().unwrap_or(0)
        )
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let Some(name) = req.params.param_str("name").filter(|s| !s.trim().is_empty()) else {
            return Ok(ActionOutcome::error("music_playlist_create", "name required"));
        };
        let has_selection = ["track_ids", "discover_ids", "playlist", "album", "artist", "genre", "folder", "favorites", "view", "query", "path", "paths"]
            .iter()
            .any(|k| req.params.get(*k).is_some_and(|v| !v.is_null()));
        let ids: Vec<String> = if has_selection {
            match select_any(db, req.user_id, &home(&req), req.params).await {
                Ok(sel) => sel.tracks.into_iter().map(|t| t.id).collect(),
                Err(e) => return Ok(ActionOutcome::error("music_playlist_create", e)),
            }
        } else {
            Vec::new()
        };
        let id = store::create_playlist(db, req.user_id, &name, &ids)?;
        let count = store::playlist_track_ids(db, &id)?.len();
        Ok(ActionOutcome::ok("music_playlist_create", json!({ "id": id, "name": name.trim(), "count": count })))
    }
}

pub struct PlaylistEdit;

#[async_trait]
impl Tool for PlaylistEdit {
    fn name(&self) -> &str { "music_playlist_edit" }
    fn step_label(&self) -> &str { "Editing the playlist…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_playlist_edit`: change a playlist. params: `{ playlist: string (id or name), op: \"rename\"|\"add\"|\"remove\"|\"move\"|\"delete\", name?: string, track_ids?: string[], positions?: number[], from?: number, to?: number, position?: number }`; `add` also takes the `music_play` selection (`album`, `artist`, `query`, ...); positions count from 0. Ask the user before `delete`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Playlist {}: {}", data["name"].as_str().unwrap_or(""), data["op"].as_str().unwrap_or("edited"))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let uid = req.user_id;
        let p = req.params;
        let Some(which) = p.param_str("playlist").filter(|s| !s.trim().is_empty()) else {
            return Ok(ActionOutcome::error("music_playlist_edit", "playlist required"));
        };
        let Some((id, name)) = store::find_playlist(db, uid, &which)? else {
            return Ok(ActionOutcome::error("music_playlist_edit", format!("No playlist called \"{which}\".")));
        };
        let op = p.param_str("op").unwrap_or_default();
        let usize_list = |k: &str| -> Vec<usize> {
            p.get(k).and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|x| x.as_u64().map(|n| n as usize)).collect()).unwrap_or_default()
        };
        let mut data = json!({ "id": id, "name": name, "op": op });
        match op.as_str() {
            "rename" => {
                let Some(new) = p.param_str("name").filter(|s| !s.trim().is_empty()) else {
                    return Ok(ActionOutcome::error("music_playlist_edit", "name required to rename"));
                };
                store::rename_playlist(db, uid, &id, &new)?;
                data["name"] = json!(new.trim());
            }
            "add" => {
                // The selection must not be read as this playlist itself.
                let mut sel_params = p.clone();
                if let Some(o) = sel_params.as_object_mut() {
                    o.remove("playlist");
                }
                let ids = match select_any(db, uid, &home(&req), &sel_params).await {
                    Ok(s) => s.tracks.into_iter().map(|t| t.id).collect::<Vec<_>>(),
                    Err(e) => return Ok(ActionOutcome::error("music_playlist_edit", e)),
                };
                let n = store::add_to_playlist(db, uid, &id, &ids, p.param_u32("position").map(|n| n as usize))?;
                data["added"] = json!(n);
            }
            "remove" => {
                let n = store::remove_from_playlist(db, uid, &id, &usize_list("positions"), &ids_param(p, "track_ids"))?;
                data["removed"] = json!(n);
            }
            "move" => {
                let (Some(from), Some(to)) = (p.param_u32("from"), p.param_u32("to")) else {
                    return Ok(ActionOutcome::error("music_playlist_edit", "from and to required to move"));
                };
                store::move_in_playlist(db, uid, &id, from as usize, to as usize)?;
            }
            "delete" => store::delete_playlist(db, uid, &id)?,
            _ => {
                return Ok(ActionOutcome::error("music_playlist_edit", "op must be rename, add, remove, move or delete"));
            }
        }
        if op != "delete" {
            data["count"] = json!(store::playlist_track_ids(db, &id)?.len());
        }
        Ok(ActionOutcome::ok("music_playlist_edit", data))
    }
}

/* ── music_library ───────────────────────────────────────────── */

pub struct LibraryTool;

#[async_trait]
impl Tool for LibraryTool {
    fn name(&self) -> &str { "music_library" }
    fn step_label(&self) -> &str { "Checking the music library…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_library`: the library's folders and scan state; scan or change folders. params: `{ scan?: boolean, full?: boolean, add_folders?: string[], remove_folders?: string[], online_lookup?: boolean }`; folders are `~/...` paths in the user's home (or on /media, /mnt); a scan is incremental unless `full`; `online_lookup` turns filling missing tags and covers from MusicBrainz on or off.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        if data["scan_started"].as_bool() == Some(true) {
            "Started scanning the music library".into()
        } else {
            format!("The library has {} tracks", data["summary"]["tracks"].as_i64().unwrap_or(0))
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let uid = req.user_id;
        let home = home(&req);
        let p = req.params;
        if let Some(on) = p.param_bool("online_lookup") {
            library::set_setting(db, uid, "online_lookup", if on { "1" } else { "0" })?;
        }
        let add = ids_param(p, "add_folders");
        let remove = ids_param(p, "remove_folders");
        let mut folders_changed = false;
        if !add.is_empty() || !remove.is_empty() {
            let mut list: Vec<String> = library::folders(db, uid, &home).iter().map(|f| f.to_string_lossy().into_owned()).collect();
            for a in &add {
                match paths::resolve_folder(&home, a) {
                    Ok(path) => {
                        let s = path.to_string_lossy().into_owned();
                        if !list.contains(&s) {
                            list.push(s);
                        }
                    }
                    Err(e) => return Ok(ActionOutcome::error("music_library", e)),
                }
            }
            let gone: Vec<PathBuf> = remove.iter().filter_map(|r| paths::resolve_folder(&home, r).ok()).collect();
            list.retain(|f| !gone.iter().any(|g| Path::new(f) == g));
            library::set_folders(db, uid, &home, &list)?;
            folders_changed = true;
        }
        let want_scan = folders_changed || p.param_bool("scan") == Some(true) || p.param_bool("full") == Some(true);
        let mut started = false;
        if want_scan {
            if let Some(ctx) = crate::plugin::shared_ctx() {
                started = crate::routes::start_scan(ctx, uid.to_string(), home.clone(), p.param_bool("full") == Some(true));
            }
        }
        let folders = library::folders_json(db, uid, &home);
        Ok(ActionOutcome::ok(
            "music_library",
            json!({
                "summary": library::summary(db, uid)?,
                "folders": folders["folders"],
                "online_lookup": folders["online_lookup"],
                "scan": library::scan_status(uid),
                "scan_started": started,
            }),
        ))
    }
}

/* ── music_lookup ────────────────────────────────────────────── */

pub struct Lookup;

#[async_trait]
impl Tool for Lookup {
    fn name(&self) -> &str { "music_lookup" }
    fn step_label(&self) -> &str { "Looking it up on MusicBrainz…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_lookup`: look tracks up on MusicBrainz now to fill a missing title, artist, album, year or cover (shown in the library, not written to the files). params: `{ track_ids?: string[], album?: string, artist?: string }`; with nothing it is the track playing now.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Looked up {} tracks, found details for {}", data["tracks"].as_array().map(|a| a.len()).unwrap_or(0), data["report"]["found"].as_u64().unwrap_or(0))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let uid = req.user_id;
        let home = home(&req);
        let mut ids = ids_param(req.params, "track_ids");
        if let Some(album) = req.params.param_str("album").filter(|a| !a.trim().is_empty()) {
            match select(db, uid, &home, &json!({ "album": album, "artist": req.params.get("artist") })) {
                Ok(s) => ids.extend(s.tracks.into_iter().map(|t| t.id)),
                Err(e) => return Ok(ActionOutcome::error("music_lookup", e)),
            }
        }
        if ids.is_empty() {
            let now = state::current(uid);
            if let Some(id) = now["track_id"].as_str().filter(|_| now["kind"] == "track") {
                ids.push(id.to_string());
            }
        }
        if ids.is_empty() {
            return Ok(ActionOutcome::error("music_lookup", "Say which tracks or album to look up."));
        }
        let rep = enrich::lookup_tracks(db, uid, &home, &ids).await?;
        if rep.busy {
            return Ok(ActionOutcome::error("music_lookup", "A lookup is already running; try again in a minute."));
        }
        let tracks = library::tracks(db, uid, &TrackFilter { ids: Some(ids.join(",")), ..Default::default() })?;
        let list: Vec<Value> = tracks
            .iter()
            .map(|t| {
                let mut b = t.brief();
                b["has_cover"] = json!(!t.cover.is_empty());
                b["found_differs"] = t.found.clone().unwrap_or(Value::Null);
                b
            })
            .collect();
        Ok(ActionOutcome::ok("music_lookup", json!({ "report": rep, "tracks": list })))
    }
}

/* ── music_write_tags ────────────────────────────────────────── */

pub struct WriteTags;

#[async_trait]
impl Tool for WriteTags {
    fn name(&self) -> &str { "music_write_tags" }
    fn step_label(&self) -> &str { "Writing the tags…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_write_tags`: write tags into a music file. Changes the user's file: only when the user asked for it. params: `{ track_id?: string, apply_found?: boolean, title?, artist?, album?, album_artist?, genre?: string, year?, track_no?, disc_no?: number }`; `apply_found` writes what `music_lookup` found; without `track_id` it is the track playing now.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result == "ok" {
            format!("Saved the tags of {}", data["title"].as_str().unwrap_or("the track"))
        } else {
            "Could not write the tags".into()
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let uid = req.user_id;
        let home = home(&req);
        let mut body: crate::routes::TagsBody = serde_json::from_value(req.params.clone()).unwrap_or_default();
        if body.track_id.trim().is_empty() {
            let now = state::current(uid);
            if let Some(id) = now["track_id"].as_str().filter(|_| now["kind"] == "track") {
                body.track_id = id.to_string();
            }
        }
        if body.track_id.trim().is_empty() {
            return Ok(ActionOutcome::error("music_write_tags", "track_id required"));
        }
        match crate::routes::write_tags_for(ctx, uid, &home, &body).await {
            Ok(t) => Ok(ActionOutcome::ok("music_write_tags", t.brief())),
            Err(e) => Ok(ActionOutcome::error("music_write_tags", e.to_string())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use shiny_plugin_sdk::db::Value as V;

    fn add(db: &Db, id: &str, title: &str, artist: &str, album: &str, genre: &str) {
        db.execute(
            "INSERT INTO music_tracks (id, user_id, path, folder, title, artist, album, genre) VALUES (?1, 'u', ?2, '/h/Music/x', ?3, ?4, ?5, ?6)",
            &[V::text(id), V::text(format!("/h/Music/x/{id}.mp3")), V::text(title), V::text(artist), V::text(album), V::text(genre)],
        )
        .unwrap();
    }

    #[test]
    fn selections_match_names_loosely() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::library::test_db::open(dir.path());
        add(&db, "1", "So What", "Miles Davis", "Kind of Blue", "Jazz");
        add(&db, "2", "Blue in Green", "Miles Davis", "Kind of Blue", "Jazz");
        add(&db, "3", "Teardrop", "Massive Attack", "Mezzanine", "Trip-Hop");
        let home = Path::new("/h");
        let titles = |p: Value| -> Vec<String> {
            select(&db, "u", home, &p).unwrap().tracks.into_iter().map(|t| t.title).collect()
        };
        // No track numbers: album order falls back to the titles.
        assert_eq!(titles(json!({ "album": "kind of blue" })), vec!["Blue in Green", "So What"]);
        assert_eq!(titles(json!({ "artist": "massive" })), vec!["Teardrop"]);
        assert_eq!(titles(json!({ "genre": "trip" })), vec!["Teardrop"]);
        assert_eq!(titles(json!({ "query": "green" })), vec!["Blue in Green"]);
        assert_eq!(titles(json!({ "track_ids": ["3", "1"] })), vec!["Teardrop", "So What"]);
        assert_eq!(titles(json!({ "folder": "~/Music" })).len(), 3);
        assert_eq!(titles(json!({})).len(), 3);
        assert!(select(&db, "u", home, &json!({ "album": "nope" })).is_err());
        assert!(select(&db, "u", home, &json!({ "playlist": "nope" })).is_err());
        assert!(select(&db, "u", home, &json!({ "folder": "/etc" })).is_err());
    }

    #[test]
    fn a_path_selects_a_file_outside_the_library() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::library::test_db::open(dir.path());
        add(&db, "1", "So What", "Miles Davis", "Kind of Blue", "Jazz");
        let home = dir.path().join("home");
        std::fs::create_dir_all(home.join("Downloads")).unwrap();
        std::fs::write(home.join("Downloads/Nina Simone - Sinnerman.wav"), crate::tags::fixtures::wav(300)).unwrap();
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let sel = rt
            .block_on(select_any(&db, "u", &home, &json!({ "path": "Downloads/Nina Simone - Sinnerman.wav" })))
            .unwrap();
        assert_eq!(sel.tracks.len(), 1);
        assert_eq!(sel.tracks[0].title, "Sinnerman");
        assert_eq!(sel.label, "Nina Simone - Sinnerman.wav");
        // Without a path, the library selection as before (the file stays out).
        assert_eq!(rt.block_on(select_any(&db, "u", &home, &json!({}))).unwrap().tracks.len(), 1);
        assert!(rt.block_on(select_any(&db, "u", &home, &json!({ "paths": ["/etc/passwd"] }))).is_err());
    }
}
