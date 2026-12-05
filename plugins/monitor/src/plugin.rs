use std::sync::Arc;

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::{RouteHandler, RouteSpec},
    services::PluginCtx,
    tools::{RegistryBuilder, Tool},
};

shiny_plugin_sdk::ctx_plugin!(MonitorPlugin);

pub const PERSONA: &str = "a system monitor; explain why the computer is slow or hot from live readings";

#[async_trait]
impl Plugin for MonitorPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("monitor")
                .description("Monitor: CPU, memory, GPU and processes")
                .summary("Monitor: CPU, memory, GPU and processes")
                .author("shiny")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/monitor.md"))
            .context_line("Monitor: enabled. monitor_status reads CPU, memory, GPU, temperatures and the busiest processes live.");
        builder.route(RouteSpec::get("/api/monitor/overview", "overview"));
        builder.route(RouteSpec::get("/api/monitor/processes", "processes"));
        builder.route(RouteSpec::post("/api/monitor/kill", "kill"));
        builder.tools([
            Arc::new(crate::tools::MonitorStatus) as Arc<dyn Tool>,
            Arc::new(crate::tools::MonitorProcesses) as Arc<dyn Tool>,
            Arc::new(crate::tools::MonitorKill) as Arc<dyn Tool>,
        ]);
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }
}
