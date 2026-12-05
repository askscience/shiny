//! The Photos plugin's agent tools: every capability of the window.
//!
//! Search and show take the same filters the window's search uses (dates,
//! place, album, camera, text, kind, favourites). `photos_show` opens the
//! window on the result: the window listens to `agent:actions` and shows
//! the photos the outcome lists (one photo opens straight in the viewer).

use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::db::Db;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::store::{self, Filter, Item};
use crate::{library, ops, paths, places, routes};

/// Items described to the model in a result (the rest are counted).
const BRIEF: usize = 15;
/// Ids a show/search result carries for the window.
const MAX_IDS: usize = 2000;

pub fn all() -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(Search),
        Arc::new(Show),
        Arc::new(Get),
        Arc::new(Albums),
        Arc::new(Favorite),
        Arc::new(TrashTool),
        Arc::new(Rotate),
        Arc::new(Places),
        Arc::new(Export),
        Arc::new(LibraryTool),
    ]
}

fn home(req: &ToolRequest<'_>) -> PathBuf {
    paths::home_for(req.user_id, req.os_home)
}

fn ids_param(p: &Value, key: &str) -> Vec<i64> {
    p.get(key).map(routes::ids_of).unwrap_or_default()
}

fn s(p: &Value, key: &str) -> Option<String> {
    p.param_str(key).map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// The filter the params describe.
pub fn filter_from(p: &Value) -> Filter {
    let ids = ids_param(p, "ids");
    Filter {
        view: s(p, "view"),
        album: s(p, "album"),
        ids: (!ids.is_empty()).then(|| ids.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",")),
        q: s(p, "text").or_else(|| s(p, "query")),
        from: s(p, "from"),
        to: s(p, "to"),
        place: s(p, "place"),
        camera: s(p, "camera"),
        favorites: p.param_bool("favorites"),
        kind: s(p, "kind"),
        ..Default::default()
    }
}

/// Words for what a filter selects ("photos in Roma from 2026-06-01 to ...").
pub fn describe(f: &Filter) -> String {
    let mut parts = Vec::new();
    match f.view.as_deref() {
        Some("favorites") => parts.push("favourites".to_string()),
        Some("videos") => parts.push("videos".to_string()),
        Some("recent") => parts.push("recently added".to_string()),
        Some("trash") => parts.push("in the trash".to_string()),
        _ => {}
    }
    if let Some(a) = &f.album {
        parts.push(format!("album {a}"));
    }
    if let Some(p) = &f.place {
        parts.push(format!("in {p}"));
    }
    match (&f.from, &f.to) {
        (Some(a), Some(b)) => parts.push(format!("from {a} to {b}")),
        (Some(a), None) => parts.push(format!("since {a}")),
        (None, Some(b)) => parts.push(format!("until {b}")),
        _ => {}
    }
    if let Some(c) = &f.camera {
        parts.push(format!("taken with {c}"));
    }
    if let Some(q) = &f.q {
        parts.push(format!("matching \"{q}\""));
    }
    if parts.is_empty() { "all photos".into() } else { parts.join(", ") }
}

/// Run a filter: the full count, ids (bounded) and the first items.
async fn run(db: &Db, uid: &str, home: &std::path::Path, mut f: Filter) -> Result<(Filter, Vec<i64>, Vec<Item>), AppError> {
    places::prepare(db, uid, &mut f).await;
    let compact = store::list(db, uid, &f)?;
    let ids: Vec<i64> = compact.iter().filter_map(|v| v[0].as_i64()).collect();
    let items = store::list_full(db, uid, home, &f, BRIEF as i64)?;
    Ok((f, ids, items))
}

fn span(db: &Db, uid: &str, ids: &[i64]) -> Option<Value> {
    if ids.is_empty() {
        return None;
    }
    let first = store::item(db, uid, *ids.last()?).ok()??;
    let last = store::item(db, uid, ids[0]).ok()??;
    Some(json!({ "first": first.taken_at, "last": last.taken_at }))
}

/* ── photos_search ───────────────────────────────────────────── */

pub struct Search;


