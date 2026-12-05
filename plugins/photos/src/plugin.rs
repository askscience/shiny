use std::sync::{Arc, OnceLock};

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::RouteHandler,
    services::PluginCtx,
    tools::RegistryBuilder,
};

shiny_plugin_sdk::ctx_plugin!(PhotosPlugin);

/// Persona fragment the agent system prompt sees when this plugin is active.
pub const PERSONA: &str = "a photo library; find, show and organize the user's photos and videos by date, place and album";

static SHARED_CTX: OnceLock<Arc<PluginCtx>> = OnceLock::new();

/// The plugin context for code that only gets `&PluginCtx` (tools) but has
/// to start background work that outlives the call (a scan).
pub fn shared_ctx() -> Option<Arc<PluginCtx>> {
    SHARED_CTX.get().cloned()
}

#[async_trait]
impl Plugin for PhotosPlugin {
    fn manifest(&self) -> &Manifest {
        static M: OnceLock<Manifest> = OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("photos")
                .description("Photos: your photo library by date and place")
                .summary("Photos: your photo library by date and place")
                .author("shiny")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        let _ = SHARED_CTX.set(ctx.clone());
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/photos.md"))
            .context_line("Photos: enabled. The Photos window shows the user's photos and videos (Pictures folder, cameras) by date, place and album; find them with photos_search and put them on screen with photos_show.");
        builder.routes(crate::routes::specs());
        builder.tools(crate::tools::all());
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }
}
