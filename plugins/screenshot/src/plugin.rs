//! The Screenshot plugin: registration (routes, tools, skill).

use std::sync::Arc;

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::{RouteHandler, RouteSpec},
    services::PluginCtx,
    tools::RegistryBuilder,
};

shiny_plugin_sdk::ctx_plugin!(ScreenshotPlugin);

/// Persona fragment the agent system prompt sees when this plugin is active.
pub const PERSONA: &str = "a screenshot helper; take screenshots when the user confirms, annotate them with arrows, boxes and text, save and copy them";

pub fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/screenshot/status", "status"),
        RouteSpec::get("/api/screenshot/shots", "shots_list"),
        RouteSpec::post("/api/screenshot/capture", "capture"),
        RouteSpec::get("/api/screenshot/shots/:id", "shot_get"),
        RouteSpec::put("/api/screenshot/shots/:id", "shot_update"),
        RouteSpec::delete("/api/screenshot/shots/:id", "shot_delete"),
        RouteSpec::post("/api/screenshot/shots/:id/region", "shot_region"),
        RouteSpec::get("/api/screenshot/shots/:id/original", "shot_original"),
        RouteSpec::get("/api/screenshot/shots/:id/image", "shot_image"),
        RouteSpec::get("/api/screenshot/shots/:id/thumb", "shot_thumb"),
        RouteSpec::post("/api/screenshot/shots/:id/save", "shot_save"),
        RouteSpec::post("/api/screenshot/shots/:id/copy", "shot_copy"),
    ]
}

#[async_trait]
impl Plugin for ScreenshotPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("screenshot")
                .description("Screenshot: capture and annotate the screen")
                .summary("Screenshot: capture and annotate the screen")
                .author("shiny")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/screenshot.md"))
            .context_line("Screenshot: enabled. The user's recent screenshots are in the Screenshot window; use the screenshot_* tools (taking one needs the user's on-screen confirmation).");
        builder.routes(route_specs());
        builder.tools(crate::tools::all());
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_route_has_a_handler_tag() {
        let src = include_str!("routes.rs");
        for spec in route_specs() {
            let tag = format!("\"{}\" =>", spec.handler_tag);
            assert!(src.contains(&tag), "no handler for {}", spec.handler_tag);
        }
    }
}
