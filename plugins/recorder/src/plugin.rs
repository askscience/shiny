//! The Recorder plugin: registration (routes, tools, skill) and load-time
//! housekeeping (recordings left open by a crash, interrupted
//! transcriptions).

use std::sync::Arc;

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::{RouteHandler, RouteSpec},
    services::PluginCtx,
    tools::RegistryBuilder,
};

shiny_plugin_sdk::ctx_plugin!(RecorderPlugin);

/// Persona fragment the agent system prompt sees when this plugin is active.
pub const PERSONA: &str = "a voice memo keeper; find, transcribe, summarise and tidy the user's recordings";

pub fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/recorder/status", "status"),
        RouteSpec::get("/api/recorder/settings", "settings_get"),
        RouteSpec::put("/api/recorder/settings", "settings_put"),
        RouteSpec::get("/api/recorder/recordings", "list"),
        RouteSpec::post("/api/recorder/recordings", "start"),
        RouteSpec::post("/api/recorder/import", "import"),
        RouteSpec::get("/api/recorder/recordings/:id", "get"),
        RouteSpec::put("/api/recorder/recordings/:id", "update"),
        RouteSpec::delete("/api/recorder/recordings/:id", "delete"),
        RouteSpec::post("/api/recorder/recordings/:id/chunk", "chunk"),
        RouteSpec::post("/api/recorder/recordings/:id/finish", "finish"),
        RouteSpec::get("/api/recorder/recordings/:id/audio", "audio"),
        RouteSpec::put("/api/recorder/recordings/:id/audio", "replace_audio"),
        RouteSpec::post("/api/recorder/recordings/:id/trim", "trim"),
        RouteSpec::post("/api/recorder/recordings/:id/export", "export"),
        RouteSpec::post("/api/recorder/recordings/:id/transcribe", "transcribe"),
    ]
}

#[async_trait]
impl Plugin for RecorderPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("recorder")
                .description("Recorder: voice memos with waveform, trimming, export and searchable transcripts")
                .summary("Recorder: record, transcribe and find voice memos")
                .author("shiny")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/recorder.md"))
            .context_line("Recorder: enabled. The Recorder window holds the user's voice memos with transcripts; use the recorder_* tools for them.");
        builder.routes(route_specs());
        builder.tools(crate::tools::all());
        builder.search(crate::search::all);
    }

    async fn on_load(&self, ctx: Arc<PluginCtx>) {
        // on_load runs on the host's executor: queue the work on the
        // plugin's own runtime (ffmpeg remuxes run in spawn_blocking there).
        shiny_plugin_sdk::rt::spawn(async move {
            let db = ctx.db();
            match crate::store::fail_interrupted_transcripts(db) {
                Ok(0) => {}
                Ok(n) => eprintln!("recorder: {n} transcription(s) were interrupted"),
                Err(e) => eprintln!("recorder: could not check transcriptions: {e}"),
            }
            let n = crate::ops::recover_stale(db, 10).await;
            if n > 0 {
                eprintln!("recorder: recovered {n} unfinished recording(s)");
            }
        });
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

    #[test]
    fn every_migration_is_valid_sql_for_the_store() {
        // The store's column list must exist in the schema.
        let sql = include_str!("../migrations/001_init.sql");
        for col in ["transcript_state", "transcript_error", "peaks", "chunks", "auto_transcribe", "export_folder"] {
            assert!(sql.contains(col), "missing column {col}");
        }
    }
}
