//! The photos plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_photos_plugin::PhotosPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // Nothing runs on a schedule: scans start when the window opens
            // (or on request) and the place-name pass follows a scan. When
            // idle, the server may stop us; the next request restarts us and
            // a stopped pass resumes after the next scan.
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
