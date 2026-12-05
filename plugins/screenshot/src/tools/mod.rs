//! Screenshot agent tools: everything the window does, for the assistant.
//!
//! Taking a screenshot is only *requested* by the agent: the top-bar module
//! (web/hud.js) asks the user to confirm on screen, like Capture does for a
//! recording, because nothing should read the screen on its own. Everything
//! else works on the history directly, through the same store the routes
//! use. Text returned to the model stays English.

use std::path::PathBuf;

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest, UiText};

use crate::{clipboard, grab, store, Rect};

/// Every tool, in registration order.
pub fn all() -> Vec<std::sync::Arc<dyn Tool>> {
    vec![
        std::sync::Arc::new(ScreenshotTake),
        std::sync::Arc::new(ScreenshotList),
        std::sync::Arc::new(ScreenshotAnnotate),
        std::sync::Arc::new(ScreenshotSave),
        std::sync::Arc::new(ScreenshotCopy),
        std::sync::Arc::new(ScreenshotOpen),
        std::sync::Arc::new(ScreenshotDelete),
    ]
}

fn home(req: &ToolRequest<'_>) -> PathBuf {
    req.os_home
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn ui(key: &str, text: &str) -> Option<UiText> {
    Some(UiText::keyed(key, text))
}

/// The shot the call names (`shot_id`, `id`), the newest when none.
fn target(ctx: &PluginCtx, req: &ToolRequest<'_>) -> Result<store::Shot, AppError> {
    let key = ["shot_id", "id", "shot", "screenshot"]
        .iter()
        .find_map(|k| req.params.param_str(k))
        .unwrap_or_default();
    store::resolve(ctx.db(), req.user_id, &key)
}

/* ── screenshot_take ────────────────────────────────────────── */

pub struct ScreenshotTake;

#[async_trait]
impl Tool for ScreenshotTake {
    fn name(&self) -> &str { "screenshot_take" }
    fn aliases(&self) -> &[&str] { &["take_screenshot", "screenshot", "screen_capture", "capture_screenshot"] }
    fn step_label(&self) -> &str { "Getting the screenshot ready…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.take", "Getting the screenshot ready…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `screenshot_take`: Ask to take a screenshot; the user confirms on screen first, nothing is captured before. params: `{ mode?: \"full\"|\"window\"|\"region\" (default full), window?: string (window title or app name, for mode window; default the focused window), delay?: 0|3|5|10 (seconds) }`. Returns `pending: true`: the shot appears in `screenshot_list` once the user confirmed.")
    }
    fn humanize(&self, r: &str, _d: &Value) -> String {
        if r == "error" { "Could not ask for a screenshot".into() } else { "Asked the user to confirm a screenshot".into() }
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        if !grab::available() {
            return Ok(ActionOutcome::error("screenshot_take", grab::UNSUPPORTED));
        }
        let p = req.params;
        let mode = p.param_str("mode").or_else(|| p.param_str("source")).unwrap_or_else(|| "full".into()).to_lowercase();
        let mode = match mode.as_str() {
            "screen" | "fullscreen" | "full_screen" | "desktop" | "full" => "full",
            "window" | "app" => "window",
            "region" | "area" | "selection" => "region",
            _ => return Err(AppError::BadRequest("mode must be full, window or region".into())),
        };
        let delay = p
            .get("delay")
            .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.trim_end_matches('s').parse().ok())))
            .map(|d| [0, 3, 5, 10].into_iter().min_by_key(|c| (c - d.round() as i64).abs()).unwrap_or(0))
            .unwrap_or(0);
        Ok(ActionOutcome::ok(
            "screenshot_take",
            json!({
                "pending": true,
                "request": { "mode": mode, "window": p.param_str("window").or_else(|| p.param_str("app")), "delay": delay },
                "note": "The user must confirm on screen before anything is captured. Tell them so in one short sentence. You cannot see the picture: describe it only from what the user tells you.",
            }),
        ))
    }
}

/* ── screenshot_list ────────────────────────────────────────── */

pub struct ScreenshotList;

#[async_trait]
impl Tool for ScreenshotList {
    fn name(&self) -> &str { "screenshot_list" }
    fn aliases(&self) -> &[&str] { &["list_screenshots", "screenshots", "recent_screenshots"] }
    fn step_label(&self) -> &str { "Looking at your screenshots…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.list", "Looking at your screenshots…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `screenshot_list`: The recent screenshots, newest first. params: `{ limit?: number (default 10) }`. Each has `shot_id`, `mode`, `window`, `width`/`height` (original pixels, the coordinate space for annotations), `output_size` (after the crop), `annotations`, `saved_path`, `created_at`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        format!("Found {} screenshots", d.get("count").and_then(|v| v.as_u64()).unwrap_or(0))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let limit = req.params.get("limit").and_then(|v| v.as_u64()).unwrap_or(10) as usize;
        let shots = store::list(ctx.db(), req.user_id, limit)?;
        let list: Vec<Value> = shots.iter().map(|s| s.brief()).collect();
        Ok(ActionOutcome::ok("screenshot_list", json!({ "shots": list, "count": list.len() })))
    }
}

