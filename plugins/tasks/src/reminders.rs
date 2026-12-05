//! The reminder scheduler: a loop on the plugin's own runtime that marks
//! reminders as fired when their moment comes.
//!
//! The plugin process has no channel to draw on the desktop itself, so a
//! fired reminder waits in the database until a desktop collects it: the
//! plugin's `web/hud.js`, loaded whenever Tasks is installed, polls
//! `GET /api/tasks/reminders/pending`, shows each one as a desktop
//! notification and acknowledges it. The process runs without an idle stop
//! (see `main.rs`) so this loop keeps running while reminders are pending.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use shiny_plugin_sdk::services::PluginCtx;

use crate::dates::now_local;
use crate::store;

static STARTED: AtomicBool = AtomicBool::new(false);

/// Longest sleep between two checks: a reminder fires within this long
/// after its minute starts, and a clock change is noticed as quickly.
const MAX_SLEEP: Duration = Duration::from_secs(15);

/// Start the scheduler once per process.
pub fn start(ctx: Arc<PluginCtx>) {
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    shiny_plugin_sdk::rt::spawn(async move {
        loop {
            let now = now_local();
            match store::fire_due_reminders(ctx.db(), now) {
                Ok(n) if n > 0 => tracing::info!("tasks: {n} reminder(s) due"),
                Ok(_) => {}
                Err(e) => tracing::warn!("tasks: reminder check failed: {e}"),
            }
            let wait = match store::next_reminder(ctx.db()) {
                Ok(Some(next)) => {
                    let secs = (next - now_local()).num_seconds().max(1) as u64;
                    Duration::from_secs(secs).min(MAX_SLEEP)
                }
                _ => MAX_SLEEP,
            };
            tokio::time::sleep(wait).await;
        }
    });
}
