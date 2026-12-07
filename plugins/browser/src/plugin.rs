//! The `browser` plugin: an in-app browser window.
//!
//! The window's chrome (tab strip, toolbar, address bar, news home) is HTML
//! served by this plugin. The page itself is rendered by the shell in a native
//! child webview — `crates/liteaura`'s `browse` module — at the page's real
//! origin, which is what lets anti-bot challenges (Cloudflare) pass. This
//! plugin owns the window's sessions, its history and the news shelf; it no
//! longer runs a filtering proxy.

use std::sync::Arc;

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::{HttpMethod, RouteHandler, RouteSpec},
    services::PluginCtx,
    tools::RegistryBuilder,
};

shiny_plugin_sdk::ctx_plugin!(BrowserPlugin);

/// The plugin's name, in one place: the manifest, the tile's `data-plugin`
/// attribute, the route namespace and the artifacts' owner all have to agree.
pub const PLUGIN_NAME: &str = "browser";

/// Persona fragment the agent sees while this plugin is active.
pub const PERSONA: &str = "a web navigator; open pages and search the web in the browser window";

pub const SKILLS: &str = include_str!("../skills/browser.md");

#[async_trait]
impl Plugin for BrowserPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new(PLUGIN_NAME)
                .description("Browse the web inside Shiny — a web window with a news home ranked from your \
                 searches")
                .summary("Browser: web browsing in its own window, with related-news cards chosen from \
                 what you search for")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);

        builder
            .persona(PERSONA)
            .skills(SKILLS)
            .context_line(
                "Browser: enabled — `browser_open` / `browser_search` open pages in the Browser \
                 window and `browser_read` returns a page's text. The window's home surface shows \
                 related-news cards ranked from the user's recent searches.",
            );

        builder.routes([
            (HttpMethod::Get, "/api/browser/state", "browser_state"),
            (HttpMethod::Get, "/api/browser/sessions", "browser_sessions"),
            (HttpMethod::Post, "/api/browser/session", "browser_session_create"),
            (HttpMethod::Post, "/api/browser/session/close", "browser_session_close"),
            (HttpMethod::Post, "/api/browser/navigate", "browser_navigate"),
            (HttpMethod::Get, "/api/browser/history", "browser_history"),
            (HttpMethod::Post, "/api/browser/history/clear", "browser_history_clear"),
            (HttpMethod::Post, "/api/browser/history/record", "browser_history_record"),
            (HttpMethod::Get, "/api/browser/bookmarks", "browser_bookmarks"),
            (HttpMethod::Get, "/api/browser/suggest", "browser_suggest"),
            (HttpMethod::Post, "/api/browser/bookmarks/add", "browser_bookmark_add"),
            (HttpMethod::Post, "/api/browser/bookmarks/remove", "browser_bookmark_remove"),
            (HttpMethod::Get, "/api/browser/news", "browser_news"),
            (HttpMethod::Post, "/api/browser/news/click", "browser_news_click"),
            (HttpMethod::Post, "/api/browser/preview", "browser_preview"),
            (HttpMethod::Get, "/api/browser/settings", "browser_settings"),
            (HttpMethod::Post, "/api/browser/settings", "browser_settings_set"),
            (HttpMethod::Get, "/api/browser/filter", "browser_filter"),
            (HttpMethod::Post, "/api/browser/filter/refresh", "browser_filter_refresh"),
            (HttpMethod::Get, "/api/browser/downloads", "browser_downloads"),
            (HttpMethod::Post, "/api/browser/downloads/event", "browser_download_event"),
            (HttpMethod::Post, "/api/browser/downloads/remove", "browser_download_remove"),
            (HttpMethod::Post, "/api/browser/downloads/clear", "browser_downloads_clear"),
            (HttpMethod::Get, "/api/browser/vault", "browser_vault"),
            (HttpMethod::Post, "/api/browser/vault/unlock", "browser_vault_unlock"),
            (HttpMethod::Post, "/api/browser/vault/lock", "browser_vault_lock"),
            (HttpMethod::Post, "/api/browser/vault/reset", "browser_vault_reset"),
            (HttpMethod::Get, "/api/browser/passwords", "browser_passwords"),
            (HttpMethod::Post, "/api/browser/passwords/check", "browser_password_check"),
            (HttpMethod::Post, "/api/browser/passwords/reveal", "browser_password_reveal"),
            (HttpMethod::Post, "/api/browser/passwords/save", "browser_password_save"),
            (HttpMethod::Post, "/api/browser/passwords/remove", "browser_password_remove"),
            (HttpMethod::Get, "/api/browser/import/sources", "browser_import_sources"),
            (HttpMethod::Post, "/api/browser/import/profile", "browser_import_profile"),
            (HttpMethod::Post, "/api/browser/import/file", "browser_import_file"),
            (HttpMethod::Get, "/api/browser/zoom", "browser_zoom"),
            (HttpMethod::Post, "/api/browser/zoom", "browser_zoom_set"),
        ].map(|(method, path, tag)| RouteSpec::new(method, path, tag)));

        // The desktop search: bookmarks only; history, downloads and
        // passwords stay out.
        builder.search(crate::search::all);

        // A URL the window should be showing right now, for the UI to poll.
        builder.tools([
            Arc::new(crate::tools::BrowserOpen) as Arc<dyn shiny_plugin_sdk::tools::Tool>,
            Arc::new(crate::tools::BrowserSearch),
            Arc::new(crate::tools::BrowserRead),
            Arc::new(crate::tools::BrowserFind),
            Arc::new(crate::tools::BrowserZoom),
            Arc::new(crate::tools::BrowserPrint),
        ]);
    }

    /// Repair the history schema when the plugin loads.
    ///
    /// **This must run on the plugin's own runtime.** A plugin cdylib links
    /// its own copy of Tokio, so driving plugin futures from the host's
    /// runtime panics with *"there is no reactor running, must be called from
    /// the context of a Tokio 1.x runtime"* — and because the panic unwinds
    /// across the `dlopen` boundary the process then aborts (PLUGINS.md §15).
    /// `history::ensure_schema` is synchronous, so no bridge is needed.
    async fn on_load(&self, ctx: Arc<PluginCtx>) {
        // Repair a `liteaura_history` created before the profile's `query` column
        // existed. A migration cannot do this idempotently (SQLite has no
        // conditional DDL), and the code that needs the column cannot function
        // without it — see `history::ensure_schema`.
        crate::history::ensure_schema(&ctx);
        // Same reasoning for the settings/downloads tables on an install whose
        // migration has not run.
        crate::settings::ensure_schema(&ctx);
        crate::downloads::ensure_schema(&ctx);
        crate::bookmarks::ensure_schema(&ctx);
        crate::vault::ensure_schema(&ctx);
        crate::zoom::ensure_schema(&ctx);

        // Fetch + compile the ad-filter lists in the background so the compiled
        // engine exists for the shell's next start. Never blocks plugin load,
        // and failure just leaves the shell unfiltered.
        //
        // `rt::spawn`, not `tokio::spawn`: `on_load` runs on the host's
        // executor, where this cdylib's own Tokio has no reactor (a bare
        // `tokio::spawn` panics across the dlopen boundary and aborts the
        // server — PLUGINS.md §15).
        // Protected content: fetch the Widevine module in the background
        // (on by default; retries while offline). See `widevine.rs`.
        crate::widevine::start(crate::widevine::base_dir());

        let load_ctx = ctx.clone();
        shiny_plugin_sdk::rt::spawn(async move {
            let filter = crate::filter::ensure_loaded(&load_ctx).await;
            if let Some(filter) = filter {
                tracing::info!("browser: ad filter ready ({} rules)", filter.rule_count());
            }
        });
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }
}
