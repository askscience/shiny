use std::sync::{Arc, OnceLock};

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::RouteHandler,
    services::PluginCtx,
    tools::RegistryBuilder,
};

shiny_plugin_sdk::ctx_plugin!(VideosPlugin);

/// Persona fragment the agent system prompt sees when this plugin is active.
pub const PERSONA: &str =
    "a video player; play the user's own videos and free, legal streaming (Internet Archive films, PeerTube, Wikimedia Commons, NASA, TED, video podcasts) and YouTube";

static SHARED_CTX: OnceLock<Arc<PluginCtx>> = OnceLock::new();

/// The plugin context for code that only gets `&PluginCtx` (tools) but has
/// to start background work that outlives the call (a library scan).
pub fn shared_ctx() -> Option<Arc<PluginCtx>> {
    SHARED_CTX.get().cloned()
}

#[async_trait]
impl Plugin for VideosPlugin {
    fn manifest(&self) -> &Manifest {
        static M: OnceLock<Manifest> = OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("videos")
                .description("Videos: your own videos and free, legal streaming in one player")
                .summary("Videos: local video library and free legal streaming")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        let _ = SHARED_CTX.set(ctx.clone());
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/videos.md"))
            .context_line("Videos: enabled. The Videos window plays the user's own videos (folders, shows, continue watching) and free legal streaming (Discover: Internet Archive, PeerTube, Wikimedia Commons, NASA, TED, video podcasts; YouTube in its embed player).");
        builder.routes(crate::routes::route_specs());
        builder.tools(crate::tools::all());
        builder.search(crate::search::all);
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }
}
