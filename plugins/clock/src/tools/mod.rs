//! The assistant's clock tools: the same alarms, timers and world clock the
//! window shows, through the same store.

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::store;
use crate::time::human_span;

fn action(req: &ToolRequest<'_>, default: &str) -> String {
    req.params
        .param_str("action")
        .or_else(|| req.params.param_str("op"))
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default.to_string())
}

fn key(req: &ToolRequest<'_>, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| req.params.param_str(k)).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// An alarm's JSON plus how long until it rings, for the model's reply.
fn alarm_out(a: &store::Alarm, now: i64) -> Value {
    let mut v = a.json();
    if let Some(at) = a.next_at {
        v["rings_in"] = json!(human_span(at - now));
        v["rings_at"] = json!(chrono::DateTime::from_timestamp_millis(at)
            .map(|d| d.with_timezone(&chrono::Local).format("%a %Y-%m-%d %H:%M").to_string()));
    }
    v
}

/* ── clock_alarm ─────────────────────────────────────────────── */

pub struct ClockAlarm;

#[async_trait]
impl Tool for ClockAlarm {
    fn name(&self) -> &str { "clock_alarm" }
    fn aliases(&self) -> &[&str] { &["set_alarm", "alarm", "wake_me", "alarm_create", "create_alarm", "list_alarms", "delete_alarm"] }
    fn step_label(&self) -> &str { "Setting the alarm…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `clock_alarm`: Alarms that ring even with the Clock window closed. params: `{ action: \"create\"|\"list\"|\"delete\"|\"toggle\"|\"update\", time?: string, in_minutes?: number, days?: string|string[], label?: string, sound?: \"classic\"|\"chime\"|\"digital\"|\"gentle\"|\"bell\", snooze_minutes?: number, enabled?: boolean, alarm?: string }`. `create` needs `time` (\"07:00\", \"7am\") or `in_minutes`; `days` is \"once\" (default), \"daily\", \"weekdays\", \"weekends\" or day names like [\"mon\",\"wed\"]. `delete`/`toggle`/`update` pick the alarm with `alarm` (its id, label or time); `toggle` flips it on/off unless `enabled` is given. Returns the alarm with `rings_in`.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result == "error" {
            return "Alarm change failed".into();
        }
        match data.get("action").and_then(Value::as_str) {
            Some("list") => format!("Listed {} alarm(s)", data["alarms"].as_array().map_or(0, Vec::len)),
            Some("delete") => format!("Deleted the {} alarm", data["alarm"]["time"].as_str().unwrap_or("")),
            Some(a) => format!(
                "Alarm {} {} ({}){}",
                data["alarm"]["time"].as_str().unwrap_or(""),
                if data["alarm"]["enabled"].as_bool() == Some(false) { "off" } else { "on" },
                data["alarm"]["repeat"].as_str().unwrap_or(""),
                if a == "create" { format!(", rings in {}", data["alarm"]["rings_in"].as_str().unwrap_or("?")) } else { String::new() }
            ),
            None => "Alarm updated".into(),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let uid = req.user_id;
        let now = chrono::Local::now();
        let now_ms = now.timestamp_millis();
        let act = action(&req, if req.params.get("time").is_some() || req.params.get("in_minutes").is_some() { "create" } else { "list" });
        let pick = || -> Result<store::Alarm, AppError> {
            let k = key(&req, &["alarm", "id", "alarm_id", "label", "time"]).ok_or_else(|| AppError::BadRequest("say which alarm: `alarm` = its id, label or time".into()))?;
            store::resolve_alarm(db, uid, &k)?.ok_or_else(|| AppError::NotFound(format!("no alarm matches '{k}'")))
        };
        let out = match act.as_str() {
            "list" | "show" => {
                let alarms: Vec<Value> = store::list_alarms(db, uid)?.iter().map(|a| alarm_out(a, now_ms)).collect();
                json!({ "action": "list", "alarms": alarms })
            }
            "create" | "add" | "set" | "new" => {
                let mut patch = crate::input::alarm_patch(req.params)?;
                if let Some(mins) = req.params.param_f64("in_minutes").or_else(|| req.params.param_f64("in")) {
                    let at = now + chrono::Duration::seconds((mins * 60.0).round() as i64);
                    use chrono::Timelike;
                    patch.hour = Some(at.hour());
                    patch.minute = Some(at.minute());
                }
                let a = store::create_alarm(db, uid, patch, &now)?;
                json!({ "action": "create", "alarm": alarm_out(&a, now_ms) })
            }
            "delete" | "remove" | "cancel" => {
                let a = pick()?;
                store::delete_alarm(db, uid, &a.id)?;
                json!({ "action": "delete", "alarm": a.json() })
            }
            "toggle" | "enable" | "disable" | "on" | "off" => {
                let a = pick()?;
                let enabled = req.params.param_bool("enabled").unwrap_or(match act.as_str() {
                    "enable" | "on" => true,
                    "disable" | "off" => false,
                    _ => !a.enabled,
                });
                let a = store::update_alarm(db, uid, &a.id, store::AlarmPatch { enabled: Some(enabled), ..Default::default() }, &now)?;
                json!({ "action": "toggle", "alarm": alarm_out(&a, now_ms) })
            }
            "update" | "edit" | "change" => {
                let k = key(&req, &["alarm", "id", "alarm_id"]).ok_or_else(|| AppError::BadRequest("say which alarm: `alarm` = its id, label or time".into()))?;
                let a = store::resolve_alarm(db, uid, &k)?.ok_or_else(|| AppError::NotFound(format!("no alarm matches '{k}'")))?;
                let patch = crate::input::alarm_patch(req.params)?;
                let a = store::update_alarm(db, uid, &a.id, patch, &now)?;
                json!({ "action": "update", "alarm": alarm_out(&a, now_ms) })
            }
            other => return Err(AppError::BadRequest(format!("unknown action '{other}': use create, list, delete, toggle or update"))),
        };
        crate::scheduler::wake();
        Ok(ActionOutcome::ok("clock_alarm", out))
    }
}

/* ── clock_timer ─────────────────────────────────────────────── */

pub struct ClockTimer;

#[async_trait]
impl Tool for ClockTimer {
    fn name(&self) -> &str { "clock_timer" }
    fn aliases(&self) -> &[&str] { &["timer", "set_timer", "start_timer", "countdown", "list_timers", "cancel_timer"] }
    fn step_label(&self) -> &str { "Setting the timer…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `clock_timer`: Countdown timers (several at once; they keep running with the window closed and notify when done). params: `{ action: \"start\"|\"list\"|\"cancel\"|\"pause\"|\"resume\"|\"extend\", duration?: string, minutes?: number, seconds?: number, hours?: number, label?: string, preset?: string, timer?: string, all?: boolean }`. `start` needs a duration (\"10m\", \"1h30\", \"90s\", or minutes/seconds/hours) or a saved `preset` name; `label` names it (\"Pasta\"). `cancel`/`pause`/`resume`/`extend` pick a timer with `timer` (id or label; may be omitted when only one runs); `cancel` with `all: true` cancels every timer; `extend` adds `duration` to it (default 1 minute).")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result == "error" {
            return "Timer change failed".into();
        }
        let t = &data["timer"];
        let name = t["label"].as_str().filter(|s| !s.is_empty()).map(|s| format!(" \"{s}\"")).unwrap_or_default();
        match data.get("action").and_then(Value::as_str) {
            Some("list") => format!("Listed {} timer(s)", data["timers"].as_array().map_or(0, Vec::len)),
            Some("start") => format!("Started a {} timer{name}", human_span(t["duration_ms"].as_i64().unwrap_or(0))),
            Some("cancel") => format!("Cancelled {} timer(s)", data["cancelled"].as_array().map_or(0, Vec::len)),
            Some(a) => format!("Timer{name} {a}: {} left", t["remaining"].as_str().unwrap_or("")),
            None => "Timer updated".into(),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let uid = req.user_id;
        let now = store::now_ms();
        let has_duration = crate::input::duration_ms(req.params)?.is_some() || req.params.get("preset").is_some();
        let act = action(&req, if has_duration { "start" } else { "list" });
        let pick = || -> Result<store::Timer, AppError> {
            let k = key(&req, &["timer", "id", "timer_id", "name"]).or_else(|| if act == "start" { None } else { key(&req, &["label"]) });
            store::resolve_timer(db, uid, k.as_deref())?.ok_or_else(|| match k {
                Some(k) => AppError::NotFound(format!("no timer matches '{k}'")),
                None => AppError::BadRequest("several timers (or none) are set: say which with `timer`".into()),
            })
        };
        let out = match act.as_str() {
            "list" | "show" | "status" => {
                let timers: Vec<Value> = store::list_timers(db, uid)?.iter().map(|t| t.json(now)).collect();
                json!({ "action": "list", "timers": timers })
            }
            "start" | "create" | "set" | "new" | "add" => {
                let mut label = req.params.param_str("label").or_else(|| req.params.param_str("name")).unwrap_or_default();
                let ms = match crate::input::duration_ms(req.params)? {
                    Some(ms) => ms,
                    None => {
                        let preset = req.params.param_str("preset").unwrap_or_default();
                        let (name, ms) = store::find_preset(db, uid, &preset)?
                            .ok_or_else(|| AppError::BadRequest("duration required (e.g. \"10m\"), or the name of a saved preset".into()))?;
                        if label.is_empty() {
                            label = name;
                        }
                        ms
                    }
                };
                let sound = req.params.param_str("sound");
                let t = store::create_timer(db, uid, &label, ms, sound.as_deref(), now)?;
                json!({ "action": "start", "timer": t.json(now) })
            }
            "cancel" | "delete" | "stop" | "remove" => {
                let victims = if req.params.param_bool("all").unwrap_or(false) {
                    store::list_timers(db, uid)?
                } else {
                    vec![pick()?]
                };
                for t in &victims {
                    store::delete_timer(db, uid, &t.id)?;
                }
                json!({ "action": "cancel", "cancelled": victims.iter().map(|t| t.json(now)).collect::<Vec<_>>() })
            }
            "pause" | "resume" => {
                let t = pick()?;
                let t = store::timer_op(db, uid, &t.id, &act, None, None, now)?;
                json!({ "action": act, "timer": t.json(now) })
            }
            "extend" | "more" | "add_time" | "plus" => {
                let t = pick()?;
                let ms = crate::input::duration_ms(req.params)?.unwrap_or(60_000);
                let t = store::timer_op(db, uid, &t.id, "extend", Some(ms), None, now)?;
                json!({ "action": "extend", "timer": t.json(now) })
            }
            other => return Err(AppError::BadRequest(format!("unknown action '{other}': use start, list, cancel, pause, resume or add"))),
        };
        crate::scheduler::wake();
        Ok(ActionOutcome::ok("clock_timer", out))
    }
}

/* ── clock_world ─────────────────────────────────────────────── */

pub struct ClockWorld;

#[async_trait]
impl Tool for ClockWorld {
    fn name(&self) -> &str { "clock_world" }
    fn aliases(&self) -> &[&str] { &["world_clock", "add_city", "world_clocks"] }
    fn step_label(&self) -> &str { "Updating the world clock…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `clock_world`: The cities on the Clock window's world clock. params: `{ action: \"add\"|\"list\"|\"remove\", city?: string }`. `add`/`remove` need `city` (a city name in any common spelling, or an IANA zone like \"Asia/Tokyo\"). `list` returns each city's local time, UTC offset and whether it is day there.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result == "error" {
            return "World clock change failed".into();
        }
        match data.get("action").and_then(Value::as_str) {
            Some("add") => format!("Added {} to the world clock", data["city"]["name"].as_str().unwrap_or("")),
            Some("remove") => format!("Removed {} from the world clock", data["city"]["name"].as_str().unwrap_or("")),
            _ => format!("World clock: {} cities", data["cities"].as_array().map_or(0, Vec::len)),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let uid = req.user_id;
        let utc = chrono::Utc::now();
        let city = key(&req, &["city", "place", "name", "tz", "timezone", "zone"]);
        let act = action(&req, if city.is_some() { "add" } else { "list" });
        let out = match act.as_str() {
            "list" | "show" => {
                json!({ "action": "list", "cities": store::list_cities(db, uid)?.iter().map(|c| c.json(utc)).collect::<Vec<_>>() })
            }
            "add" | "create" => {
                let q = city.ok_or_else(|| AppError::BadRequest("city required".into()))?;
                let place = crate::cities::resolve(&q).ok_or_else(|| AppError::NotFound(format!("no city or time zone matches '{q}'")))?;
                let c = store::add_city(db, uid, &place, store::now_ms())?;
                json!({ "action": "add", "city": c.json(utc) })
            }
            "remove" | "delete" => {
                let q = city.ok_or_else(|| AppError::BadRequest("city required".into()))?;
                let saved = match store::resolve_city(db, uid, &q)? {
                    Some(c) => Some(c),
                    None => match crate::cities::resolve(&q) {
                        Some(p) => store::list_cities(db, uid)?.into_iter().find(|c| c.place.tz == p.tz && c.place.name == p.name),
                        None => None,
                    },
                };
                let c = saved.ok_or_else(|| AppError::NotFound(format!("'{q}' is not on the world clock")))?;
                store::remove_city(db, uid, &c.id)?;
                json!({ "action": "remove", "city": c.json(utc) })
            }
            other => return Err(AppError::BadRequest(format!("unknown action '{other}': use add, list or remove"))),
        };
        Ok(ActionOutcome::ok("clock_world", out))
    }
}

/* ── clock_time_in ───────────────────────────────────────────── */

pub struct ClockTimeIn;

#[async_trait]
impl Tool for ClockTimeIn {
    fn name(&self) -> &str { "clock_time_in" }
    fn aliases(&self) -> &[&str] { &["time_in", "what_time_is_it_in", "local_time", "timezone"] }
    fn step_label(&self) -> &str { "Checking the time…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `clock_time_in`: The current time in a city or time zone. params: `{ city: string }`. returns `local_time`, `local_date`, `weekday`, `offset` (from UTC), `difference` from here, and `is_day`.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result == "error" {
            return "Time lookup failed".into();
        }
        format!(
            "{} in {} ({})",
            data["local_time"].as_str().unwrap_or(""),
            data["name"].as_str().unwrap_or(""),
            data["difference"].as_str().unwrap_or("")
        )
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let q = key(&req, &["city", "place", "location", "tz", "timezone", "zone", "name"])
            .ok_or_else(|| AppError::BadRequest("city required".into()))?;
        let place = crate::cities::resolve(&q).ok_or_else(|| AppError::NotFound(format!("no city or time zone matches '{q}'")))?;
        let utc = chrono::Utc::now();
        let mut v = crate::cities::place_json(&place, utc);
        use chrono::Offset;
        let here = chrono::Local::now().offset().fix().local_minus_utc();
        let theirs = v["offset_seconds"].as_i64().unwrap_or(0) as i32;
        v["difference"] = json!(difference_label(theirs - here));
        v["local_here"] = json!(chrono::Local::now().format("%H:%M").to_string());
        Ok(ActionOutcome::ok("clock_time_in", v))
    }
}

/// "same time as here", "3 h ahead", "5 h 30 min behind".
pub fn difference_label(secs: i32) -> String {
    if secs == 0 {
        return "same time as here".into();
    }
    let a = secs.unsigned_abs();
    let (h, m) = (a / 3600, (a % 3600) / 60);
    let span = match (h, m) {
        (0, m) => format!("{m} min"),
        (h, 0) => format!("{h} h"),
        (h, m) => format!("{h} h {m} min"),
    };
    format!("{span} {}", if secs > 0 { "ahead" } else { "behind" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn differences() {
        assert_eq!(difference_label(0), "same time as here");
        assert_eq!(difference_label(3 * 3600), "3 h ahead");
        assert_eq!(difference_label(-(5 * 3600 + 1800)), "5 h 30 min behind");
        assert_eq!(difference_label(2700), "45 min ahead");
    }
}
