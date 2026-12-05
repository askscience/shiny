//! The screenshot plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_screenshot_plugin::ScreenshotPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // No timers or watchers: every capture is a request (the Print
            // Screen keys live in web/hud.js), so the server may stop the
            // process when idle and start it again on the next request.
            idle_stop: Some(std::time::Duration::from_secs(600)),
        },
    );
}
