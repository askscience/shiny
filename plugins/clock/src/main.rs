//! The clock plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_clock_plugin::ClockPlugin,
        shiny_plugin_sdk::process::Options {
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
