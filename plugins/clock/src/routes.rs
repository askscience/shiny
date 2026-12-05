//! The clock's REST routes, used by the window (`web/plugin.js`) and the
//! top-bar ringer (`web/hud.js`). Every change wakes the scheduler.

use std::sync::Arc;

use axum::extract::FromRequest;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_path, take_query, user_id, RouteHandler, RouteSpec};
use shiny_plugin_sdk::services::PluginCtx;

use crate::store;

pub fn specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/clock/state", "state"),
        RouteSpec::get("/api/clock/next", "next"),
        RouteSpec::post("/api/clock/alarms", "alarm_create"),
        RouteSpec::put("/api/clock/alarms/:id", "alarm_update"),
        RouteSpec::delete("/api/clock/alarms/:id", "alarm_delete"),
        RouteSpec::post("/api/clock/timers", "timer_create"),
        RouteSpec::put("/api/clock/timers/:id", "timer_update"),
        RouteSpec::delete("/api/clock/timers/:id", "timer_delete"),
        RouteSpec::post("/api/clock/presets", "preset_create"),
        RouteSpec::delete("/api/clock/presets/:id", "preset_delete"),
        RouteSpec::get("/api/clock/cities/search", "city_search"),
        RouteSpec::post("/api/clock/cities", "city_add"),
        RouteSpec::put("/api/clock/cities/:id", "city_move"),
        RouteSpec::delete("/api/clock/cities/:id", "city_remove"),
        RouteSpec::post("/api/clock/rings/:id", "ring_update"),
    ]
}

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "state" => route(ctx, |ctx, uid, _id, _body, _q| state_json(ctx, &uid)),
        "next" => route(ctx, |ctx, uid, _id, _body, _q| {
            catch_up(ctx);
            store::next_for_user(ctx.db(), &uid, store::now_ms())
        }),
        "alarm_create" => route(ctx, |ctx, uid, _id, body, _q| {
            let patch = crate::input::alarm_patch(&body)?;
            let alarm = store::create_alarm(ctx.db(), &uid, patch, &chrono::Local::now())?;
            changed();
            Ok(alarm.json())
        }),
        "alarm_update" => route(ctx, |ctx, uid, id, body, _q| {
            let patch = crate::input::alarm_patch(&body)?;
            let alarm = store::update_alarm(ctx.db(), &uid, &id, patch, &chrono::Local::now())?;
            changed();
            Ok(alarm.json())
        }),
        "alarm_delete" => route(ctx, |ctx, uid, id, _body, _q| {
            store::delete_alarm(ctx.db(), &uid, &id)?;
            changed();
            Ok(json!({ "id": id, "deleted": true }))
        }),
        "timer_create" => route(ctx, |ctx, uid, _id, body, _q| {
            let ms = crate::input::duration_ms(&body)?.ok_or_else(|| AppError::BadRequest("duration required".into()))?;
            let label = body.get("label").and_then(Json::as_str).unwrap_or("");
            let sound = body.get("sound").and_then(Json::as_str);
            let now = store::now_ms();
            let timer = store::create_timer(ctx.db(), &uid, label, ms, sound, now)?;
            changed();
            Ok(timer.json(now))
        }),
        "timer_update" => route(ctx, |ctx, uid, id, body, _q| {
            let op = body.get("op").and_then(Json::as_str).unwrap_or("");
            let ms = body.get("ms").and_then(Json::as_i64);
            let label = body.get("label").and_then(Json::as_str);
            let now = store::now_ms();
            let timer = store::timer_op(ctx.db(), &uid, &id, op, ms, label, now)?;
            changed();
            Ok(timer.json(now))
        }),
        "timer_delete" => route(ctx, |ctx, uid, id, _body, _q| {
            store::delete_timer(ctx.db(), &uid, &id)?;
            changed();
            Ok(json!({ "id": id, "deleted": true }))
        }),
        "preset_create" => route(ctx, |ctx, uid, _id, body, _q| {
            let ms = crate::input::duration_ms(&body)?.ok_or_else(|| AppError::BadRequest("duration required".into()))?;
            let label = body.get("label").and_then(Json::as_str).unwrap_or("");
            store::create_preset(ctx.db(), &uid, label, ms, store::now_ms())
        }),
        "preset_delete" => route(ctx, |ctx, uid, id, _body, _q| {
            store::delete_preset(ctx.db(), &uid, &id)?;
            Ok(json!({ "id": id, "deleted": true }))
        }),
        "city_search" => route(ctx, |_ctx, _uid, _id, _body, q| {
            let now = chrono::Utc::now();
            let hits: Vec<Json> = crate::cities::search(q.q.as_deref().unwrap_or(""), 20)
                .iter()
                .map(|p| crate::cities::place_json(p, now))
                .collect();
            Ok(json!({ "results": hits }))
        }),
        "city_add" => route(ctx, |ctx, uid, _id, body, _q| {
            let place = place_from_body(&body)?;
            let city = store::add_city(ctx.db(), &uid, &place, store::now_ms())?;
            Ok(city.json(chrono::Utc::now()))
        }),
        "city_move" => route(ctx, |ctx, uid, id, body, _q| {
            let delta = body.get("move").and_then(Json::as_i64).unwrap_or(0).signum();
            store::move_city(ctx.db(), &uid, &id, delta)?;
            Ok(json!({ "id": id, "moved": delta }))
        }),
        "city_remove" => route(ctx, |ctx, uid, id, _body, _q| {
            store::remove_city(ctx.db(), &uid, &id)?;
            Ok(json!({ "id": id, "deleted": true }))
        }),
        "ring_update" => route(ctx, |ctx, uid, id, body, _q| {
            let op = body.get("op").and_then(Json::as_str).unwrap_or("dismiss");
            let out = store::ring_op(ctx.db(), &uid, &id, op, store::now_ms())?;
            changed();
            Ok(out)
        }),
        _ => return None,
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Query {
    q: Option<String>,
}

