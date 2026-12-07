//! The Reader plugin: registration (routes, tools, skill).

use std::sync::Arc;

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::{RouteHandler, RouteSpec},
    services::PluginCtx,
    tools::RegistryBuilder,
};

shiny_plugin_sdk::ctx_plugin!(ReaderPlugin);

/// Persona fragment the agent system prompt sees when this plugin is active.
pub const PERSONA: &str = "an e-book companion; open the user's books, read along with them, summarise and explain what they are reading";

pub fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/reader/library", "library"),
        RouteSpec::post("/api/reader/scan", "scan"),
        RouteSpec::post("/api/reader/import", "import"),
        RouteSpec::post("/api/reader/open-path", "open_path"),
        RouteSpec::get("/api/reader/settings", "settings_get"),
        RouteSpec::put("/api/reader/settings", "settings_put"),
        RouteSpec::get("/api/reader/books/:id", "book_get"),
        RouteSpec::delete("/api/reader/books/:id", "book_delete"),
        RouteSpec::get("/api/reader/books/:id/chapter", "chapter"),
        RouteSpec::get("/api/reader/books/:id/res", "resource"),
        RouteSpec::get("/api/reader/books/:id/cover", "cover"),
        RouteSpec::put("/api/reader/books/:id/position", "position"),
        RouteSpec::post("/api/reader/books/:id/finished", "finished"),
        RouteSpec::get("/api/reader/books/:id/search", "search"),
        RouteSpec::get("/api/reader/books/:id/bookmarks", "bookmarks_list"),
        RouteSpec::post("/api/reader/books/:id/bookmarks", "bookmark_add"),
        RouteSpec::delete("/api/reader/bookmarks/:id", "bookmark_delete"),
        RouteSpec::get("/api/reader/books/:id/highlights", "highlights_list"),
        RouteSpec::post("/api/reader/books/:id/highlights", "highlight_add"),
        RouteSpec::get("/api/reader/books/:id/highlights/export", "highlights_export"),
        RouteSpec::put("/api/reader/highlights/:id", "highlight_update"),
        RouteSpec::delete("/api/reader/highlights/:id", "highlight_delete"),
        RouteSpec::get("/api/reader/discover", "discover"),
        RouteSpec::get("/api/reader/discover/cover", "discover_cover"),
        RouteSpec::post("/api/reader/discover/download", "discover_download"),
        RouteSpec::get("/api/reader/discover/jobs/:id", "discover_job"),
        RouteSpec::get("/api/reader/catalogs", "catalogs_list"),
        RouteSpec::post("/api/reader/catalogs", "catalog_add"),
        RouteSpec::put("/api/reader/catalogs/:id", "catalog_update"),
        RouteSpec::delete("/api/reader/catalogs/:id", "catalog_delete"),
        RouteSpec::get("/api/reader/arxiv", "arxiv_meta"),
        RouteSpec::put("/api/reader/arxiv/follows", "arxiv_follow"),
        RouteSpec::post("/api/reader/books/:id/reflow", "reflow"),
    ]
}

#[async_trait]
impl Plugin for ReaderPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("reader")
                .description("Reader: EPUB e-books, plain text, markdown and comics, with highlights and notes")
                .summary("Reader: read your e-books")
                .author("shiny")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/reader.md"))
            .context_line("Reader: enabled. The Reader window holds the user's e-books (~/Books); use the reader_* tools for anything about the book they are reading (reader_read_aloud reads it aloud with the desktop voice); reader_discover and reader_download find and download free e-books (Project Gutenberg, Standard Ebooks, their OPDS catalogues) and arXiv papers (source \"arxiv\"; saved readable with formulas, reader_read gives their sections); reader_open with reflow reads a PDF as flowing text.");
        builder.routes(route_specs());
        builder.tools(crate::tools::all());
        builder.search(crate::search::all);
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
