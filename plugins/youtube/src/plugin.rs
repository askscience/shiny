use std::sync::Arc;
use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::{RouteHandler, RouteSpec},
    services::PluginCtx,
    tools::RegistryBuilder,
};

shiny_plugin_sdk::ctx_plugin!(YoutubePlugin);

/// Persona fragment the agent system prompt sees when this plugin is active.
pub const PERSONA: &str = "a video assistant; find and play YouTube videos";

#[async_trait]
impl Plugin for YoutubePlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("youtube")
                .description("Watch YouTube videos in the YouTube window — search and play videos with the AI")
                .summary("YouTube: AI search and playback in the YouTube window")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/youtube.md"))
            .context_line("YouTube: enabled — the YouTube window plays videos the AI searches for.");
        builder.route(RouteSpec::get("/api/youtube/search", "yt_search"));
        builder.route(RouteSpec::get("/api/youtube/suggest", "yt_suggest"));
        builder.route(RouteSpec::get("/api/youtube/categories", "yt_categories"));
        builder.route(RouteSpec::get("/api/youtube/home", "yt_home"));
        // The library: watch history, the play queue, local playlists.
        for (get, path, tag) in [
            (true, "/api/youtube/history", "yt_lib_history"),
            (false, "/api/youtube/history", "yt_lib_history_add"),
            (false, "/api/youtube/history/remove", "yt_lib_history_remove"),
            (false, "/api/youtube/history/clear", "yt_lib_history_clear"),
            (true, "/api/youtube/queue", "yt_lib_queue"),
            (false, "/api/youtube/queue/add", "yt_lib_queue_add"),
            (false, "/api/youtube/queue/next", "yt_lib_queue_next"),
            (false, "/api/youtube/queue/remove", "yt_lib_queue_remove"),
            (false, "/api/youtube/queue/clear", "yt_lib_queue_clear"),
            (true, "/api/youtube/playlists", "yt_lib_playlists"),
            (false, "/api/youtube/playlists", "yt_lib_playlist_create"),
            (false, "/api/youtube/playlists/rename", "yt_lib_playlist_rename"),
            (false, "/api/youtube/playlists/delete", "yt_lib_playlist_delete"),
            (true, "/api/youtube/playlists/items", "yt_lib_playlist_items"),
            (false, "/api/youtube/playlists/add", "yt_lib_playlist_add"),
            (false, "/api/youtube/playlists/remove", "yt_lib_playlist_remove"),
            (false, "/api/youtube/playlists/play", "yt_lib_playlist_play"),
        ] {
            builder.route(if get { RouteSpec::get(path, tag) } else { RouteSpec::post(path, tag) });
        }
        builder.tools([
            Arc::new(crate::tools::YoutubeSearch) as Arc<dyn shiny_plugin_sdk::tools::Tool>,
            Arc::new(crate::tools::YoutubePlay) as Arc<dyn shiny_plugin_sdk::tools::Tool>,
            Arc::new(crate::tools::YoutubeSuggest) as Arc<dyn shiny_plugin_sdk::tools::Tool>,
            Arc::new(crate::tools::YoutubeHistory) as Arc<dyn shiny_plugin_sdk::tools::Tool>,
            Arc::new(crate::tools::YoutubeQueue) as Arc<dyn shiny_plugin_sdk::tools::Tool>,
            Arc::new(crate::tools::YoutubePlaylists) as Arc<dyn shiny_plugin_sdk::tools::Tool>,]);
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }
}

