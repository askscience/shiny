//! The music plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_music_plugin::MusicPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // Playback runs in the browser; scans and lookups are started by
            // requests the window keeps polling. Idle, the server may stop us.
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