type Handler = fn(&PluginCtx, String, String, Json, Query) -> Result<Json, AppError>;

/// One route: the caller's id, the path id (when the route has one), the JSON
/// body (null when empty) and the query, handed to a synchronous handler on
/// the plugin's runtime.
fn route(ctx: Arc<PluginCtx>, f: Handler) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req).unwrap_or_default();
            let (query, req) = take_query::<Query>(req).await?;
            let bytes = axum::body::Bytes::from_request(req, &())
                .await
                .map_err(|e| AppError::BadRequest(format!("unreadable body: {e}")))?;
            let body: Json = if bytes.iter().all(u8::is_ascii_whitespace) {
                Json::Null
            } else {
                serde_json::from_slice(&bytes).map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))?
            };
            Ok(ok(f(&ctx, uid, id, body, query)?))
        }
    })
}

fn changed() {
    crate::scheduler::wake();
}

/// Fire whatever is due before answering, so a reader polling at the due
/// moment never sees a stale state while the scheduler is waking up.
fn catch_up(ctx: &PluginCtx) {
    if let Err(e) = store::process_due(ctx.db(), &chrono::Local::now()) {
        tracing::warn!("clock: catch-up failed: {e}");
    }
}

/// Everything the window shows, in one answer.
pub fn state_json(ctx: &PluginCtx, uid: &str) -> Result<Json, AppError> {
    catch_up(ctx);
    let db = ctx.db();
    let now = store::now_ms();
    let utc = chrono::Utc::now();
    use chrono::Offset;
    let local_offset = chrono::Local::now().offset().fix().local_minus_utc();
    Ok(json!({
        "now": now,
        "local_offset_seconds": local_offset,
        "sounds": store::SOUNDS,
        "alarms": store::list_alarms(db, uid)?.iter().map(store::Alarm::json).collect::<Vec<_>>(),
        "timers": store::list_timers(db, uid)?.iter().map(|t| t.json(now)).collect::<Vec<_>>(),
        "presets": store::list_presets(db, uid)?,
        "cities": store::list_cities(db, uid)?.iter().map(|c| c.json(utc)).collect::<Vec<_>>(),
        "next": store::next_for_user(db, uid, now)?,
    }))
}

/// A place to save: a known `tz` (with the name and coordinates the search
/// returned), or a `query` resolved against the city list.
fn place_from_body(body: &Json) -> Result<crate::cities::Place, AppError> {
    let s = |k: &str| body.get(k).and_then(Json::as_str).map(str::trim).filter(|s| !s.is_empty());
    if let Some(tz) = s("tz") {
        let mut place = crate::cities::resolve(tz).ok_or_else(|| AppError::BadRequest(format!("unknown time zone '{tz}'")))?;
        if let Some(name) = s("name") {
            // The search hit the user picked: keep its exact name and place.
            if let Some(hit) = crate::cities::search(name, 20).into_iter().find(|p| p.tz == tz && p.name == name) {
                place = hit;
            } else {
                place.name = name.to_string();
                place.country = s("country").unwrap_or("").to_string();
                place.lat = body.get("lat").and_then(Json::as_f64);
                place.lon = body.get("lon").and_then(Json::as_f64);
            }
        }
        return Ok(place);
    }
    let q = s("query").or_else(|| s("city")).or_else(|| s("name")).ok_or_else(|| AppError::BadRequest("city required".into()))?;
    crate::cities::resolve(q).ok_or_else(|| AppError::NotFound(format!("no city or time zone matches '{q}'")))
}
