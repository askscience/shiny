use std::sync::Arc;

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::{RouteHandler, RouteSpec},
    services::PluginCtx,
    tools::{RegistryBuilder, Tool},
};

shiny_plugin_sdk::ctx_plugin!(TasksPlugin);

/// Persona fragment the agent system prompt sees when this plugin is active.
pub const PERSONA: &str = "a to-do assistant; keep the user's tasks, lists and reminders";

fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/tasks/lists", "lists_get"),
        RouteSpec::post("/api/tasks/lists", "list_create"),
        RouteSpec::post("/api/tasks/lists/reorder", "lists_reorder"),
        RouteSpec::put("/api/tasks/lists/:id", "list_update"),
        RouteSpec::delete("/api/tasks/lists/:id", "list_delete"),
        RouteSpec::get("/api/tasks/items", "items_get"),
        RouteSpec::post("/api/tasks/items", "item_create"),
        RouteSpec::post("/api/tasks/reorder", "items_reorder"),
        RouteSpec::post("/api/tasks/parse", "parse"),
        RouteSpec::get("/api/tasks/items/:id", "item_get"),
        RouteSpec::put("/api/tasks/items/:id", "item_update"),
        RouteSpec::delete("/api/tasks/items/:id", "item_delete"),
        RouteSpec::post("/api/tasks/items/:id/complete", "item_complete"),
        RouteSpec::post("/api/tasks/items/:id/snooze", "item_snooze"),
        RouteSpec::get("/api/tasks/due", "due_range"),
        RouteSpec::get("/api/tasks/reminders/pending", "reminders_pending"),
        RouteSpec::post("/api/tasks/reminders/ack", "reminders_ack"),
    ]
}

#[async_trait]
impl Plugin for TasksPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("tasks")
                .description("Tasks: to-dos with due dates and reminders")
                .summary("Tasks: to-dos with due dates and reminders")
                .author("shiny")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/tasks.md"))
            .context_line(
                "Tasks: enabled. The Tasks window keeps the user's to-dos in lists, with due dates, reminders and repeats.",
            );
        builder.routes(route_specs());
        builder.search(crate::search::all);
        builder.tools([
            Arc::new(crate::tools::TasksAdd) as Arc<dyn Tool>,
            Arc::new(crate::tools::TasksList) as Arc<dyn Tool>,
            Arc::new(crate::tools::TasksComplete) as Arc<dyn Tool>,
            Arc::new(crate::tools::TasksUpdate) as Arc<dyn Tool>,
            Arc::new(crate::tools::TasksDelete) as Arc<dyn Tool>,
            Arc::new(crate::tools::TasksLists) as Arc<dyn Tool>,
        ]);
    }

    async fn on_load(&self, ctx: Arc<PluginCtx>) {
        crate::reminders::start(ctx);
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }
}