/* ── screenshot_annotate ────────────────────────────────────── */

pub struct ScreenshotAnnotate;

#[async_trait]
impl Tool for ScreenshotAnnotate {
    fn name(&self) -> &str { "screenshot_annotate" }
    fn aliases(&self) -> &[&str] { &["annotate_screenshot", "screenshot_draw", "screenshot_edit"] }
    fn step_label(&self) -> &str { "Annotating the screenshot…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.annotate", "Annotating the screenshot…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `screenshot_annotate`: Draw on a screenshot (kept editable; the original is never changed). params: `{ shot_id?: string (default the newest), add?: [item], crop?: {x, y, w, h} | null (null removes the crop), undo?: number (remove the last N items), clear?: boolean (remove every item first) }`. Coordinates are original pixels, origin top-left. Items: `{kind:\"arrow\", x1, y1, x2, y2}` (tip at x2,y2), `{kind:\"rect\", x, y, w, h}`, `{kind:\"highlight\", x, y, w, h}`, `{kind:\"text\", x, y, text, size?}` (x,y = top-left, size = px height, default 28), `{kind:\"blur\", x, y, w, h}` (pixelate, to hide private data), `{kind:\"pen\", points:[[x,y],...]}`; each takes `color?` (#rrggbb or red/orange/yellow/green/blue/purple/pink/black/white) and `size?` (line width px).")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        format!("The screenshot now has {} annotations", d.get("annotations").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let shot = target(ctx, &req)?;
        let p = req.params;
        let mut items = if p.param_bool("clear").unwrap_or(false) { Vec::new() } else { shot.items.clone() };
        if let Some(n) = p.get("undo").and_then(|v| v.as_u64()) {
            let keep = items.len().saturating_sub(n as usize);
            items.truncate(keep);
        }
        let add: Vec<Value> = match p.get("add").or_else(|| p.get("items")).or_else(|| p.get("annotations")) {
            Some(Value::Array(a)) => a.clone(),
            Some(v @ Value::Object(_)) => vec![v.clone()],
            _ => Vec::new(),
        };
        items.extend(add);
        let crop = match p.get("crop") {
            None => shot.crop,
            Some(Value::Null) => None,
            Some(v) => Some(Rect::from_json(v).ok_or_else(|| AppError::BadRequest("crop needs x, y, w, h".into()))?),
        };
        let shot = store::set_edit(ctx.db(), req.user_id, &home(&req), &shot.id, &items, crop)?;
        let mut data = shot.brief();
        if crate::render::font().is_none() && shot.items.iter().any(|i| i["kind"] == "text") {
            data["warning"] = json!("no font is installed, text annotations are not drawn");
        }
        Ok(ActionOutcome::ok("screenshot_annotate", data))
    }
}

/* ── screenshot_save ────────────────────────────────────────── */

pub struct ScreenshotSave;

#[async_trait]
impl Tool for ScreenshotSave {
    fn name(&self) -> &str { "screenshot_save" }
    fn aliases(&self) -> &[&str] { &["save_screenshot"] }
    fn step_label(&self) -> &str { "Saving the screenshot…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.save", "Saving the screenshot…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `screenshot_save`: Save a screenshot with its annotations and crop as PNG. params: `{ shot_id?: string (default the newest), folder?: string (inside home, default ~/Pictures/Screenshots), name?: string (default \"Screenshot <date> <time>.png\") }`. Never overwrites a file. Returns `path`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        format!("Saved the screenshot to {}", d.get("path").and_then(|v| v.as_str()).unwrap_or("Pictures"))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let shot = target(ctx, &req)?;
        let home = home(&req);
        let folder = req.params.param_str("folder").or_else(|| req.params.param_str("dir"));
        let name = req.params.param_str("name").or_else(|| req.params.param_str("filename"));
        let (shot, path, skipped) = store::save(ctx.db(), req.user_id, &home, &shot.id, folder.as_deref(), name.as_deref())?;
        let mut data = json!({
            "shot_id": shot.id,
            "path": path,
            "home_path": store::home_relative(&home, &path),
        });
        if skipped > 0 {
            data["warning"] = json!("no font is installed, text annotations were left out");
        }
        Ok(ActionOutcome::ok("screenshot_save", data))
    }
}

/* ── screenshot_copy ────────────────────────────────────────── */

pub struct ScreenshotCopy;

