use std::sync::Arc;

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::{RouteHandler, RouteSpec},
    services::PluginCtx,
    tools::RegistryBuilder,
};

shiny_plugin_sdk::ctx_plugin!(ScanPrintPlugin);

#[async_trait]
impl Plugin for ScanPrintPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("scanprint")
                .description("Scan & Print: printers, print queue and scanning")
                .summary("Scan & Print: printers, print queue and scanning")
                .author("shiny")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder.route(RouteSpec::get("/api/scanprint/discover", "discover"));
        builder.route(RouteSpec::post("/api/scanprint/printers", "add").admin());
        builder.route(RouteSpec::delete("/api/scanprint/printers/:name", "remove").admin());
        builder.route(RouteSpec::post("/api/scanprint/printers/:name/default", "default").admin());
        builder.route(RouteSpec::post("/api/scanprint/printers/:name/pause", "pause").admin());
        builder.route(RouteSpec::post("/api/scanprint/printers/:name/resume", "resume").admin());
        builder.route(RouteSpec::post("/api/scanprint/printers/:name/details", "details").admin());
        builder.route(RouteSpec::post("/api/scanprint/printers/:name/test", "test"));
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }
}
