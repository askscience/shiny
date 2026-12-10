//! Plugin API: install, list, uninstall, activate, deactivate.
//!
//! Every authenticated user can manage their own workspace — there is no
//! admin role. Installation (uploading a cdylib) affects the shared server,
//! but activation state is per-user (stored in `user_plugin_states`).

use axum::extract::{Multipart, State};
use axum::Extension;
use axum::Json;
use serde::Serialize;
use serde_json::json;

use crate::api::AppState;
use crate::errors::AppError;
use crate::models::Traveler;

#[derive(Serialize)]
struct PluginListEntry {
    name: String,
    version: String,
    /// Fingerprint of the plugin's files as loaded: the page reloads a window's
    /// module when it changes, whether or not `version` moved.
    digest: String,
    api_level: u32,
    description: Option<String>,
    enabled: bool,
    summary: Option<String>,
    /// True when the plugin ships a `web/plugin.js` window surface.
    surface: bool,
    /// True when the plugin's window is framed (`kind = "web"` or
    /// `kind = "hybrid"` in `plugin.toml`): the shell mounts
    /// `/plugins/<name>/` in an iframe instead of importing a `plugin.js`
    /// module.
    web_app: bool,
    /// True when the plugin ships a `web/hud.js` top-bar contribution, loaded
    /// for the plugin simply being installed (not only when active).
    hud: bool,
    /// The desktop widgets the plugin offers (`web/widgets.json`, its
    /// `widgets` array), absent when it offers none. The page loads
    /// `web/widget.js` only once the user places one of them.
    #[serde(skip_serializing_if = "Option::is_none")]
    widgets: Option<serde_json::Value>,
    /// Grouping category declared in `plugin.toml` (e.g. "Office", "Media").
    category: Option<String>,
    /// Capabilities declared in `plugin.toml` (e.g. "open-urls"), used by the
    /// frontend to let the user pick a handler (the link handler, …).
    capabilities: Vec<String>,
    /// What the plugin offers to the desktop search by default (`off`,
    /// `titles`, `contents`), absent when it offers nothing.
    #[serde(skip_serializing_if = "Option::is_none")]
    search: Option<String>,
}

/// GET /api/plugins — every authenticated user sees the same installed list
/// but with their own activation flags. Uses the same session-aware
/// activation semantics as `/api/plugins/active` and tool invocation, so
/// `enabled` never disagrees with what the agent can actually call. The
/// description/summary/category come from the plugin's catalogue for the
/// caller's language when it ships one (`web/i18n/<code>.json`), else the
/// `plugin.toml` text.
pub async fn list(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
) -> Result<Json<serde_json::Value>, AppError> {
    let active = state.plugins.try_session_active_set(&traveler.id).await?;
    let entries: Vec<PluginListEntry> = state
        .plugins
        .list()
        .into_iter()
        .map(|m| {
            let enabled = active.contains(&m.name);
            // A user override lives in the writable dir, a system plugin in
            // the read-only baseline; the surface check follows whichever won.
            let plugin_web_dir = state
                .plugins
                .plugin_dir_for(&m.name)
                .map(|dir| dir.join(&m.web_dir));
            let surface = plugin_web_dir
                .as_ref()
                .map(|dir| dir.join("plugin.js").is_file())
                .unwrap_or(false);
            let hud = plugin_web_dir
                .as_ref()
                .map(|dir| dir.join("hud.js").is_file())
                .unwrap_or(false);
            let widgets = plugin_web_dir.as_ref().and_then(|dir| read_widgets(dir));
            let (description, summary, category) = match &plugin_web_dir {
                Some(dir) => (
                    crate::i18n::plugin_meta(&m.name, dir, "description", m.description.clone()),
                    crate::i18n::plugin_meta(&m.name, dir, "summary", m.summary.clone()),
                    crate::i18n::plugin_meta(
                        &m.name,
                        dir,
                        "category",
                        state.plugins.category_for(&m.name),
                    ),
                ),
                None => (
                    m.description,
                    m.summary,
                    state.plugins.category_for(&m.name),
                ),
            };
            let web_app = state.plugins.kind_for(&m.name).is_framed();
            PluginListEntry {
                category,
                capabilities: state.plugins.capabilities_for(&m.name),
                search: state.plugins.search_for(&m.name),
                digest: state.plugins.live_digest(&m.name).map(|d| d.all).unwrap_or_default(),
                name: m.name,
                version: m.version.to_string(),
                api_level: m.api_level,
                description,
                summary,
                enabled,
                surface,
                web_app,
                hud,
                widgets,
            }
        })
        .collect();
    Ok(Json(json!({ "success": true, "data": entries })))
}

