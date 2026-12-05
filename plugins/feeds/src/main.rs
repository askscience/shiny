//! The feeds plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_feeds_plugin::FeedsPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // No idle stop: the refresher started in `on_load` fetches feeds
            // every half hour and episode downloads run in the background.
            idle_stop: None,
        },
    );
}
