//! Per-user Terminal display settings: font size and colour palette.
//!
//! Stored in `terminal_settings` (migration `001`). Best-effort: a broken
//! database falls back to the defaults and never stops a shell from opening.
//! The palettes' colours live in the window (`web/palettes.js`); this side
//! only validates the names.

use serde::Serialize;
use shiny_plugin_sdk::db::Value;
use shiny_plugin_sdk::services::PluginCtx;

pub const DEFAULT_FONT_SIZE: i64 = 13;
pub const MIN_FONT_SIZE: i64 = 8;
pub const MAX_FONT_SIZE: i64 = 32;

/// `theme` follows the desktop theme's `--terminal-*` tokens; the rest are
/// fixed palettes defined in `web/palettes.js` (keep the two lists in step).
pub const PALETTES: [&str; 8] = [
    "theme",
    "classic-dark",
    "classic-light",
    "solarized-dark",
    "solarized-light",
    "dracula",
    "gruvbox",
    "nord",
];
pub const DEFAULT_PALETTE: &str = "theme";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Settings {
    pub font_size: i64,
    pub palette: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self { font_size: DEFAULT_FONT_SIZE, palette: DEFAULT_PALETTE.into() }
    }
}

pub fn clamp_font(size: i64) -> i64 {
    size.clamp(MIN_FONT_SIZE, MAX_FONT_SIZE)
}

/// A palette name, normalized (`Solarized Dark` → `solarized-dark`), or None.
pub fn palette_name(raw: &str) -> Option<&'static str> {
    let key = raw.trim().to_ascii_lowercase().replace([' ', '_'], "-");
    let key = match key.as_str() {
        "desktop" | "system" | "default" | "auto" => "theme",
        "dark" => "classic-dark",
        "light" => "classic-light",
        other => other,
    }
    .to_string();
    PALETTES.iter().copied().find(|p| *p == key)
}

fn ensure_schema(ctx: &PluginCtx) {
    let _ = ctx.db().execute(
        "CREATE TABLE IF NOT EXISTS terminal_settings (\
             user_id TEXT PRIMARY KEY, \
             font_size INTEGER NOT NULL DEFAULT 13, \
             palette TEXT NOT NULL DEFAULT 'theme', \
             updated_at TEXT NOT NULL DEFAULT (datetime('now')))",
        &[],
    );
}

pub fn get(ctx: &PluginCtx, user_id: &str) -> Settings {
    ensure_schema(ctx);
    let row = ctx
        .db()
        .query(
            "SELECT font_size, palette FROM terminal_settings WHERE user_id = ?1",
            &[Value::text(user_id.to_string())],
        )
        .ok()
        .and_then(|rows| rows.into_iter().next());
    let Some(row) = row else { return Settings::default() };
    let mut it = row.into_iter();
    let font_size = match it.next() {
        Some(Value::Int(n)) => clamp_font(n),
        _ => DEFAULT_FONT_SIZE,
    };
    let palette = match it.next() {
        Some(Value::Text(p)) => palette_name(&p).unwrap_or(DEFAULT_PALETTE).to_string(),
        _ => DEFAULT_PALETTE.to_string(),
    };
    Settings { font_size, palette }
}

/// Update the given fields and return the result.
pub fn set(ctx: &PluginCtx, user_id: &str, font_size: Option<i64>, palette: Option<&str>) -> Settings {
    let mut next = get(ctx, user_id);
    if let Some(size) = font_size {
        next.font_size = clamp_font(size);
    }
    if let Some(name) = palette.and_then(palette_name) {
        next.palette = name.to_string();
    }
    let _ = ctx.db().execute(
        "INSERT INTO terminal_settings (user_id, font_size, palette, updated_at) VALUES (?1, ?2, ?3, datetime('now')) \
         ON CONFLICT(user_id) DO UPDATE SET font_size = excluded.font_size, palette = excluded.palette, \
         updated_at = excluded.updated_at",
        &[Value::text(user_id.to_string()), Value::Int(next.font_size), Value::text(next.palette.clone())],
    );
    next
}

/// Resolve a font-size request (`"in"`, `"out"`, `"reset"` or a number of pixels).
pub fn resolve_font(current: i64, request: &serde_json::Value) -> Option<i64> {
    if let Some(n) = request.as_f64() {
        return Some(clamp_font(n.round() as i64));
    }
    match request.as_str()?.trim().to_ascii_lowercase().as_str() {
        "in" | "+" | "bigger" | "larger" => Some(clamp_font(current + 1)),
        "out" | "-" | "smaller" => Some(clamp_font(current - 1)),
        "reset" | "default" | "normal" => Some(DEFAULT_FONT_SIZE),
        other => other.trim_end_matches("px").trim().parse::<f64>().ok().map(|n| clamp_font(n.round() as i64)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn palette_names_normalize() {
        assert_eq!(palette_name("Solarized Dark"), Some("solarized-dark"));
        assert_eq!(palette_name("theme"), Some("theme"));
        assert_eq!(palette_name("system"), Some("theme"));
        assert_eq!(palette_name("dark"), Some("classic-dark"));
        assert_eq!(palette_name("neon"), None);
    }

    #[test]
    fn font_requests_resolve() {
        assert_eq!(resolve_font(13, &json!("in")), Some(14));
        assert_eq!(resolve_font(13, &json!("out")), Some(12));
        assert_eq!(resolve_font(20, &json!("reset")), Some(13));
        assert_eq!(resolve_font(13, &json!(18)), Some(18));
        assert_eq!(resolve_font(13, &json!("16px")), Some(16));
        assert_eq!(resolve_font(13, &json!(99)), Some(MAX_FONT_SIZE));
        assert_eq!(resolve_font(8, &json!("out")), Some(MIN_FONT_SIZE));
        assert_eq!(resolve_font(13, &json!("huge")), None);
    }
}