#[async_trait]
impl Tool for ScreenshotCopy {
    fn name(&self) -> &str { "screenshot_copy" }
    fn aliases(&self) -> &[&str] { &["copy_screenshot"] }
    fn step_label(&self) -> &str { "Copying the screenshot…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.copy", "Copying the screenshot…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `screenshot_copy`: Copy a screenshot (with its annotations) to the clipboard as a picture, ready to paste. params: `{ shot_id?: string (default the newest) }`.")
    }
    fn humanize(&self, r: &str, _d: &Value) -> String {
        if r == "error" { "Could not copy the screenshot".into() } else { "Copied the screenshot to the clipboard".into() }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let shot = target(ctx, &req)?;
        let png = store::render_png(&home(&req), req.user_id, &shot)?;
        if let Err(e) = clipboard::copy_png(&png) {
            return Ok(ActionOutcome::error("screenshot_copy", e));
        }
        Ok(ActionOutcome::ok("screenshot_copy", json!({ "shot_id": shot.id, "copied": true })))
    }
}

/* ── screenshot_open ────────────────────────────────────────── */

pub struct ScreenshotOpen;

#[async_trait]
impl Tool for ScreenshotOpen {
    fn name(&self) -> &str { "screenshot_open" }
    fn aliases(&self) -> &[&str] { &["open_screenshot", "show_screenshot"] }
    fn step_label(&self) -> &str { "Opening the screenshot…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.open", "Opening the screenshot…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `screenshot_open`: Show a screenshot to the user: in the Screenshot window's editor (default) or in the Image app (saves it first when it was never saved). params: `{ shot_id?: string (default the newest), in?: \"editor\"|\"image\" }`.")
    }
    fn humanize(&self, _r: &str, _d: &Value) -> String { "Opened the screenshot".into() }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let mut shot = target(ctx, &req)?;
        let home = home(&req);
        let in_image = req.params.param_str("in").or_else(|| req.params.param_str("app")).map(|s| s.to_lowercase()).as_deref() == Some("image");
        if !in_image {
            return Ok(ActionOutcome::ok("screenshot_open", json!({ "shot_id": shot.id, "open": "editor" })));
        }
        let saved = PathBuf::from(&shot.saved_path);
        if shot.saved_path.is_empty() || !saved.exists() {
            let (s, _, _) = store::save(ctx.db(), req.user_id, &home, &shot.id, None, None)?;
            shot = s;
        }
        let path = PathBuf::from(&shot.saved_path);
        let rel = store::home_relative(&home, &path)
            .ok_or_else(|| AppError::BadRequest("the saved file is outside the home folder".into()))?;
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned());
        Ok(ActionOutcome::ok(
            "screenshot_open",
            json!({ "shot_id": shot.id, "open": "image", "path": shot.saved_path, "home_path": rel, "name": name }),
        ))
    }
}

/* ── screenshot_delete ──────────────────────────────────────── */

pub struct ScreenshotDelete;

