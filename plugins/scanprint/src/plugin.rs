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
        builder.route(RouteSpec::get("/api/scanprint/scanners", "scanners"));
        builder.route(RouteSpec::get("/api/scanprint/scan/options", "scan_options"));
        builder.route(RouteSpec::get("/api/scanprint/scan", "scan_state"));
        builder.route(RouteSpec::post("/api/scanprint/scan/preview", "scan_preview"));
        builder.route(RouteSpec::post("/api/scanprint/scan/page", "scan_page"));
        builder.route(RouteSpec::post("/api/scanprint/scan/cancel", "scan_cancel"));
        builder.route(RouteSpec::get("/api/scanprint/scan/image/:name", "scan_image"));
        builder.route(RouteSpec::delete("/api/scanprint/scan/pages/:name", "scan_remove"));
        builder.route(RouteSpec::post("/api/scanprint/scan/pages/:name/move", "scan_move"));
        builder.route(RouteSpec::delete("/api/scanprint/scan/pages", "scan_clear"));
        builder.route(RouteSpec::post("/api/scanprint/scan/save", "scan_save"));
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }
}
