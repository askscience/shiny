//! The reader plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_reader_plugin::ReaderPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // No timers or watchers: the library is scanned when the window
            // or a tool reads it, so the server may stop the process when idle.
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
