//! The studio plugin as its own process (`runtime = "process"`).
//!
//! Nothing runs in the background (every render, mix and export happens
//! inside a request), so the process may stop when idle. That also frees the
//! decoded-audio and stem caches, which can hold well over a gigabyte once a
//! project has been opened.

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_studio_plugin::plugin::StudioPlugin::new(),
        shiny_plugin_sdk::process::Options {
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
