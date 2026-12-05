//! The reminder scheduler: a loop on the plugin's own runtime that marks
//! reminders as fired when their moment comes.
//!
//! A fired reminder waits in the database until a desktop collects it: the
//! plugin's `web/hud.js`, loaded whenever Tasks is installed, reads
//! `GET /api/tasks/reminders/pending`, shows each one as a desktop
//! notification (Done, Snooze) and acknowledges it. On a host with push
//! (`host::notify`), the loop also pushes each fired reminder at once (kind
//! `reminder`, dedupe key `task:<id>:<remind_at>`), and the module collects it
//! then instead of on its next poll; on an older host the module polls. The
//! process runs without an idle stop (see `main.rs`) so this loop keeps
//! running while reminders are pending.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use shiny_plugin_sdk::host::{self, Notice, NoticeKind};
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
        let mut pushed: HashSet<String> = HashSet::new();
        loop {
            let now = now_local();
            match store::fire_due_reminders(ctx.db(), now) {
                Ok(n) if n > 0 => tracing::info!("tasks: {n} reminder(s) due"),
                Ok(_) => {}
                Err(e) => tracing::warn!("tasks: reminder check failed: {e}"),
            }
            push_pending(&ctx, &mut pushed).await;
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

/// The notice for one fired reminder.
pub fn notice_for(uid: &str, task: &store::Task) -> Notice {
    Notice::new(uid, NoticeKind::Reminder, "Reminder")
        .keys(Some("plugin.tasks.notify.reminder"), None)
        .body(task.title.clone())
        .dedupe_key(format!("task:{}:{}", task.id, task.remind_at))
        .open_with(serde_json::json!({ "task_id": task.id }))
}

/// Push each fired reminder no desktop has shown yet (once per reminder).
async fn push_pending(ctx: &PluginCtx, pushed: &mut HashSet<String>) {
    if !host::available() {
        return;
    }
    let pending = match store::pending_reminders_all(ctx.db()) {
        Ok(pending) => pending,
        Err(e) => {
            tracing::warn!("tasks: could not list pending reminders: {e}");
            return;
        }
    };
    let live: HashSet<String> = pending.iter().map(|(_, t)| format!("{}:{}", t.id, t.remind_at)).collect();
    pushed.retain(|k| live.contains(k));
    for (uid, task) in pending {
        let key = format!("{}:{}", task.id, task.remind_at);
        if pushed.contains(&key) {
            continue;
        }
        match host::notify(&notice_for(&uid, &task)).await {
            // Nobody's desktop is open: it stays pending and the top bar
            // collects it at the next sign-in. Do not push it again.
            Ok(_) => {
                pushed.insert(key);
            }
            Err(e) => tracing::warn!("tasks: could not push reminder {}: {e}", task.id),
        }
    }
}
