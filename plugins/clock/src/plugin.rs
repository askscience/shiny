use std::sync::Arc;

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::RouteHandler,
    services::PluginCtx,
    tools::{bridged, RegistryBuilder, Tool},
};

shiny_plugin_sdk::ctx_plugin!(ClockPlugin);

/// Persona fragment the agent system prompt sees when this plugin is active.
pub const PERSONA: &str = "a clock assistant; set alarms and timers, and tell the time anywhere in the world";

#[async_trait]
impl Plugin for ClockPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("clock")
                .description("Clock: alarms, timers, stopwatch and world clock")
                .summary("Clock: alarms, timers, stopwatch and world clock")
                .author("shiny")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/clock.md"))
            .context_line("Clock: enabled. Alarms and timers ring even when the Clock window is closed.");
        builder.routes(crate::routes::specs());
        for tool in [
            Arc::new(crate::tools::ClockAlarm) as Arc<dyn Tool>,
            Arc::new(crate::tools::ClockTimer) as Arc<dyn Tool>,
            Arc::new(crate::tools::ClockWorld) as Arc<dyn Tool>,
            Arc::new(crate::tools::ClockTimeIn) as Arc<dyn Tool>,
        ] {
            builder.tool_arc(bridged(tool));
        }
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }

    /// Start the scheduler that fires alarms and timers.
    async fn on_load(&self, ctx: Arc<PluginCtx>) {
        crate::scheduler::start(ctx);
    }
}
