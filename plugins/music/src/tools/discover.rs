//! Discover tools: browse and search free, legal streaming (Audius, the
//! Internet Archive, Jamendo with the user's own key) and download what the
//! licence allows. Playing results goes through `music_play` /
//! `music_queue` with `discover_ids`.

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::discover::{self, Query, Source};
use crate::paths;

/// Results described to the model.
const MAX_RESULTS: usize = 20;

/// The source a request names, or the one that fits it: an Archive
/// collection or "live" means the Archive, otherwise Audius.
pub fn pick_source(p: &Value) -> Result<Source, String> {
    if let Some(s) = p.param_str("source").filter(|s| !s.trim().is_empty()) {
        return Source::parse(&s).ok_or_else(|| format!("Unknown source \"{s}\": use audius, archive or jamendo."));
    }
    if p.param_str("collection").is_some_and(|c| !c.trim().is_empty())
        || p.param_str("view").as_deref() == Some("live")
        || p.param_str("id").is_some_and(|id| id.starts_with("archive:"))
    {
        return Ok(Source::Archive);
    }
    Ok(Source::Audius)
}

/// The query a request describes.
pub fn query_of(p: &Value, lang: &str) -> Query {
    let mut view = p.param_str("view").unwrap_or_default().to_lowercase();
    let mut collection = p.param_str("collection").map(|c| c.trim().to_lowercase()).filter(|c| !c.is_empty());
    if view == "live" {
        collection = Some("live".into());
        view = "collection".into();
    }
    Query {
        view,
        query: p.param_str("query").unwrap_or_default().chars().take(200).collect(),
        genre: p.param_str("genre").as_deref().and_then(discover::genre_id),
        mood: p.param_str("mood").as_deref().and_then(discover::mood_id),
        collection: collection.filter(|c| discover::COLLECTIONS.contains(&c.as_str())),
        lang: lang.to_string(),
        limit: p.param_u32("limit").unwrap_or(15) as usize,
        offset: 0,
    }
}

/* ── music_discover ──────────────────────────────────────────── */

pub struct Discover;

#[async_trait]
impl Tool for Discover {
    fn name(&self) -> &str { "music_discover" }
    fn step_label(&self) -> &str { "Looking for free music…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_discover`: find free, legal music to stream (not the user's library). params: `source?` (`audius` default: new independent artists; `archive`: Internet Archive, live concerts and old records; `jamendo`: Creative Commons, only when the user saved their own Jamendo client ID), `query?`, `genre?` (ambient, blues, classical, electronic, folk, hiphop, jazz, lofi, metal, pop, reggae, rock, soundtrack, world), `mood?` (relaxed, happy, sad, energetic, romantic, dark, epic; Audius and Jamendo), `view?` (`trending`, `playlists` on Audius, `featured` on Jamendo, `live` on the Archive), `collection?` (Archive: `live`, `78rpm`, `netlabels`, `audio`), `id?` (a collection id to list its tracks), `limit?`. Returns `tracks` and `collections` with ids; play them with `music_play` `{ discover_ids: [...] }`.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result != "ok" {
            return "Could not reach the free music sources".into();
        }
        let n = data["tracks"].as_array().map(|a| a.len()).unwrap_or(0) + data["collections"].as_array().map(|a| a.len()).unwrap_or(0);
        let src = data["source_name"].as_str().unwrap_or("Discover");
        format!("Found {n} results on {src}")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let source = match pick_source(req.params) {
            Ok(s) => s,
            Err(e) => return Ok(ActionOutcome::error("music_discover", e)),
        };
        if discover::usable(db, req.user_id, source).is_err() {
            return Ok(ActionOutcome::error(
                "music_discover",
                "Jamendo is not set up: it needs the user's own Jamendo client ID, which they can enter in the Music settings (Discover). Use source audius or archive meanwhile.",
            ));
        }
        let sources: Vec<&str> = discover::sources(db, req.user_id).iter().map(|s| s.key()).collect();
        // A collection's tracks.
        if let Some(id) = req.params.param_str("id").filter(|s| !s.trim().is_empty()) {
            return Ok(match discover::collection(db, req.user_id, id.trim()).await {
                Ok((info, tracks)) => ActionOutcome::ok(
                    "music_discover",
                    json!({
                        "source": info.source,
                        "source_name": source.name(),
                        "collection": discover::brief_collection(&info),
                        "tracks": tracks.iter().take(60).map(discover::brief_track).collect::<Vec<_>>(),
                        "count": tracks.len(),
                        "hint": "Play the whole collection with music_play { discover_ids: [collection id] }, or single tracks by their ids.",
                    }),
                ),
                Err(e) => ActionOutcome::error("music_discover", e.to_string()),
            });
        }
        let q = query_of(req.params, &req.ctx.lang);
        match discover::browse(db, req.user_id, source, &q).await {
            Ok(page) => {
                let mut data = json!({
                    "source": source.key(),
                    "source_name": source.name(),
                    "tracks": page.tracks.iter().take(MAX_RESULTS).map(discover::brief_track).collect::<Vec<_>>(),
                    "collections": page.collections.iter().take(MAX_RESULTS).map(discover::brief_collection).collect::<Vec<_>>(),
                    "available_sources": sources,
                });
                if !sources.contains(&"jamendo") {
                    data["jamendo"] = json!("not set up (the user can add their own Jamendo client ID in the Music settings)");
                }
                if page.tracks.is_empty() && page.collections.is_empty() {
                    data["hint"] = json!("Nothing found: try fewer words, another genre or another source.");
                }
                Ok(ActionOutcome::ok("music_discover", data))
            }
            Err(e) => Ok(ActionOutcome::error("music_discover", format!("{} did not answer: {e}", source.name()))),
        }
    }
}

