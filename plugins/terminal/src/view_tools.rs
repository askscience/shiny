//! Tools that drive the Terminal *window*: find in scrollback, split panes,
//! font size and palette.
//!
//! The window owns the xterm instances, so these tools validate the request
//! and return it as data; the window hears every outcome through core's
//! `agent:actions` event and applies it (see `onAgentActions` in
//! `web/plugin.js`). `terminal_appearance` also stores the setting, so it
//! holds even when the window is closed.

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::settings;

pub struct TerminalFind;

#[async_trait]
impl Tool for TerminalFind {
    fn name(&self) -> &str {
        "terminal_find"
    }

    fn aliases(&self) -> &[&str] {
        &["terminal_search", "terminal_find_in_scrollback"]
    }

    fn step_label(&self) -> &str {
        "Searching the terminal…"
    }

    fn doc_fragment(&self) -> Option<&str> {
        Some("- `terminal_find` — Highlight text in the focused Terminal pane's scrollback (the window's search bar). params: `{ query: string, backwards?: bool, regex?: bool, case_sensitive?: bool }`; an empty query closes the bar.")
    }

    fn humanize(&self, _r: &str, data: &Value) -> String {
        match data.get("query").and_then(|v| v.as_str()).filter(|q| !q.is_empty()) {
            Some(q) => format!("Searching the terminal for \"{q}\""),
            None => "Closed the terminal search".into(),
        }
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let query: String = req
            .params
            .param_str("query")
            .or_else(|| req.params.param_str("text"))
            .unwrap_or_default()
            .chars()
            .take(500)
            .collect();
        Ok(ActionOutcome::ok(
            "terminal_find",
            json!({
                "query": query,
                "backwards": req.params.param_bool("backwards").unwrap_or(false),
                "regex": req.params.param_bool("regex").unwrap_or(false),
                "case_sensitive": req.params.param_bool("case_sensitive").unwrap_or(false),
            }),
        ))
    }
}

/// The pane actions the window understands.
pub const PANE_ACTIONS: [&str; 5] = ["split_right", "split_down", "close", "focus_next", "focus_previous"];

fn pane_action(raw: &str) -> Option<&'static str> {
    let key = raw.trim().to_ascii_lowercase().replace([' ', '-'], "_");
    let key = match key.as_str() {
        "right" | "vertical" | "split_vertical" | "side_by_side" => "split_right",
        "down" | "below" | "horizontal" | "split_horizontal" => "split_down",
        "next" => "focus_next",
        "previous" | "prev" | "focus_prev" => "focus_previous",
        other => other,
    }
    .to_string();
    PANE_ACTIONS.iter().copied().find(|a| *a == key)
}

pub struct TerminalPane;

#[async_trait]
impl Tool for TerminalPane {
    fn name(&self) -> &str {
        "terminal_pane"
    }

    fn aliases(&self) -> &[&str] {
        &["terminal_split"]
    }

    fn step_label(&self) -> &str {
        "Arranging terminal panes…"
    }

    fn doc_fragment(&self) -> Option<&str> {
        Some("- `terminal_pane` — Split or close panes in the Terminal window's current tab; each new pane runs its own shell. params: `{ action: \"split_right\" | \"split_down\" | \"close\" | \"focus_next\" | \"focus_previous\" }`. To run commands use `terminal_exec`, which never types into the window's shells.")
    }

    fn humanize(&self, _r: &str, data: &Value) -> String {
        match data.get("action").and_then(|v| v.as_str()) {
            Some("split_right") => "Split the terminal side by side".into(),
            Some("split_down") => "Split the terminal top and bottom".into(),
            Some("close") => "Closed the terminal pane".into(),
            _ => "Moved focus to another terminal pane".into(),
        }
    }

    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let raw = req
            .params
            .param_str("action")
            .or_else(|| req.params.param_str("direction"))
            .ok_or_else(|| AppError::BadRequest("action required".into()))?;
        let action = pane_action(&raw)
            .ok_or_else(|| AppError::BadRequest(format!("action must be one of {}", PANE_ACTIONS.join(", "))))?;
        Ok(ActionOutcome::ok("terminal_pane", json!({ "action": action })))
    }
}

pub struct TerminalAppearance;

#[async_trait]
impl Tool for TerminalAppearance {
    fn name(&self) -> &str {
        "terminal_appearance"
    }

    fn aliases(&self) -> &[&str] {
        &["terminal_font", "terminal_palette", "terminal_theme"]
    }

    fn step_label(&self) -> &str {
        "Changing the terminal's look…"
    }

    fn doc_fragment(&self) -> Option<&str> {
        Some("- `terminal_appearance` — Change the Terminal window's font size and/or colour palette (remembered). params: `{ font_size?: number | \"in\" | \"out\" | \"reset\", palette?: \"theme\" | \"classic-dark\" | \"classic-light\" | \"solarized-dark\" | \"solarized-light\" | \"dracula\" | \"gruvbox\" | \"nord\" }` — `theme` follows the desktop theme. Font size is 8 to 32 px (default 13). With no params it returns the current settings.")
    }

    fn humanize(&self, _r: &str, data: &Value) -> String {
        let size = data.get("font_size").and_then(|v| v.as_i64()).unwrap_or(settings::DEFAULT_FONT_SIZE);
        let palette = data.get("palette").and_then(|v| v.as_str()).unwrap_or(settings::DEFAULT_PALETTE);
        format!("Terminal font {size} px, palette {palette}")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let current = settings::get(ctx, req.user_id);
        let font = match req.params.get("font_size").or_else(|| req.params.get("size")) {
            Some(v) if !v.is_null() => Some(settings::resolve_font(current.font_size, v).ok_or_else(|| {
                AppError::BadRequest("font_size must be a number or \"in\", \"out\", \"reset\"".into())
            })?),
            _ => None,
        };
        let palette = match req.params.param_str("palette").or_else(|| req.params.param_str("theme")) {
            Some(name) => Some(settings::palette_name(&name).ok_or_else(|| {
                AppError::BadRequest(format!("unknown palette; use one of {}", settings::PALETTES.join(", ")))
            })?),
            None => None,
        };
        let next = if font.is_some() || palette.is_some() {
            settings::set(ctx, req.user_id, font, palette)
        } else {
            current
        };
        Ok(ActionOutcome::ok(
            "terminal_appearance",
            json!({ "font_size": next.font_size, "palette": next.palette, "palettes": settings::PALETTES }),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pane_actions_normalize() {
        assert_eq!(pane_action("split right"), Some("split_right"));
        assert_eq!(pane_action("down"), Some("split_down"));
        assert_eq!(pane_action("close"), Some("close"));
        assert_eq!(pane_action("prev"), Some("focus_previous"));
        assert_eq!(pane_action("explode"), None);
    }

    #[test]
    fn tools_are_documented() {
        assert!(TerminalFind.doc_fragment().is_some());
        assert!(TerminalPane.doc_fragment().is_some());
        assert!(TerminalAppearance.doc_fragment().is_some());
    }
}
