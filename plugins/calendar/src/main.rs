//! The calendar plugin as its own process (`runtime = "process"`).
//!
//! No `idle_stop`: the process fires reminders and runs the periodic CalDAV
//! sync in the background (`CalendarPlugin::on_load`), so it must keep
//! running while the server does.

fn main() {
    shiny_plugin_sdk::process::run(shiny_calendar_plugin::CalendarPlugin::new());
}
