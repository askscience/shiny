//! The videos plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_videos_plugin::VideosPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // Playback runs in the browser; scans and conversions are started
            // by requests the window keeps polling. Idle, the server may stop us.
            idle_stop: Some(std::time::Duration::from_secs(900)),
        },
    );
}
