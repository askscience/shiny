//! The contacts plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_contacts_plugin::ContactsPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // No background work in the process: birthday reminders are
            // raised by the top-bar module (web/hud.js), which asks
            // `/api/contacts/birthdays/due` and wakes the process when
            // needed; CardDAV syncs run on request. So it may idle-stop.
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
