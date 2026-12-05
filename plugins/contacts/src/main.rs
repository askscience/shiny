//! The contacts plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_contacts_plugin::ContactsPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // Birthdays are announced by a loop started in `on_load`
            // (src/announcer.rs) that tells the host when to start the
            // process again (`host::wake_at`, the next 08:00), so an idle
            // stop never skips one; on hosts without push the top-bar module
            // (web/hud.js) asks `/api/contacts/birthdays/due` instead.
            // CardDAV syncs run on request. So it may idle-stop.
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
