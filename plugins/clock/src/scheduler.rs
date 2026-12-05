//! The background loop that makes alarms and timers go off with the window
//! closed: it sleeps until the next thing is due, fires it (a `clock_rings`
//! row the top bar picks up and rings), and goes back to sleep. Routes and
//! tools call [`wake`] after a change so a new, sooner alarm is not missed.
//!
//! Each new ring is also pushed to the user's desktops at once with
//! `host::notify` (kind `alarm` or `timer`, dedupe key `ring:<id>`): the
//! top-bar module (`web/hud.js`) takes the notice and rings without waiting
//! for its next poll. On a host without push the module keeps polling.

use std::collections::HashSet;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use shiny_plugin_sdk::host::{self, Notice, NoticeKind};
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
        let mut pushed: HashSet<String> = HashSet::new();
        loop {
            let now = chrono::Local::now();
            let next = match crate::store::process_due(ctx.db(), &now) {
                Ok(next) => next,
                Err(e) => {
                    tracing::warn!("clock: scheduling failed: {e}");
                    None
                }
            };
            push_new_rings(&ctx, &mut pushed).await;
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

/// The notice for one ring, in the words the top-bar module uses.
pub fn notice_for(uid: &str, ring: &crate::store::Ring) -> Notice {
    let timer = ring.kind == "timer";
    let kind = if timer { NoticeKind::Timer } else { NoticeKind::Alarm };
    let (title, title_key) = if !ring.label.is_empty() {
        (ring.label.clone(), None)
    } else if timer {
        ("Timer".to_string(), Some("plugin.clock.ring.timer"))
    } else {
        ("Alarm".to_string(), Some("plugin.clock.ring.alarm"))
    };
    let mut notice = Notice::new(uid, kind, title)
        .sound(if ring.sound.is_empty() { "classic" } else { ring.sound.as_str() })
        .dedupe_key(format!("ring:{}", ring.id))
        .open_with(serde_json::json!({ "ring": ring.id }));
    if timer {
        notice = notice.body("Time is up").keys(title_key, Some("plugin.clock.ring.timerDone"));
    } else {
        let time = chrono::DateTime::from_timestamp_millis(ring.fired_at)
            .map(|d| d.with_timezone(&chrono::Local).format("%H:%M").to_string())
            .unwrap_or_default();
        notice = notice
            .body(format!("Alarm for {time}"))
            .keys(title_key, Some("plugin.clock.ring.alarmAt"))
            .params(serde_json::json!({ "time": time }));
    }
    notice
}

/// Push every ring that started since the last pass (once per ring).
async fn push_new_rings(ctx: &PluginCtx, pushed: &mut HashSet<String>) {
    if !host::available() {
        return;
    }
    let rings = match crate::store::ringing_all(ctx.db()) {
        Ok(rings) => rings,
        Err(e) => {
            tracing::warn!("clock: could not list rings: {e}");
            return;
        }
    };
    let live: HashSet<String> = rings.iter().map(|(_, r)| r.id.clone()).collect();
    pushed.retain(|id| live.contains(id));
    for (uid, ring) in rings {
        if pushed.contains(&ring.id) {
            continue;
        }
        match host::notify(&notice_for(&uid, &ring)).await {
            Ok(_) => {
                pushed.insert(ring.id.clone());
            }
            // Leave it for the next pass (and the top bar's own check).
            Err(e) => tracing::warn!("clock: could not push ring {}: {e}", ring.id),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ring(kind: &str, label: &str) -> crate::store::Ring {
        crate::store::Ring {
            id: "r1".into(),
            kind: kind.into(),
            ref_id: "a1".into(),
            label: label.into(),
            sound: "bell".into(),
            fired_at: 0,
            snooze_min: 10,
        }
    }

    #[test]
    fn notices_name_the_ring() {
        let n = notice_for("u1", &ring("timer", ""));
        assert_eq!(n.kind, NoticeKind::Timer);
        assert_eq!(n.title_key.as_deref(), Some("plugin.clock.ring.timer"));
        assert_eq!(n.dedupe_key.as_deref(), Some("ring:r1"));
        assert_eq!(n.sound.as_deref(), Some("bell"));
        let n = notice_for("u1", &ring("alarm", "Gym"));
        assert_eq!(n.kind, NoticeKind::Alarm);
        assert_eq!(n.title, "Gym");
        assert!(n.title_key.is_none());
        assert_eq!(n.body_key.as_deref(), Some("plugin.clock.ring.alarmAt"));
    }
}
