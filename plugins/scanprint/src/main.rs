//! The Scan & Print plugin as its own process (`runtime = "process"`).
//!
//! Nothing runs in the background (the core server follows print jobs and
//! sends their notifications), so the process may stop when idle.

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_scanprint_plugin::ScanPrintPlugin::new(),
        shiny_plugin_sdk::process::Options {
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
