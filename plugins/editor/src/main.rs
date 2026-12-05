//! The editor plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_editor_plugin::EditorPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // No background work: files are read and written on request, the
            // window polls for external changes itself. Safe to stop when idle.
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