#[async_trait]
impl Tool for Search {
    fn name(&self) -> &str { "photos_search" }
    fn aliases(&self) -> &[&str] { &["photo_search", "search_photos"] }
    fn step_label(&self) -> &str { "Searching your photos…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `photos_search`: find photos and videos in the user's library by date range, place (city, region or country, any language), album, camera, file name or text, favourites or kind. params: `{ text?, from?, to?, place?, album?, camera?, kind?, favorites?, view?, limit? }` (dates `YYYY-MM-DD`, `YYYY-MM` or `YYYY`, inclusive); returns the count, the date span and the first photos (id, name, taken_at, place, camera). Use `photos_show` with the same params to put them on screen.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Found {} photos", data["count"].as_i64().unwrap_or(0))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let home = home(&req);
        let mut f = filter_from(req.params);
        f.limit = None;
        let (f, ids, items) = run(db, req.user_id, &home, f).await?;
        let limit = req.params.param_u32("limit").unwrap_or(BRIEF as u32).clamp(1, 50) as usize;
        Ok(ActionOutcome::ok(
            "photos_search",
            json!({
                "selection": describe(&f),
                "count": ids.len(),
                "span": span(db, req.user_id, &ids),
                "photos": items.iter().take(limit).map(Item::brief).collect::<Vec<_>>(),
                "ids": ids.iter().take(200).collect::<Vec<_>>(),
            }),
        ))
    }
}

/* ── photos_show ─────────────────────────────────────────────── */

pub struct Show;

#[async_trait]
impl Tool for Show {
    fn name(&self) -> &str { "photos_show" }
    fn aliases(&self) -> &[&str] { &["show_photos", "photos_open", "open_photos"] }
    fn step_label(&self) -> &str { "Opening your photos…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `photos_show`: open the Photos window on photos: the same filters as `photos_search` (or `ids`), plus `title?: string` for the view and `viewer?: boolean` to open the first one full screen (a single photo always opens in the viewer), `slideshow?: boolean` to play them as a slideshow. With no filter it opens the library.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        format!("Showed {} photos", data["count"].as_i64().unwrap_or(0))
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let home = home(&req);
        let f = filter_from(req.params);
        let unfiltered = f.ids.is_none() && f.q.is_none() && f.from.is_none() && f.to.is_none() && f.place.is_none()
            && f.album.is_none() && f.camera.is_none() && f.kind.is_none() && f.favorites.is_none();
        let (f, ids, items) = run(db, req.user_id, &home, f).await?;
        if ids.is_empty() && !unfiltered {
            return Ok(ActionOutcome::error("photos_show", format!("No photos match ({}).", describe(&f))));
        }
        let title = s(req.params, "title").unwrap_or_else(|| describe(&f));
        Ok(ActionOutcome::ok(
            "photos_show",
            json!({
                "selection": describe(&f),
                "title": title,
                "count": ids.len(),
                "view": if unfiltered { f.view.clone().unwrap_or_else(|| "all".into()) } else { "results".into() },
                "ids": if unfiltered { Vec::new() } else { ids.iter().take(MAX_IDS).copied().collect::<Vec<_>>() },
                "viewer": req.params.param_bool("viewer").unwrap_or(ids.len() == 1),
                "slideshow": req.params.param_bool("slideshow").unwrap_or(false),
                "photos": items.iter().take(5).map(Item::brief).collect::<Vec<_>>(),
            }),
        ))
    }
}

/* ── photos_get ──────────────────────────────────────────────── */

pub struct Get;

#[async_trait]
impl Tool for Get {
    fn name(&self) -> &str { "photos_get" }
    fn step_label(&self) -> &str { "Reading the photo's details…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `photos_get`: everything about one photo or video: date taken, place and coordinates, camera, lens, exposure, size, file path, albums, favourite. params: `{ id: number }`.")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let Some(id) = ids_param(req.params, "id").first().copied() else {
            return Ok(ActionOutcome::error("photos_get", "id required (from photos_search)"));
        };
        let home = home(&req);
        let mut v = store::item_json(ctx.db(), req.user_id, &home, id)?;
        if let Some(o) = v.as_object_mut() {
            for k in ["thumb_url", "file_url", "download_url", "display_url", "display_rotation", "mime"] {
                o.remove(k);
            }
        }
        Ok(ActionOutcome::ok("photos_get", v))
    }
}

