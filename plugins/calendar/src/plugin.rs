use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use shiny_plugin_sdk::{
    manifest::Manifest,
    plugin::Plugin,
    routes::{RouteHandler, RouteSpec},
    services::PluginCtx,
    tools::RegistryBuilder,
};

shiny_plugin_sdk::ctx_plugin!(CalendarPlugin);

/// Persona fragment the agent system prompt sees when this plugin is active.
pub const PERSONA: &str =
    "a calendar assistant; schedule, list and organize the user's events, calendars, reminders and CalDAV sync";

/// How often the background loop looks for due reminders.
const TICK: std::time::Duration = std::time::Duration::from_secs(30);

fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/calendar/events", "event_list"),
        RouteSpec::post("/api/calendar/events", "event_create"),
        RouteSpec::get("/api/calendar/events/:id", "event_get"),
        RouteSpec::put("/api/calendar/events/:id", "event_update"),
        RouteSpec::delete("/api/calendar/events/:id", "event_delete"),
        RouteSpec::get("/api/calendar/range", "range"),
        RouteSpec::get("/api/calendar/calendars", "calendar_list"),
        RouteSpec::post("/api/calendar/calendars", "calendar_create"),
        RouteSpec::put("/api/calendar/calendars/:id", "calendar_update"),
        RouteSpec::delete("/api/calendar/calendars/:id", "calendar_delete"),
        RouteSpec::post("/api/calendar/import", "import"),
        RouteSpec::get("/api/calendar/export", "export"),
        RouteSpec::get("/api/calendar/accounts", "account_list"),
        RouteSpec::post("/api/calendar/accounts", "account_create"),
        RouteSpec::put("/api/calendar/accounts/:id", "account_update"),
        RouteSpec::delete("/api/calendar/accounts/:id", "account_delete"),
        RouteSpec::post("/api/calendar/accounts/:id/sync", "account_sync"),
        RouteSpec::post("/api/calendar/sync", "sync_all"),
        RouteSpec::get("/api/calendar/reminders/due", "reminders_due"),
    ]
}

#[async_trait]
impl Plugin for CalendarPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| {
            Manifest::new("calendar")
                .description("Calendar — schedule, list and organize events in the Calendar window")
                .summary("Calendar: schedule and organize events")
        })
    }

    fn register(&self, ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        self.install_ctx(ctx);
        builder
            .persona(PERSONA)
            .skills(include_str!("../skills/calendar.md"))
            .context_line("Calendar: enabled. Calendars with colours, recurring and multi-day events, reminders, ICS import/export and CalDAV sync; the window shows month, week, day and agenda views.");
        builder.routes(route_specs());
        builder.tools(crate::tools::all());
        builder.search(crate::search::all);
    }

    fn route_handler(&self, tag: &str) -> Option<RouteHandler> {
        self.routes_for(tag)
    }

    /// The background loop: reminders every 30 s, CalDAV accounts whose
    /// periodic sync is due every minute (the first check a minute after
    /// start, so loading stays quick).
    async fn on_load(&self, ctx: Arc<PluginCtx>) {
        static STARTED: AtomicBool = AtomicBool::new(false);
        if STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        shiny_plugin_sdk::rt::spawn(async move {
            let mut tick: u64 = 0;
            let mut pushed = std::collections::HashSet::new();
            loop {
                let db = ctx.db();
                if let Err(e) = crate::reminders::scan(db, chrono::Utc::now().timestamp()) {
                    tracing::warn!("calendar: reminder scan failed: {e}");
                }
                crate::reminders::push_new(db, &mut pushed).await;
                if tick % 2 == 1 {
                    for (uid, account) in crate::caldav::due_accounts(db) {
                        if let Err(e) = crate::caldav::sync_account(db, &uid, &account).await {
                            tracing::warn!("calendar: sync of account {account} failed: {e}");
                        }
                    }
                }
                tick = tick.wrapping_add(1);
                tokio::time::sleep(TICK).await;
            }
        });
    }
}
