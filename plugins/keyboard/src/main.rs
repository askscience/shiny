//! The keyboard plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_keyboard_plugin::KeyboardPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // No background work: the server may stop us when idle.
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
