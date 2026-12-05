//! The notes plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_notes_plugin::NotesPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // No timers or watchers: old trash is purged at load and when the
            // list is read, so the server may stop the process when idle.
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