/* ── music_download ──────────────────────────────────────────── */

pub struct Download;

#[async_trait]
impl Tool for Download {
    fn name(&self) -> &str { "music_download" }
    fn step_label(&self) -> &str { "Downloading the track…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `music_download`: save a streamed track as a file in ~/Music/<Artist>/<Album or Discover>/ and add it to the library, only when its licence allows it (Jamendo tracks that allow downloads, Internet Archive items under Creative Commons or public domain; never Audius). params: `{ id }`: a discover track id from `music_discover`, or the id of a streamed track in the queue; without `id`, the streamed track playing now.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result != "ok" {
            return "Could not download the track".into();
        }
        format!("Saved {}", data["path"].as_str().unwrap_or("the track"))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let home = paths::home_for(req.user_id, req.os_home);
        let id = match req.params.param_str("id").filter(|s| !s.trim().is_empty()) {
            Some(id) => id.trim().to_string(),
            None => match crate::state::current(req.user_id)["track_id"].as_str() {
                Some(id) => id.to_string(),
                None => return Ok(ActionOutcome::error("music_download", "Say which track: an id from music_discover.")),
            },
        };
        match discover::download(db, req.user_id, &home, &id).await {
            Ok(done) => Ok(ActionOutcome::ok(
                "music_download",
                json!({
                    "path": paths::display_folder(&home, &done.path),
                    "track": done.track.brief(),
                    "track_id": done.track.id,
                    "tags_written": done.tagged,
                }),
            )),
            Err(e) => Ok(ActionOutcome::error("music_download", e.to_string())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_pick_a_source_and_a_query() {
        assert_eq!(pick_source(&json!({})).unwrap(), Source::Audius);
        assert_eq!(pick_source(&json!({ "collection": "live" })).unwrap(), Source::Archive);
        assert_eq!(pick_source(&json!({ "view": "live" })).unwrap(), Source::Archive);
        assert_eq!(pick_source(&json!({ "source": "Jamendo" })).unwrap(), Source::Jamendo);
        assert!(pick_source(&json!({ "source": "spotify" })).is_err());

        let q = query_of(&json!({ "genre": "Jazz", "mood": "rilassante" }), "it");
        assert_eq!((q.genre, q.mood, q.lang.as_str()), (Some("jazz"), Some("relaxed"), "it"));
        let q = query_of(&json!({ "view": "live", "query": "Grateful Dead" }), "it");
        assert_eq!(q.collection.as_deref(), Some("live"));
        assert_eq!(q.query, "Grateful Dead");
        let q = query_of(&json!({ "collection": "secret" }), "en");
        assert_eq!(q.collection, None);
    }
}
