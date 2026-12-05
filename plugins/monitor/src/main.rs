//! The monitor plugin as its own process (`runtime = "process"`).
//!
//! Nothing runs in the background (readings happen only when the window or
//! a tool asks), so the process may stop when idle.

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_monitor_plugin::MonitorPlugin::new(),
        shiny_plugin_sdk::process::Options {
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
