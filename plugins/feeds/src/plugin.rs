//! The Feeds plugin: registration (routes, tools, skill) and the background
//! refresher started at load.

use std::sync::Arc;

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::{RouteHandler, RouteSpec},
    services::PluginCtx,
    tools::RegistryBuilder,
};

shiny_plugin_sdk::ctx_plugin!(FeedsPlugin);

/// Persona fragment the agent system prompt sees when this plugin is active.
pub const PERSONA: &str = "a news and podcast reader; follow the user's feeds, summarise what is new and play episodes";

pub fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/feeds", "feeds_overview"),
        RouteSpec::post("/api/feeds/subscribe", "feeds_subscribe"),
        RouteSpec::get("/api/feeds/suggestions", "feeds_suggestions"),
        RouteSpec::post("/api/feeds/refresh", "feeds_refresh"),
        RouteSpec::get("/api/feeds/opml", "feeds_opml_export"),
        RouteSpec::post("/api/feeds/opml", "feeds_opml_import"),
        RouteSpec::get("/api/feeds/settings", "feeds_settings_get"),
        RouteSpec::put("/api/feeds/settings", "feeds_settings_put"),
        RouteSpec::post("/api/feeds/folders", "folder_create"),
        RouteSpec::put("/api/feeds/folders/:id", "folder_update"),
        RouteSpec::delete("/api/feeds/folders/:id", "folder_delete"),
        RouteSpec::get("/api/feeds/subs/:id", "sub_get"),
        RouteSpec::put("/api/feeds/subs/:id", "sub_update"),
        RouteSpec::delete("/api/feeds/subs/:id", "sub_delete"),
        RouteSpec::get("/api/feeds/items", "items_list"),
        RouteSpec::post("/api/feeds/items/mark", "items_mark"),
        RouteSpec::post("/api/feeds/items/mark-all", "items_mark_all"),
        RouteSpec::get("/api/feeds/items/:id", "item_get"),
        RouteSpec::post("/api/feeds/items/:id/extract", "item_extract"),
        RouteSpec::put("/api/feeds/items/:id/position", "item_position"),
        RouteSpec::post("/api/feeds/items/:id/download", "item_download"),
        RouteSpec::delete("/api/feeds/items/:id/download", "item_download_delete"),
        RouteSpec::get("/api/feeds/items/:id/file", "item_file"),
        RouteSpec::get("/api/feeds/queue", "queue_get"),
        RouteSpec::post("/api/feeds/queue", "queue_op"),
        RouteSpec::get("/api/feeds/notifications", "notifications"),
        RouteSpec::get("/api/feeds/img", "image_proxy"),
    ]
}

#[async_trait]
impl Plugin for FeedsPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("feeds")
                .description("Feeds: news (RSS, Atom, JSON Feed) and podcasts")
                .summary("Feeds: follow news sites and podcasts")
                .author("shiny")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/feeds.md"))
            .context_line("Feeds: enabled. The Feeds window holds the user's news feeds and podcasts; use the feeds_* and podcasts_* tools for news, articles and episodes from their subscriptions.");
        builder.routes(route_specs());
        builder.tools(crate::tools::all());
    }

    async fn on_load(&self, ctx: Arc<PluginCtx>) {
        crate::service::start(ctx);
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
