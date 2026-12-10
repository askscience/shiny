//! The wire protocol between a LiteAura server and `shiny-users-helper`.
//!
//! One request per connection: a single JSON line in, a single JSON line out,
//! over a local Unix socket. Passwords travel only in requests and are never
//! echoed, logged or put on a command line.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A request from a LiteAura server.
#[derive(Default, Deserialize)]
pub struct Request {
    /// `whoami`, `list`, `check` (the caller's password), `create`, `set-password`, `set-admin`, `set-name`,
    /// `delete`, `ping`, or the family ops `family-get`, `family-set`,
    /// `family-allow`, `family-revoke`, `family-tick`, `family-usage`, and the
    /// trophy ops `family-trophies`, `family-event`, `family-share`,
    /// `family-seen`, `family-give`, `family-give-again`, `family-take-back`.
    #[serde(default)]
    pub op: String,
    /// The caller's own password: every change is confirmed with it.
    #[serde(default)]
    pub auth: Option<String>,
    /// The account the op is about.
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub full_name: Option<String>,
    /// The new password (`create`, `set-password`).
    #[serde(default)]
    pub password: Option<String>,
    /// `create`: make an administrator; `set-admin`: the new state.
    #[serde(default)]
    pub admin: Option<bool>,
    /// `delete`: also delete the home folder and everything in it.
    #[serde(default)]
    pub remove_home: Option<bool>,
    /// `create`: `standard` (default), `admin` or `child`.
    #[serde(default)]
    pub kind: Option<String>,
    /// `create` a child: month and year of birth, `YYYY-MM`.
    #[serde(default)]
    pub born: Option<String>,
    /// `create` a child: ISO 3166-1 alpha-2 country.
    #[serde(default)]
    pub country: Option<String>,
    /// `family-set`: the whole rules object.
    #[serde(default)]
    pub rules: Option<Value>,
    /// `family-tick`: the plugin in front.
    #[serde(default)]
    pub app: Option<String>,
    /// `family-allow` / `family-revoke`: what (`site`, `app`, `social`,
    /// `minutes`, `bedtime`) and which (`value`).
    #[serde(default)]
    pub what: Option<String>,
    #[serde(default)]
    pub value: Option<String>,
    /// `family-allow`: `hour`, `today` or `always`.
    #[serde(default)]
    pub duration: Option<String>,
    /// `family-event`: the event (`value` carries its value).
    #[serde(default)]
    pub event: Option<String>,
    /// `family-give`: the picture and the message (`value` is the name).
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    /// `family-give-again` / `family-take-back`: the parent's trophy.
    #[serde(default)]
    pub id: Option<u32>,
    /// `family-share`: the child lets the parent see its trophies.
    #[serde(default)]
    pub share: Option<bool>,
}

// Hand-written so a request can never be printed with its passwords.
impl std::fmt::Debug for Request {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Request")
            .field("op", &self.op)
            .field("user", &self.user)
            .field("full_name", &self.full_name)
            .field("admin", &self.admin)
            .field("remove_home", &self.remove_home)
            .field("kind", &self.kind)
            .field("born", &self.born)
            .field("country", &self.country)
            .field("app", &self.app)
            .field("what", &self.what)
            .field("value", &self.value)
            .field("duration", &self.duration)
            .field("event", &self.event)
            .field("icon", &self.icon)
            .field("id", &self.id)
            .field("share", &self.share)
            .finish_non_exhaustive()
    }
}

/// The answer. Never carries a password back.
#[derive(Debug, Serialize, PartialEq)]
pub struct Response {
    pub ok: bool,
    /// `success`, or why not: `forbidden`, `denied` (wrong password),
    /// `rate_limited`, `invalid_user`, `invalid_name`, `invalid_password`,
    /// `exists`, `not_found`, `last_admin`, `self`, `failed`, `unavailable`,
    /// `bad_request`, `unknown_op`, `too_large`, `busy`, `not_child`,
    /// `invalid_birth`, `invalid_rules`.
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl Response {
    pub fn ok(data: Option<Value>) -> Self {
        Self { ok: true, code: "success".into(), message: None, data }
    }

    pub fn error(code: &str, message: impl Into<String>) -> Self {
        Self { ok: false, code: code.into(), message: Some(message.into()), data: None }
    }

    pub fn to_line(&self) -> String {
        let mut line = serde_json::to_string(self).unwrap_or_else(|_| {
            r#"{"ok":false,"code":"failed","message":"encode failed"}"#.to_string()
        });
        line.push('\n');
        line
    }
}
