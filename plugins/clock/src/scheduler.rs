//! The background loop that makes alarms and timers go off with the window
//! closed: it sleeps until the next thing is due, fires it (a `clock_rings`
//! row the top bar picks up and rings), and goes back to sleep. Routes and
//! tools call [`wake`] after a change so a new, sooner alarm is not missed.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use shiny_plugin_sdk::services::PluginCtx;
use tokio::sync::Notify;

/// Never sleep longer than this, so a wall-clock jump (suspend, NTP, a time
/// zone change) is noticed within a minute.
const MAX_SLEEP: Duration = Duration::from_secs(30);

fn notify() -> &'static Notify {
    static N: OnceLock<Notify> = OnceLock::new();
    N.get_or_init(Notify::new)
}

/// Re-plan now: something changed.
pub fn wake() {
    notify().notify_one();
}

/// Start the loop on the plugin's runtime (call once, from `on_load`).
pub fn start(ctx: Arc<PluginCtx>) {
    static STARTED: OnceLock<()> = OnceLock::new();
    if STARTED.set(()).is_err() {
        return;
    }
    shiny_plugin_sdk::rt::spawn(async move {
        loop {
            let now = chrono::Local::now();
            let next = match crate::store::process_due(ctx.db(), &now) {
                Ok(next) => next,
                Err(e) => {
                    tracing::warn!("clock: scheduling failed: {e}");
                    None
                }
            };
            let sleep = next
                .map(|at| Duration::from_millis((at - chrono::Utc::now().timestamp_millis()).max(0) as u64))
                .unwrap_or(MAX_SLEEP)
                .clamp(Duration::from_millis(50), MAX_SLEEP);
            tokio::select! {
                _ = tokio::time::sleep(sleep) => {}
                _ = notify().notified() => {}
            }
        }
    });
}
