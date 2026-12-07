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
pub const PERSONA: &str = "a photo library and editor; find, show and organize the user's photos and videos by date, place and album, and tune, crop, resize and annotate pictures with adjustments, film looks, text and drawings, with undo";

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
                .description("Photos: your photo library by date and place, with a photo editor: adjustments, film looks, crop and resize, text and drawing")
                .summary("Photos: your library by date and place, and a photo editor")
                .author("shiny")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        let _ = SHARED_CTX.set(ctx.clone());
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(concat!(include_str!("../skills/photos.md"), "\n\n", include_str!("../skills/editor.md")))
            .context_line("Photos: enabled. The Photos window shows the user's photos and videos (Pictures folder, cameras) by date, place and album; find them with photos_search and put them on screen with photos_show. Its editor (image_* tools) edits pictures non-destructively: adjustments, looks, crop, resize, text and drawings, with undo and redo.");
        builder.routes(crate::routes::specs());
        let mut tools = crate::tools::all();
        tools.extend(crate::editor::tools());
        builder.tools(tools);
        builder.search(crate::search::all);
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }
}
