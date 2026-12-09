use std::sync::Arc;
use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::{RouteHandler, RouteSpec},
    services::PluginCtx,
    tools::RegistryBuilder,
};

shiny_plugin_sdk::ctx_plugin!(KeyboardPlugin);

fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/keyboard/suggest", "suggest"),
        RouteSpec::post("/api/keyboard/learn", "learn"),
        RouteSpec::delete("/api/keyboard/words", "forget"),
        RouteSpec::get("/api/keyboard/dictionaries", "dictionaries"),
        RouteSpec::post("/api/keyboard/dictionaries/:lang", "dictionary_get"),
        RouteSpec::delete("/api/keyboard/dictionaries/:lang", "dictionary_delete"),
    ]
}

#[async_trait]
impl Plugin for KeyboardPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("keyboard")
                .description("Virtual multi-language keyboard at the bottom of the screen: types into any focused input, with word suggestions")
                .summary("Virtual keyboard: types into any text input (8 language layouts)")
        })
    }

    /// The keyboard has no persona, no skills and no tools: the AI must never
    /// see it. It only serves the suggestion routes to its own frontend.
    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder.routes(route_specs());
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }
}