/* ── photos_albums ───────────────────────────────────────────── */

pub struct Albums;

#[async_trait]
impl Tool for Albums {
    fn name(&self) -> &str { "photos_albums" }
    fn aliases(&self) -> &[&str] { &["photos_album"] }
    fn step_label(&self) -> &str { "Updating your albums…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `photos_albums`: the user's photo albums. params: `{ action?: \"list\"|\"create\"|\"add\"|\"remove\"|\"rename\"|\"delete\"|\"cover\", album?: string (name or id), name?: string (for create/rename), ids?: number[] }`. `add` and `create` also take the `photos_search` filters instead of ids (\"add my Rome photos to the album Italy\"). `cover` sets the album cover to the first id.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        data["message"].as_str().unwrap_or("Albums updated").to_string()
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let uid = req.user_id;
        let p = req.params;
        let action = s(p, "action").unwrap_or_else(|| "list".into());
        let home = home(&req);
        // Items named by ids or by filters (never the whole library by accident).
        let pick = |f: Filter| async move {
            let has = f.ids.is_some() || f.q.is_some() || f.from.is_some() || f.to.is_some() || f.place.is_some() || f.camera.is_some() || f.favorites.is_some();
            if !has {
                return Ok::<Vec<i64>, AppError>(Vec::new());
            }
            let (_, ids, _) = run(db, uid, &home, f).await?;
            Ok(ids)
        };
        let album_of = |name: Option<String>| -> Result<(i64, String), AppError> {
            let name = name.ok_or_else(|| AppError::BadRequest("album required".into()))?;
            store::find_album(db, uid, &name)?.ok_or_else(|| AppError::NotFound(format!("No album called \"{name}\". Use photos_albums to list them.")))
        };
        let mut f = filter_from(p);
        f.album = None;
        let out = match action.as_str() {
            "create" => {
                let name = s(p, "name").or_else(|| s(p, "album")).ok_or_else(|| AppError::BadRequest("name required".into()))?;
                let id = store::create_album(db, uid, &name)?;
                let ids = pick(f).await?;
                let added = store::album_add(db, uid, id, &ids)?;
                json!({ "album_id": id, "name": name, "added": added, "message": format!("Created the album {name} with {added} photos") })
            }
            "add" => {
                let (id, name) = album_of(s(p, "album"))?;
                let ids = pick(f).await?;
                if ids.is_empty() {
                    return Ok(ActionOutcome::error("photos_albums", "no photos to add: give ids or search filters"));
                }
                let added = store::album_add(db, uid, id, &ids)?;
                json!({ "album_id": id, "name": name, "added": added, "message": format!("Added {added} photos to {name}") })
            }
            "remove" => {
                let (id, name) = album_of(s(p, "album"))?;
                let removed = store::album_remove(db, uid, id, &ids_param(p, "ids"))?;
                json!({ "album_id": id, "name": name, "removed": removed, "message": format!("Removed {removed} photos from {name}") })
            }
            "rename" => {
                let (id, old) = album_of(s(p, "album"))?;
                let name = s(p, "name").ok_or_else(|| AppError::BadRequest("name required".into()))?;
                store::rename_album(db, uid, id, &name)?;
                json!({ "album_id": id, "name": name, "message": format!("Renamed {old} to {name}") })
            }
            "delete" => {
                let (id, name) = album_of(s(p, "album"))?;
                store::delete_album(db, uid, id)?;
                json!({ "album_id": id, "deleted": true, "message": format!("Deleted the album {name} (the photos stay in the library)") })
            }
            "cover" => {
                let (id, name) = album_of(s(p, "album"))?;
                let cover = ids_param(p, "ids").first().copied().or_else(|| ids_param(p, "id").first().copied());
                store::set_cover(db, uid, id, cover)?;
                json!({ "album_id": id, "cover_id": cover, "message": format!("Set the cover of {name}") })
            }
            _ => {
                let list = store::albums(db, uid)?;
                let brief: Vec<Value> = list.iter().map(|a| json!({ "id": a["id"], "name": a["name"], "count": a["count"] })).collect();
                json!({ "albums": brief, "message": format!("{} albums", brief.len()) })
            }
        };
        Ok(ActionOutcome::ok("photos_albums", out))
    }
}

