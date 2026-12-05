//! The clock plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_clock_plugin::ClockPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // No idle stop: the scheduler started in `on_load` must keep
            // running to fire alarms and timers while nothing calls us.
            idle_stop: None,
        },
    );
}
