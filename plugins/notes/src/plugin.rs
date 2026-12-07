//! The Notes plugin: registration (routes, tools, skill) and load-time
//! housekeeping (index repair, old trash).

use std::sync::Arc;

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::{RouteHandler, RouteSpec},
    services::PluginCtx,
    tools::RegistryBuilder,
};

shiny_plugin_sdk::ctx_plugin!(NotesPlugin);

/// Persona fragment the agent system prompt sees when this plugin is active.
pub const PERSONA: &str = "a note keeper; write down, find and organise the user's markdown notes";

pub fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/notes", "notes_list"),
        RouteSpec::post("/api/notes", "notes_create"),
        RouteSpec::get("/api/notes/tags", "notes_tags"),
        RouteSpec::post("/api/notes/import", "notes_import"),
        RouteSpec::post("/api/notes/empty-trash", "notes_empty_trash"),
        RouteSpec::get("/api/notes/files/:id", "file_get"),
        RouteSpec::get("/api/notes/:id", "note_get"),
        RouteSpec::put("/api/notes/:id", "note_update"),
        RouteSpec::delete("/api/notes/:id", "note_delete"),
        RouteSpec::post("/api/notes/:id/restore", "note_restore"),
        RouteSpec::get("/api/notes/:id/export", "note_export"),
        RouteSpec::post("/api/notes/:id/attachments", "note_attach"),
    ]
}

#[async_trait]
impl Plugin for NotesPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("notes")
                .description("Notes: markdown notes with checklists, tags, pictures and full-text search")
                .summary("Notes: write down, find and organise markdown notes")
                .author("shiny")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/notes.md"))
            .context_line("Notes: enabled. The Notes window holds the user's markdown notes; use the notes_* tools when the user asks to write something down.");
        builder.routes(route_specs());
        builder.tools(crate::tools::all());
        builder.search(crate::search::all);
    }

    async fn on_load(&self, ctx: Arc<PluginCtx>) {
        let db = ctx.db();
        match crate::store::reindex_if_needed(db) {
            Ok(0) => {}
            Ok(n) => eprintln!("notes: rebuilt the search index ({n} notes)"),
            Err(e) => eprintln!("notes: could not check the search index: {e}"),
        }
        if let Err(e) = crate::store::purge_expired(db) {
            eprintln!("notes: could not empty old trash: {e}");
        }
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
