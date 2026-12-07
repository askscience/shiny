use std::sync::Arc;

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::RouteHandler,
    services::PluginCtx,
    tools::RegistryBuilder,
};

shiny_plugin_sdk::ctx_plugin!(ContactsPlugin);

/// Persona fragment the agent system prompt sees when this plugin is active.
pub const PERSONA: &str = "an address-book assistant; look up, add and organize the user's contacts";

#[async_trait]
impl Plugin for ContactsPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("contacts")
                .description("Contacts: your address book")
                .summary("Contacts: your address book")
                .author("shiny")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/contacts.md"))
            .context_line("Contacts: enabled. Look people up with contacts_search before writing, calling or inviting them.");
        builder.routes(crate::routes::specs());
        builder.tools(crate::tools::all());
        builder.search(crate::search::all);
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }

    /// Announce today's birthdays from the process (hosts with push only).
    async fn on_load(&self, ctx: Arc<PluginCtx>) {
        crate::announcer::start(ctx);
    }
}