/* ── photos_favorite ─────────────────────────────────────────── */

pub struct Favorite;

#[async_trait]
impl Tool for Favorite {
    fn name(&self) -> &str { "photos_favorite" }
    fn step_label(&self) -> &str { "Updating favourites…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `photos_favorite`: mark photos as favourites or unmark them. params: `{ ids: number[], on?: boolean (default true) }`.")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let ids = ids_param(req.params, "ids");
        if ids.is_empty() {
            return Ok(ActionOutcome::error("photos_favorite", "ids required"));
        }
        let on = req.params.param_bool("on").unwrap_or(true);
        let n = store::set_favorite(ctx.db(), req.user_id, &ids, on)?;
        Ok(ActionOutcome::ok("photos_favorite", json!({ "changed": n, "favorite": on, "ids": ids })))
    }
}

/* ── photos_trash ────────────────────────────────────────────── */

pub struct TrashTool;

#[async_trait]
impl Tool for TrashTool {
    fn name(&self) -> &str { "photos_trash" }
    fn step_label(&self) -> &str { "Updating the trash…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `photos_trash`: delete photos (moved to the Trash, restorable), restore them, delete them for good or empty the trash. params: `{ action?: \"trash\"|\"restore\"|\"delete\"|\"empty\" (default trash), ids?: number[] }`. `delete` and `empty` are permanent: only on the user's explicit request.")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let home = home(&req);
        let ids = ids_param(req.params, "ids");
        let action = s(req.params, "action").unwrap_or_else(|| "trash".into());
        if action != "empty" && ids.is_empty() {
            return Ok(ActionOutcome::error("photos_trash", "ids required"));
        }
        let out = match action.as_str() {
            "restore" => json!({ "restored": ops::restore(db, req.user_id, &home, &ids)? }),
            "delete" => json!({ "deleted": ops::delete_forever(db, req.user_id, &home, &ids)? }),
            "empty" => json!({ "deleted": ops::empty_trash(db, req.user_id, &home)? }),
            _ => json!({ "trashed": ops::trash(db, req.user_id, &home, &ids)?, "trash": ops::trash_display(&home) }),
        };
        Ok(ActionOutcome::ok("photos_trash", out))
    }
}

/* ── photos_rotate ───────────────────────────────────────────── */

pub struct Rotate;

#[async_trait]
impl Tool for Rotate {
    fn name(&self) -> &str { "photos_rotate" }
    fn step_label(&self) -> &str { "Rotating the photo…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `photos_rotate`: rotate a photo a quarter turn (lossless for JPEG). params: `{ id: number, direction?: \"right\"|\"left\" (default right), turns?: number }`.")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let Some(id) = ids_param(req.params, "id").first().copied() else {
            return Ok(ActionOutcome::error("photos_rotate", "id required"));
        };
        let mut turns = req.params.param_f64("turns").map(|t| t as i64).unwrap_or(1);
        if s(req.params, "direction").as_deref() == Some("left") {
            turns = -turns;
        }
        let r = ops::rotate(ctx.db(), req.user_id, &home(&req), id, turns).await?;
        Ok(ActionOutcome::ok("photos_rotate", r))
    }
}

/* ── photos_places ───────────────────────────────────────────── */

pub struct Places;

