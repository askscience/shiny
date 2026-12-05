//! The recorder plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_recorder_plugin::RecorderPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // No timers or watchers: a recording keeps the process busy with
            // its chunk uploads (one a second) and the window polls while a
            // transcription runs. Thirty idle minutes, not ten, so a long
            // transcription started by the assistant (whose waiting call
            // ends after a couple of minutes) is not cut by an idle stop.
            idle_stop: Some(std::time::Duration::from_secs(1800)),
        },
    );
}
