//! Birthday announcements pushed from the process.
//!
//! On a host with push (`host::notify`), a loop on the plugin's runtime
//! announces each of today's birthdays from [`ANNOUNCE_HOUR`] local time on:
//! it claims the birthday for the year (so it is announced once, by whoever
//! claims first), pushes a `reminder` notice to the user's desktops, and
//! releases the claim when no desktop was open to show it. The top-bar
//! module (`web/hud.js`) then announces it at the next sign-in through
//! `POST /api/contacts/birthdays/due`, as it always did.
//!
//! The process may still idle-stop (`main.rs`): before it does, the host asks
//! it when to start again (`host::wake_at`), and this loop always names the
//! next announcement time, so a stopped process is started for it.
//!
//! On an older host there is nothing to push to: the loop does not start and
//! the top-bar module polls as before.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Datelike, Local, NaiveDate, TimeZone, Timelike};
use serde_json::{json, Value as Json};
use shiny_plugin_sdk::db::Db;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::host::{self, Notice, NoticeKind};
use shiny_plugin_sdk::services::PluginCtx;

use crate::store;

/// Birthdays are announced from this local hour on, not at midnight.
pub const ANNOUNCE_HOUR: u32 = 8;
/// Look again this often during the day (a birthday added today, a clock
/// change), while the process is up.
const RECHECK: Duration = Duration::from_secs(30 * 60);

static STARTED: AtomicBool = AtomicBool::new(false);

/// Start the loop once per process (from `on_load`).
pub fn start(ctx: Arc<PluginCtx>) {
    if !host::available() || STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    shiny_plugin_sdk::rt::spawn(async move {
        loop {
            let now = Local::now();
            if now.hour() >= ANNOUNCE_HOUR {
                announce(ctx.db(), now.date_naive()).await;
            }
            let next = next_announcement(now);
            host::wake_at(Some(next.timestamp_millis()));
            let wait = (next - now).to_std().unwrap_or(Duration::from_secs(60));
            tokio::time::sleep(wait.min(RECHECK).max(Duration::from_secs(1))).await;
        }
    });
}

/// The first `ANNOUNCE_HOUR`:00 strictly after `now`.
pub fn next_announcement<Tz: TimeZone>(now: DateTime<Tz>) -> DateTime<Tz> {
    let tz = now.timezone();
    let mut day = now.date_naive();
    for _ in 0..3 {
        if let Some(at) = day
            .and_hms_opt(ANNOUNCE_HOUR, 0, 0)
            .and_then(|t| tz.from_local_datetime(&t).earliest())
        {
            if at > now {
                return at;
            }
        }
        day = day.succ_opt().unwrap_or(day);
    }
    now + chrono::Duration::hours(24)
}

/// The notice for one birthday row (`birthdays::list`'s shape).
pub fn notice_for(user: &str, row: &Json, year: i32) -> Notice {
    let name = row["name"].as_str().unwrap_or_default().to_string();
    let id = row["contact_id"].as_str().unwrap_or_default();
    let notice = Notice::new(user, NoticeKind::Reminder, "Birthday today")
        .dedupe_key(format!("birthday:{id}:{year}"))
        .open_with(json!({ "contact_id": id }));
    match row["age"].as_i64() {
        Some(age) => notice
            .body(format!("{name} turns {age}"))
            .keys(Some("plugin.contacts.notify.birthdayTitle"), Some("plugin.contacts.notify.birthdayAge"))
            .params(json!({ "name": name }))
            .count(age),
        None => notice
            .body(format!("It is {name}'s birthday"))
            .keys(Some("plugin.contacts.notify.birthdayTitle"), Some("plugin.contacts.notify.birthdayBody"))
            .params(json!({ "name": name })),
    }
}

/// Today's birthdays to announce for `user`: claimed for the year, so each
/// is returned once (reminders off: none).
fn claim_today(db: &Db, user: &str, today: NaiveDate) -> Result<Vec<Json>, AppError> {
    crate::ops::due_birthdays(db, user, today)
}

async fn announce(db: &Db, today: NaiveDate) {
    let users = match store::users_with_birthdays(db) {
        Ok(users) => users,
        Err(e) => {
            tracing::warn!("contacts: could not list birthdays: {e}");
            return;
        }
    };
    let year = today.year();
    for user in users {
        let due = match claim_today(db, &user, today) {
            Ok(due) => due,
            Err(e) => {
                tracing::warn!("contacts: birthday check failed: {e}");
                continue;
            }
        };
        for row in due {
            let reached = match host::notify(&notice_for(&user, &row, year)).await {
                Ok(receipt) => receipt.delivered > 0,
                Err(e) => {
                    tracing::warn!("contacts: could not push a birthday: {e}");
                    false
                }
            };
            if !reached {
                let id = row["contact_id"].as_str().unwrap_or_default();
                if let Err(e) = store::release_birthday(db, &user, id, &year.to_string()) {
                    tracing::warn!("contacts: could not release a birthday: {e}");
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn next_announcement_is_the_coming_morning() {
        let at = |h, m| Local.with_ymd_and_hms(2026, 12, 5, h, m, 0).unwrap();
        assert_eq!(next_announcement(at(7, 59)), at(8, 0));
        let next = next_announcement(at(8, 0));
        assert_eq!(next.date_naive(), NaiveDate::from_ymd_opt(2026, 12, 6).unwrap());
        assert_eq!(next.hour(), ANNOUNCE_HOUR);
    }

    #[test]
    fn notices_carry_age_and_key() {
        let row = json!({ "contact_id": "c1", "name": "Anna", "age": 37 });
        let n = notice_for("u", &row, 2026);
        assert_eq!(n.count, Some(37));
        assert_eq!(n.body_key.as_deref(), Some("plugin.contacts.notify.birthdayAge"));
        assert_eq!(n.dedupe_key.as_deref(), Some("birthday:c1:2026"));
        let n = notice_for("u", &json!({ "contact_id": "c2", "name": "Bo", "age": null }), 2026);
        assert_eq!(n.body_key.as_deref(), Some("plugin.contacts.notify.birthdayBody"));
        assert_eq!(n.action.unwrap().args["contact_id"], "c2");
    }

    #[test]
    fn a_released_claim_is_announced_again() {
        let db = store::testdb::open("announce");
        crate::ops::create(&db, "u", &json!({ "name": "Anna", "birthday": "--12-05" })).unwrap();
        let today = NaiveDate::from_ymd_opt(2026, 12, 5).unwrap();
        assert_eq!(store::users_with_birthdays(&db).unwrap(), vec!["u".to_string()]);
        let due = claim_today(&db, "u", today).unwrap();
        assert_eq!(due.len(), 1);
        assert!(claim_today(&db, "u", today).unwrap().is_empty());
        let id = due[0]["contact_id"].as_str().unwrap();
        store::release_birthday(&db, "u", id, "2026").unwrap();
        assert_eq!(claim_today(&db, "u", today).unwrap().len(), 1);
    }
}