#[async_trait]
impl Tool for Places {
    fn name(&self) -> &str { "photos_places" }
    fn step_label(&self) -> &str { "Listing your photo places…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `photos_places`: the places the user's geotagged photos were taken (city and country with photo counts), and the cameras used. params: `{}`.")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let p = store::places(db, req.user_id)?;
        let list: Vec<Value> = p["places"]
            .as_array()
            .map(|a| {
                a.iter()
                    .take(60)
                    .map(|g| json!({ "place": if g["name"].as_str().unwrap_or("").is_empty() { json!(format!("{:.3}, {:.3}", g["lat"].as_f64().unwrap_or(0.0), g["lon"].as_f64().unwrap_or(0.0))) } else { g["name"].clone() }, "country": g["country"], "count": g["count"] }))
                    .collect()
            })
            .unwrap_or_default();
        Ok(ActionOutcome::ok(
            "photos_places",
            json!({ "places": list, "unnamed_pending": places::pending_count(db), "cameras": store::cameras(db, req.user_id)? }),
        ))
    }
}

/* ── photos_export ───────────────────────────────────────────── */

pub struct Export;

#[async_trait]
impl Tool for Export {
    fn name(&self) -> &str { "photos_export" }
    fn step_label(&self) -> &str { "Copying the photos…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `photos_export`: copy photos into a folder of the user's home (to share or send them). params: `{ ids: number[], folder: string (e.g. \"~/Desktop/Rome\") }`.")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let ids = ids_param(req.params, "ids");
        let Some(folder) = s(req.params, "folder") else {
            return Ok(ActionOutcome::error("photos_export", "folder required"));
        };
        if ids.is_empty() {
            return Ok(ActionOutcome::error("photos_export", "ids required"));
        }
        let home = home(&req);
        let f = Filter { ids: Some(ids.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",")), ..Default::default() };
        let items = store::list_full(ctx.db(), req.user_id, &home, &f, 5000)?;
        let (shown, n) = ops::export_to_folder(&home, &items, &folder)?;
        Ok(ActionOutcome::ok("photos_export", json!({ "folder": shown, "copied": n })))
    }
}

/* ── photos_library ──────────────────────────────────────────── */

pub struct LibraryTool;

#[async_trait]
impl Tool for LibraryTool {
    fn name(&self) -> &str { "photos_library" }
    fn step_label(&self) -> &str { "Checking your photo library…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `photos_library`: the library's state and folders. params: `{ action?: \"status\"|\"scan\"|\"add_folder\"|\"remove_folder\", folder?: string, include_drives?: boolean, online_places?: boolean }`. The library is the Pictures folder plus added folders and the DCIM folder of plugged-in cameras and cards; `scan` looks for new photos now.")
    }
    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let uid = req.user_id;
        let home = home(&req);
        let p = req.params;
        match s(p, "action").as_deref() {
            Some("add_folder") => {
                let f = s(p, "folder").ok_or_else(|| AppError::BadRequest("folder required".into()))?;
                library::add_folder(db, uid, &home, &f)?;
            }
            Some("remove_folder") => {
                let f = s(p, "folder").ok_or_else(|| AppError::BadRequest("folder required".into()))?;
                library::remove_folder(db, uid, &home, &f)?;
            }
            _ => {}
        }
        if let Some(v) = p.param_bool("include_drives") {
            library::set_setting(db, uid, "include_drives", if v { "1" } else { "0" })?;
        }
        if let Some(v) = p.param_bool("online_places") {
            library::set_setting(db, uid, "online_places", if v { "1" } else { "0" })?;
        }
        let wants_scan = matches!(s(p, "action").as_deref(), Some("scan" | "add_folder")) || p.param_bool("include_drives").is_some();
        let started = wants_scan
            && crate::plugin::shared_ctx().map(|c| routes::start_scan(c, uid.to_string(), home.clone(), false)).unwrap_or(false);
        let mut st = routes::status_json(ctx, uid, &home)?;
        st["scan_started"] = json!(started);
        Ok(ActionOutcome::ok("photos_library", st))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_from_params() {
        let f = filter_from(&json!({ "place": "Roma", "from": "2026-06-21", "to": "2026-09-22", "ids": [1, "2"] }));
        assert_eq!(f.place.as_deref(), Some("Roma"));
        assert_eq!(f.ids.as_deref(), Some("1,2"));
        assert_eq!(describe(&f), "in Roma, from 2026-06-21 to 2026-09-22");
        assert_eq!(describe(&Filter::default()), "all photos");
    }
}
