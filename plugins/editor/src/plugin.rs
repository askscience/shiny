use std::sync::Arc;

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::{RouteHandler, RouteSpec},
    services::PluginCtx,
    tools::{RegistryBuilder, Tool},
};

shiny_plugin_sdk::ctx_plugin!(EditorPlugin);

/// Persona fragment the agent system prompt sees when this plugin is active.
pub const PERSONA: &str =
    "a careful text and code editor; read, open and change plain text and source files in the user's home";

fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/editor/file", "file_read"),
        RouteSpec::put("/api/editor/file", "file_write"),
        RouteSpec::post("/api/editor/stat", "stat"),
        RouteSpec::get("/api/editor/recent", "recent_list"),
        RouteSpec::delete("/api/editor/recent", "recent_forget"),
        RouteSpec::get("/api/editor/session", "session_get"),
        RouteSpec::put("/api/editor/session", "session_put"),
        RouteSpec::get("/api/editor/pending", "pending"),
    ]
}

#[async_trait]
impl Plugin for EditorPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("editor")
                .description("Editor: plain text and code")
                .summary("Editor: plain text and code")
                .author("shiny")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/editor.md"))
            .context_line("Editor: enabled. The Editor window edits plain text and code files in the user's home (tabs, find and replace, Markdown preview).");
        builder.routes(route_specs());
        builder.tools([
            Arc::new(crate::tools::EditorOpen) as Arc<dyn Tool>,
            Arc::new(crate::tools::EditorRead) as Arc<dyn Tool>,
            Arc::new(crate::tools::EditorWrite) as Arc<dyn Tool>,
            Arc::new(crate::tools::EditorPatch) as Arc<dyn Tool>,
            Arc::new(crate::tools::EditorFind) as Arc<dyn Tool>,
            Arc::new(crate::tools::EditorListOpen) as Arc<dyn Tool>,
        ]);
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }
}
