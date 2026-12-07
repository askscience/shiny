//! Calls a process plugin makes to its host.
//!
//! The host starts every plugin process with the loopback URL of its HTTP API
//! and a token of its own ([`shiny_plugin_protocol::HOST_URL_ENV`],
//! [`shiny_plugin_protocol::HOST_TOKEN_ENV`]). The token names the plugin on
//! the host side, so a plugin can only ever speak as itself.
//!
//! - [`notify`]: show a notification on the user's desktops now (an alarm, a
//!   timer, a reminder), pushed over the desktop's live event stream instead
//!   of waiting for the window or the top bar to poll.
//! - [`keep_awake`] and [`wake_at`]: what the plugin tells the host before an
//!   idle stop (see `process::Options::idle_stop`): stay up while something is
//!   about to fire, or be started again at a given time.
//!
//! A library plugin, a test, or a process started by a host that predates
//! these calls has no URL and token: [`available`] is `false` and [`notify`]
//! returns an error, so callers keep their older path (a top-bar poll).

use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use shiny_plugin_protocol as proto;

use crate::errors::AppError;

/// What kind of event a notification announces. Alarms and timers ring on
/// the desktop (a sound until dismissed); reminders chime once; info is
/// silent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NoticeKind {
    Alarm,
    Timer,
    Reminder,
    Info,
}

/// One push notification for one user. Build it with [`Notice::new`] and the
/// chained setters, then send it with [`notify`].
///
/// `title`/`body` are the plain text shown when the desktop has no
/// translation; `title_key`/`body_key` (catalogue keys under
/// `plugin.<name>.`) with `params` and `count` let the desktop show it in the
/// user's language from the plugin's own `web/i18n` catalogue.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Notice {
    /// The account the notification is for (only its desktops show it).
    pub user_id: String,
    pub kind: NoticeKind,
    pub title: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    /// Plural count for `body_key` (the desktop's `tp()`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<i64>,
    /// A sound id (`classic`, `chime`, `digital`, `gentle`, `bell`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound: Option<String>,
    /// Clicking the notification opens the plugin's window with these args.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<NoticeAction>,
    /// Desktops show one notification per key (a resend is dropped).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dedupe_key: Option<String>,
}

/// Open the sending plugin's window, handing it `args`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NoticeAction {
    #[serde(default)]
    pub args: Value,
}

impl Notice {
    pub fn new(user_id: impl Into<String>, kind: NoticeKind, title: impl Into<String>) -> Self {
        Self {
            user_id: user_id.into(),
            kind,
            title: title.into(),
            body: String::new(),
            title_key: None,
            body_key: None,
            params: None,
            count: None,
            sound: None,
            action: None,
            dedupe_key: None,
        }
    }

    pub fn body(mut self, body: impl Into<String>) -> Self {
        self.body = body.into();
        self
    }

    /// Catalogue keys for the title and the body (either may be `None`).
    pub fn keys(mut self, title_key: Option<&str>, body_key: Option<&str>) -> Self {
        self.title_key = title_key.map(str::to_string);
        self.body_key = body_key.map(str::to_string);
        self
    }

    pub fn params(mut self, params: Value) -> Self {
        self.params = Some(params);
        self
    }

    pub fn count(mut self, count: i64) -> Self {
        self.count = Some(count);
        self
    }

    pub fn sound(mut self, sound: impl Into<String>) -> Self {
        self.sound = Some(sound.into());
        self
    }

    pub fn open_with(mut self, args: Value) -> Self {
        self.action = Some(NoticeAction { args });
        self
    }

    pub fn dedupe_key(mut self, key: impl Into<String>) -> Self {
        self.dedupe_key = Some(key.into());
        self
    }
}

/// The host's answer to [`notify`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Receipt {
    /// How many open desktops of that user the notification was sent to.
    /// `0`: none is open right now; keep the event for later if it matters.
    #[serde(default)]
    pub delivered: usize,
}

/// The host's loopback URL and this process's token, when host calls work.
pub(crate) fn host_call_target() -> Option<(String, String)> {
    host()
}

fn host() -> Option<(String, String)> {
    let url = std::env::var(proto::HOST_URL_ENV).ok().filter(|v| !v.is_empty())?;
    let token = std::env::var(proto::HOST_TOKEN_ENV).ok().filter(|v| !v.is_empty())?;
    Some((url.trim_end_matches('/').to_string(), token))
}

/// Can this process call its host (a process plugin under a host that
/// supports host calls)?
pub fn available() -> bool {
    host().is_some()
}

/// Push `notice` to the user's open desktops.
///
/// Errors: no host to call ([`available`] is false), a refused notice
/// (`BadRequest`: too long, unknown kind), too many notices (the host allows
/// a burst of 20 and then one every three seconds per plugin), or the host
/// being unreachable.
pub async fn notify(notice: &Notice) -> Result<Receipt, AppError> {
    let Some((url, token)) = host() else {
        return Err(AppError::Internal("host calls are not available".into()));
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .no_proxy()
        .build()
        .map_err(|e| AppError::Internal(e.to_string()))?;
    let response = client
        .post(format!("{url}/api/notify"))
        .header(proto::HOST_TOKEN_HEADER, token)
        .json(notice)
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("host unreachable: {e}")))?;
    let status = response.status();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        let message = body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("notification refused")
            .to_string();
        return Err(if status.is_client_error() {
            AppError::BadRequest(format!("{status}: {message}"))
        } else {
            AppError::Internal(format!("{status}: {message}"))
        });
    }
    Ok(serde_json::from_value(body.get("data").cloned().unwrap_or(Value::Null)).unwrap_or_default())
}

static KEEP_AWAKE: AtomicBool = AtomicBool::new(false);
static WAKE_AT: AtomicI64 = AtomicI64::new(i64::MIN);

/// While `true`, the host does not stop this process for idleness (a timer
/// is about to fire). Only matters for a plugin with an `idle_stop`.
pub fn keep_awake(on: bool) {
    KEEP_AWAKE.store(on, Ordering::SeqCst);
}

/// When the host stops this process for idleness, it starts it again at
/// `at_ms` (Unix milliseconds) and runs `on_load`; `None` clears it.
pub fn wake_at(at_ms: Option<i64>) {
    WAKE_AT.store(at_ms.unwrap_or(i64::MIN), Ordering::SeqCst);
}

/// The answer to the host's idle question (`process` serves it).
pub(crate) fn idle_reply() -> proto::IdleReply {
    let wake = WAKE_AT.load(Ordering::SeqCst);
    proto::IdleReply {
        keep: KEEP_AWAKE.load(Ordering::SeqCst),
        wake_at_ms: (wake != i64::MIN).then_some(wake),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notice_serializes_only_what_is_set() {
        let n = Notice::new("u1", NoticeKind::Alarm, "Wake up").sound("bell").dedupe_key("ring:1");
        let v = serde_json::to_value(&n).unwrap();
        assert_eq!(v["kind"], "alarm");
        assert_eq!(v["sound"], "bell");
        assert!(v.get("body").is_none() && v.get("action").is_none());
        let v = serde_json::to_value(Notice::new("u", NoticeKind::Info, "x").open_with(serde_json::json!({"id": 1}))).unwrap();
        assert_eq!(v["action"]["args"]["id"], 1);
    }

    #[test]
    fn idle_reply_follows_the_switches() {
        keep_awake(true);
        wake_at(Some(42));
        let r = idle_reply();
        assert!(r.keep);
        assert_eq!(r.wake_at_ms, Some(42));
        keep_awake(false);
        wake_at(None);
        let r = idle_reply();
        assert!(!r.keep && r.wake_at_ms.is_none());
    }
}