/// The `widgets` array of a plugin's `web/widgets.json`, when the file is
/// there, parses, holds at least one widget and comes with its `widget.js`.
fn read_widgets(web_dir: &std::path::Path) -> Option<serde_json::Value> {
    if !web_dir.join("widget.js").is_file() {
        return None;
    }
    let text = std::fs::read_to_string(web_dir.join("widgets.json")).ok()?;
    let doc: serde_json::Value = serde_json::from_str(&text).ok()?;
    let list = doc.get("widgets")?.as_array()?;
    let valid: Vec<serde_json::Value> = list
        .iter()
        .filter(|w| w.get("id").and_then(|v| v.as_str()).is_some_and(|id| !id.is_empty()))
        .cloned()
        .collect();
    (!valid.is_empty()).then_some(serde_json::Value::Array(valid))
}

#[cfg(test)]
mod widget_tests {
    use super::read_widgets;

    #[test]
    fn widgets_need_the_module_and_an_id() {
        let dir = std::env::temp_dir().join(format!("shiny-widgets-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("widgets.json"), r#"{"widgets":[{"id":"a","sizes":["2x2"]},{"sizes":["1x1"]}]}"#).unwrap();
        assert!(read_widgets(&dir).is_none(), "no widget.js, no widgets");
        std::fs::write(dir.join("widget.js"), "export default {}").unwrap();
        let got = read_widgets(&dir).unwrap();
        assert_eq!(got.as_array().unwrap().len(), 1);
        assert_eq!(got[0]["id"], "a");
        std::fs::write(dir.join("widgets.json"), "not json").unwrap();
        assert!(read_widgets(&dir).is_none());
        std::fs::remove_dir_all(&dir).ok();
    }
}

/// GET /api/plugins/active — minimal endpoint the frontend uses to decide what
/// UI to render. Returns the plugins active for this user THIS session.
pub async fn active(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
) -> Result<Json<serde_json::Value>, AppError> {
    let active = state.plugins.try_session_active_set(&traveler.id).await?;
    let names: Vec<String> = active.into_iter().collect();
    Ok(Json(json!({ "success": true, "data": names })))
}

/// POST /api/plugins/install — multipart upload, field `file` = the archive.
/// Auth required (any logged-in user). Installed cdylibs are shared server-side.
pub async fn install(
    State(state): State<AppState>,
    Extension(_traveler): Extension<Traveler>,
    mut multipart: Multipart,
) -> Result<Json<serde_json::Value>, AppError> {
    let mut archive_bytes: Option<Vec<u8>> = None;
    while let Some(field) = multipart.next_field().await
        .map_err(|e| AppError::BadRequest(format!("multipart error: {}", e)))?
    {
        let name = field.name().unwrap_or("").to_string();
        if name == "file" {
            let bytes = field.bytes().await
                .map_err(|e| AppError::BadRequest(format!("read error: {}", e)))?;
            archive_bytes = Some(bytes.to_vec());
        }
    }
    let bytes = archive_bytes.ok_or_else(|| AppError::BadRequest("missing 'file' field".into()))?;

    let base_ctx = state.plugin_ctx();
    let plugins_dir = std::path::PathBuf::from(&state.config.plugins_dir);
    let manager = state.plugins.clone();
    let rebuild = state.router_rebuild.clone();
    // A dropped HTTP request must not cancel a half-published native upgrade.
    // Once upload/validation is complete, the operation finishes independently
    // and publishes its router even if the client disconnects.
    let name = tokio::spawn(async move {
        let name = crate::plugins::installer::install_archive(
            bytes, &plugins_dir, &manager, base_ctx,
        ).await?;
        if let Some(rebuild) = rebuild { rebuild(); }
        Ok::<_, AppError>(name)
    }).await.map_err(|error| AppError::Internal(format!("Plugin installation task failed: {error}")))??;

    Ok(Json(json!({ "success": true, "data": { "installed": name } })))
}

/// POST /api/plugins/rescan — load again every plugin whose code changed on
/// disk, and load the ones that appeared. The reply says which.
pub async fn rescan(
    State(state): State<AppState>,
    Extension(_traveler): Extension<Traveler>,
) -> Result<Json<serde_json::Value>, AppError> {
    let report = state.plugins.rescan(state.plugin_ctx()).await;
    if report.changed() {
        if let Some(rebuild) = &state.router_rebuild {
            rebuild();
        }
    }
    Ok(Json(json!({ "success": true, "data": report })))
}

/// POST /api/plugins/uninstall  body  {"name":"hello"}  — removes the plugin
/// from the current user's writable plugin directory (the system baseline
/// cannot be removed, only deactivated).
pub async fn uninstall(
    State(state): State<AppState>,
    Extension(_traveler): Extension<Traveler>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, AppError> {
    let name = body.get("name").and_then(|v| v.as_str())
        .ok_or_else(|| AppError::BadRequest("name required".into()))?
        .to_string();
    let (removed, system_fallback) = uninstall_plugin(&state, &name).await?;
    Ok(Json(json!({ "success": removed, "data": { "name": name, "system_fallback": system_fallback } })))
}

/// Uninstall a plugin of the writable directory: unload it, delete its files,
/// and load the system plugin of the same name again when there is one.
/// Returns whether something was unloaded and whether a system copy took over.
pub async fn uninstall_plugin(state: &AppState, name: &str) -> Result<(bool, bool), AppError> {
    let name = name.to_string();
    // `name` is joined into the plugins directory and recursively deleted —
    // only ever allow a single safe path component.
    crate::plugins::loader::validate_plugin_name(&name)?;

    if state.plugins.is_system_only(&name) {
        crate::plugins::installer::log_event(
            std::path::Path::new(&state.config.plugins_dir),
            &format!("uninstall-denied system name={name}"),
        );
        return Err(AppError::BadRequest(format!(
            "'{name}' is part of the system plugin baseline and cannot be uninstalled; deactivate it for this user instead"
        )));
    }

    let removed = state.plugins.uninstall(&name).await;
    let dir = std::path::Path::new(&state.config.plugins_dir).join(&name);
    if dir.exists() {
        let _ = std::fs::remove_dir_all(&dir);
    }
    // AI control (the app's MCP command-line tool) belongs to the app: removing
    // the app removes it too.
    let mcp_dir = std::path::Path::new(&state.config.plugins_dir)
        .join(".craft-mcp")
        .join(&name);
    if mcp_dir.exists() {
        let _ = std::fs::remove_dir_all(&mcp_dir);
    }
    crate::plugins::installer::log_event(std::path::Path::new(&state.config.plugins_dir), &format!("uninstall-ok name={name} removed={removed}"));

    // Removing a user override uncovers the system baseline with the same
    // name. Reload it so the plugin keeps working (as the system version).
    if let Some(system_dir) = state.plugins.plugin_dir_for(&name) {
        let base_ctx = state.plugin_ctx();
        match state.plugins.install_dir_static(&system_dir, base_ctx).await {
            Ok(restored) => crate::plugins::installer::log_event(
                std::path::Path::new(&state.config.plugins_dir),
                &format!("uninstall-fallback name={restored}"),
            ),
            Err(e) => tracing::warn!("system plugin fallback for '{name}' failed: {e}"),
        }
    }

    if let Some(rebuild) = &state.router_rebuild {
        rebuild();
    }
    Ok((removed, state.plugins.is_installed(&name)))

}

/// POST /api/plugins/activate  body {"name":"hello"}  — re-enable a plugin
/// for the current user only.
pub async fn activate(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, AppError> {
    let name = body.get("name").and_then(|v| v.as_str())
        .ok_or_else(|| AppError::BadRequest("name required".into()))?
        .to_string();
    if !state.plugins.is_installed(&name) {
        return Err(AppError::BadRequest(format!("Plugin '{name}' is not installed")));
    }
    if state.plugins.family_blocked(&name) {
        return Err(AppError::BadRequest("Not allowed by the family settings".into()));
    }
    set_user_enabled(&state, &traveler.id, &name, true).await?;
    crate::plugins::installer::log_event(std::path::Path::new(&state.config.plugins_dir), &format!("activate user={} name={}", traveler.username.clone().unwrap_or_default(), name));
    Ok(Json(json!({ "success": true, "data": { "name": name, "enabled": true } })))
}

/// POST /api/plugins/deactivate  body {"name":"hello"}  — disable a plugin
/// for the current user only.
pub async fn deactivate(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, AppError> {
    let name = body.get("name").and_then(|v| v.as_str())
        .ok_or_else(|| AppError::BadRequest("name required".into()))?
        .to_string();
    if !state.plugins.is_installed(&name) {
        return Err(AppError::BadRequest(format!("Plugin '{name}' is not installed")));
    }
    state.plugins.deactivate_for(&traveler.id, &name).await?;
    // Turning an app off must also stop the engine its window kept alive —
    // not wait for the next agent turn to reap it.
    state.craft_mcp.stop_app(&state.plugins, &name).await;
    crate::plugins::installer::log_event(std::path::Path::new(&state.config.plugins_dir), &format!("deactivate user={} name={}", traveler.username.clone().unwrap_or_default(), name));
    Ok(Json(json!({ "success": true, "data": { "name": name, "enabled": false } })))
}

/// POST /api/plugins/session/reset — start a clean plugin session.
///
/// The shell calls this at boot when "Remember my workspace" is off: previous
/// sign-ins' activations are dropped and any Craft app MCP process that
/// outlived its window is stopped. With remember on the rows touched here are
/// not part of the active set, so the call is harmless.
pub async fn reset_session(
    State(state): State<AppState>,
    Extension(traveler): Extension<Traveler>,
) -> Result<Json<serde_json::Value>, AppError> {
    state.plugins.reset_session_activations(&traveler.id).await?;
    state.craft_mcp.stop_all(&state.plugins).await;
    Ok(Json(json!({ "success": true, "data": {} })))
}

/// POST /api/plugins/window/closed  body {"name":"photocraft"}
///
/// The shell closed a plugin window. Windows are client state, but some
/// plugins keep a process alive for their window (a Craft app's MCP engine):
/// release it now, gracefully, instead of waiting for the next agent turn.
/// A no-op for plugins that own no process (every native plugin).
pub async fn window_closed(
    State(state): State<AppState>,
    Extension(_traveler): Extension<Traveler>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, AppError> {
    let name = body
        .get("name")
        .and_then(|value| value.as_str())
        .ok_or_else(|| AppError::BadRequest("name required".into()))?
        .to_string();
    state.craft_mcp.stop_app(&state.plugins, &name).await;
    Ok(Json(json!({ "success": true, "data": { "name": name } })))
}

/// GET /api/plugins/install.log  — last N lines of the install log. Any
/// authenticated user can see it (audit transparency).
pub async fn install_log(
    State(state): State<AppState>,
    Extension(_traveler): Extension<Traveler>,
) -> Result<axum::response::Response, AppError> {
    let path = std::path::Path::new(&state.config.plugins_dir).join("install.log");
    let content = match std::fs::read_to_string(&path) {
        Ok(c) => c,
        Err(_) => return Ok(axum::response::Response::builder()
            .status(axum::http::StatusCode::OK)
            .header(axum::http::header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .body(axum::body::Body::from(String::new()))
            .unwrap()),
    };
    let tail: String = content.lines().rev().take(200).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
    Ok(axum::response::Response::builder()
        .status(axum::http::StatusCode::OK)
        .header(axum::http::header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(axum::body::Body::from(tail))
        .unwrap())
}

// ---------- per-user activation helpers -------------------------------------

async fn set_user_enabled(state: &AppState, user_id: &str, plugin: &str, enabled: bool) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO user_plugin_states (user_id, plugin_name, enabled, updated_at) \
         VALUES (?1, ?2, ?3, datetime('now')) \
         ON CONFLICT(user_id, plugin_name) DO UPDATE SET enabled = excluded.enabled, updated_at = datetime('now')",
    )
    .bind(user_id)
    .bind(plugin)
    .bind(if enabled { 1 } else { 0 })
    .execute(&state.pool)
    .await?;
    Ok(())
}