#[async_trait]
impl Tool for ScreenshotDelete {
    fn name(&self) -> &str { "screenshot_delete" }
    fn aliases(&self) -> &[&str] { &["delete_screenshot", "remove_screenshot"] }
    fn step_label(&self) -> &str { "Deleting the screenshot…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.delete", "Deleting the screenshot…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `screenshot_delete`: Remove a screenshot from the history. A saved copy stays unless `delete_file: true`. params: `{ shot_id: string, delete_file?: boolean }`.")
    }
    fn humanize(&self, _r: &str, _d: &Value) -> String { "Deleted the screenshot".into() }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = ["shot_id", "id"]
            .iter()
            .find_map(|k| req.params.param_str(k))
            .ok_or_else(|| AppError::BadRequest("shot_id required (from screenshot_list)".into()))?;
        let shot = store::resolve(ctx.db(), req.user_id, &id)?;
        let with_file = req.params.param_bool("delete_file").unwrap_or(false);
        let shot = store::delete(ctx.db(), req.user_id, &home(&req), &shot.id, with_file)?;
        Ok(ActionOutcome::ok(
            "screenshot_delete",
            json!({ "shot_id": shot.id, "deleted": true, "file_deleted": with_file && !shot.saved_path.is_empty() }),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use shiny_plugin_sdk::context::AgentContext;

    #[test]
    fn every_tool_is_documented_and_unique() {
        let mut n: Vec<String> = all().iter().map(|t| t.name().to_string()).collect();
        let count = n.len();
        n.sort();
        n.dedup();
        assert_eq!(n.len(), count);
        let skill = include_str!("../../skills/screenshot.md");
        for t in all() {
            assert!(t.doc_fragment().is_some(), "{} has no doc", t.name());
            assert!(t.name().starts_with("screenshot_"));
            assert!(skill.contains(&format!("`{}`", t.name())), "skill does not mention {}", t.name());
            assert!(t.step_ui().is_some());
        }
    }

    fn test_ctx() -> (std::sync::Arc<PluginCtx>, std::path::PathBuf) {
        let path = std::env::temp_dir().join(format!("screenshot-tools-{}.db", uuid::Uuid::new_v4()));
        {
            let db = shiny_plugin_sdk::db::Db::open(path.to_str().unwrap()).unwrap();
            let sql = include_str!("../../migrations/001_init.sql");
            let no_comments: String = sql.lines().filter(|l| !l.trim_start().starts_with("--")).collect::<Vec<_>>().join("\n");
            for stmt in no_comments.split(';').map(str::trim).filter(|s| !s.is_empty()) {
                db.execute(stmt, &[]).unwrap();
            }
        }
        let config = shiny_plugin_sdk::services::ConfigSnapshot {
            server_host: "127.0.0.1".into(),
            server_port: 8080,
            database_url: format!("sqlite://{}", path.display()),
            ollama_url: String::new(),
            ollama_model: String::new(),
            supertonic_url: String::new(),
            supertonic_voice: String::new(),
            web_dir: "web".into(),
            vosk_models_dir: String::new(),
            auto_start_supertonic: false,
            log_level: "warn".into(),
            plugins_dir: String::new(),
            system_plugins_dir: None,
            admin_token: None,
        };
        (PluginCtx::new(config, shiny_plugin_sdk::manifest::Manifest::new("screenshot")), path)
    }

    fn call(ctx: &PluginCtx, tool: &dyn Tool, params: Value, home: &str) -> Result<ActionOutcome, AppError> {
        let agent: AgentContext = serde_json::from_value(json!({ "lang": "en" })).unwrap();
        let req = ToolRequest { user_id: "u", traveler_id: "u", params: &params, ctx: &agent, os_home: Some(home) };
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        rt.block_on(tool.invoke(ctx, req))
    }

    #[test]
    fn tools_end_to_end() {
        let (ctx, path) = test_ctx();
        let home = crate::store::tests::temp_home();
        let h = home.to_str().unwrap();
        let c = |tool: &dyn Tool, p: Value| call(&ctx, tool, p, h).map(|o| o.data);

        let img = image::RgbaImage::from_pixel(120, 80, image::Rgba([250, 250, 250, 255]));
        let shot = store::create(ctx.db(), "u", &home, &img, "full", "", false).unwrap();

        let listed = c(&ScreenshotList, json!({})).unwrap();
        assert_eq!(listed["count"], 1);
        assert_eq!(listed["shots"][0]["shot_id"], shot.id.as_str());

        let ann = c(&ScreenshotAnnotate, json!({
            "add": [
                { "kind": "arrow", "x1": 10, "y1": 10, "x2": 60, "y2": 40 },
                { "kind": "box", "x": 5, "y": 5, "w": 30, "h": 20, "color": "blue" },
            ],
            "crop": { "x": 0, "y": 0, "w": 100, "h": 70 },
        }))
        .unwrap();
        assert_eq!(ann["annotations"].as_array().unwrap().len(), 2);
        assert_eq!(ann["output_size"], "100x70");
        let ann = c(&ScreenshotAnnotate, json!({ "shot_id": shot.id, "undo": 1, "crop": null })).unwrap();
        assert_eq!(ann["annotations"].as_array().unwrap().len(), 1);
        assert_eq!(ann["output_size"], "120x80");
        assert!(c(&ScreenshotAnnotate, json!({ "add": [{ "kind": "circle" }] })).is_err());

        let saved = c(&ScreenshotSave, json!({ "name": "bug report" })).unwrap();
        assert_eq!(saved["home_path"], "Pictures/Screenshots/bug report.png");

        let opened = c(&ScreenshotOpen, json!({ "in": "image" })).unwrap();
        assert_eq!(opened["home_path"], "Pictures/Screenshots/bug report.png");
        assert_eq!(c(&ScreenshotOpen, json!({})).unwrap()["open"], "editor");

        assert!(c(&ScreenshotDelete, json!({})).is_err());
        let del = c(&ScreenshotDelete, json!({ "shot_id": shot.id })).unwrap();
        assert_eq!(del["deleted"], true);
        assert!(home.join("Pictures/Screenshots/bug report.png").exists());
        assert_eq!(c(&ScreenshotList, json!({})).unwrap()["count"], 0);

        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn take_only_asks() {
        let (ctx, path) = test_ctx();
        let out = call(&ctx, &ScreenshotTake, json!({ "mode": "window", "window": "Files", "delay": "4s" }), "/tmp").unwrap();
        if out.result == "ok" {
            assert_eq!(out.data["pending"], true);
            assert_eq!(out.data["request"]["mode"], "window");
            assert_eq!(out.data["request"]["delay"], 3);
            assert!(call(&ctx, &ScreenshotTake, json!({ "mode": "video" }), "/tmp").is_err());
        }
        let _ = std::fs::remove_file(path);
    }
}
