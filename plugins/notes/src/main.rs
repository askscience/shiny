//! The notes plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_notes_plugin::NotesPlugin,
        shiny_plugin_sdk::process::Options {
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
