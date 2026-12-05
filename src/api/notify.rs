//! `POST /api/notify`: a push channel from plugins to the user's desktops.
//!
//! A process plugin used to have no way to draw on the desktop: an alarm it
//! fired waited in its database until the plugin's top-bar module polled for
//! it. Now the plugin posts a notice here and the server relays it at once to
//! every open desktop of that user, as a `notify` event on the combined
//! `/api/events` stream (`web/js/pluginNotify.js` shows it).
//!
//! Who may post:
//! - a **plugin process**, with the token the server gave that process start
//!   (`x-shiny-plugin-token`, from `SHINY_HOST_TOKEN`), from the machine
//!   itself. The plugin's name comes from the token, never from the payload,
//!   so one plugin cannot speak as another; it names the target account.
//! - a **signed-in user** (their usual credentials), for their own desktops
//!   only. The payload names an installed plugin as the source.
//!
//! Every notice is checked (kinds, lengths, the size of the action's args)
//! and rate-limited per source: a burst of [`BURST`], then one every
//! [`REFILL`].

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::Event;
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures::stream::BoxStream;
use futures::StreamExt;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};
use shiny_plugin_protocol as proto;
use tokio::sync::broadcast;

use crate::api::AppState;

/// Largest request body accepted.
pub const MAX_BODY: usize = 16 * 1024;
const MAX_TITLE: usize = 200;
const MAX_BODY_TEXT: usize = 1000;
const MAX_KEY: usize = 200;
const MAX_SOUND: usize = 32;
const MAX_ARGS: usize = 4 * 1024;
/// Notices one source may send at once before the rate applies.
pub const BURST: f64 = 20.0;
/// One more notice is allowed every this long.
pub const REFILL: Duration = Duration::from_secs(3);
const KINDS: &[&str] = &["alarm", "timer", "reminder", "info"];

/// The capability the page checks (`/api/system/version` lists it).
pub const CAPABILITY: &str = "plugin-notify";

// ─────────────────────────────────────────────────────────────
// Plugin host tokens
// ─────────────────────────────────────────────────────────────

static TOKENS: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);

/// A fresh host-call token for one start of `plugin`'s process.
pub fn issue_token(plugin: &str) -> String {
    let token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    TOKENS.lock().insert(token.clone(), plugin.to_string());
    token
}

/// Forget a token (its process ended or the plugin was removed).
pub fn revoke_token(token: &str) {
    TOKENS.lock().remove(token);
}

/// The plugin a token was issued to.
pub fn plugin_for_token(presented: &str) -> Option<String> {
    let tokens = TOKENS.lock();
    tokens
        .iter()
        .find(|(token, _)| crate::auth::constant_time_eq(token.as_bytes(), presented.as_bytes()))
        .map(|(_, plugin)| plugin.clone())
}

// ─────────────────────────────────────────────────────────────
// The relay
// ─────────────────────────────────────────────────────────────

#[derive(Clone)]
struct Delivery {
    user_id: String,
    payload: Arc<Value>,
}

static HUB: LazyLock<broadcast::Sender<Delivery>> = LazyLock::new(|| broadcast::channel(64).0);
static LISTENERS: LazyLock<Mutex<HashMap<String, usize>>> = LazyLock::new(Default::default);

/// Counts one open `notify` stream for a user while alive.
struct Listening(String);

impl Listening {
    fn new(user_id: &str) -> Self {
        *LISTENERS.lock().entry(user_id.to_string()).or_default() += 1;
        Self(user_id.to_string())
    }
}

impl Drop for Listening {
    fn drop(&mut self) {
        let mut listeners = LISTENERS.lock();
        if let Some(n) = listeners.get_mut(&self.0) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                listeners.remove(&self.0);
            }
        }
    }
}

/// How many desktops of `user_id` are listening right now.
pub fn listeners(user_id: &str) -> usize {
    LISTENERS.lock().get(user_id).copied().unwrap_or(0)
}

/// Relay a checked notice to `user_id`'s desktops; how many it reached.
pub fn deliver(user_id: &str, payload: Value) -> usize {
    let reached = listeners(user_id);
    if reached > 0 {
        let _ = HUB.send(Delivery {
            user_id: user_id.to_string(),
            payload: Arc::new(payload),
        });
    }
    reached
}

/// The `notify` topic of `/api/events` for one signed-in user.
pub fn events_for(user_id: String) -> BoxStream<'static, Event> {
    let guard = Arc::new(Listening::new(&user_id));
    tokio_stream::wrappers::BroadcastStream::new(HUB.subscribe())
        .filter_map(move |message| {
            let user_id = user_id.clone();
            let _guard = guard.clone();
            async move {
                let delivery = message.ok()?;
                (delivery.user_id == user_id).then(|| {
                    Event::default()
                        .event("notify")
                        .data(serde_json::to_string(&*delivery.payload).unwrap_or_default())
                })
            }
        })
        .boxed()
}

// ─────────────────────────────────────────────────────────────
// Rate limit
// ─────────────────────────────────────────────────────────────

static BUCKETS: LazyLock<Mutex<HashMap<String, (f64, Instant)>>> = LazyLock::new(Default::default);

/// Take one notice from `source`'s allowance; `false` when it is spent.
fn allow(source: &str) -> bool {
    let now = Instant::now();
    let mut buckets = BUCKETS.lock();
    let (tokens, at) = buckets.entry(source.to_string()).or_insert((BURST, now));
    let refilled = now.duration_since(*at).as_secs_f64() / REFILL.as_secs_f64();
    *tokens = (*tokens + refilled).min(BURST);
    *at = now;
    if *tokens >= 1.0 {
        *tokens -= 1.0;
        true
    } else {
        false
    }
}

// ─────────────────────────────────────────────────────────────
// The route
// ─────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct Incoming {
    #[serde(default)]
    plugin: Option<String>,
    #[serde(default)]
    user_id: Option<String>,
    kind: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    title_key: Option<String>,
    #[serde(default)]
    body_key: Option<String>,
    #[serde(default)]
    params: Option<Value>,
    #[serde(default)]
    count: Option<i64>,
    #[serde(default)]
    sound: Option<String>,
    #[serde(default)]
    action: Option<IncomingAction>,
    #[serde(default)]
    dedupe_key: Option<String>,
}

#[derive(Deserialize)]
struct IncomingAction {
    #[serde(default)]
    args: Value,
}

fn reply(status: StatusCode, error: &str) -> Response {
    (status, Json(json!({ "success": false, "data": null, "error": error }))).into_response()
}

fn too_long(field: &str, value: &str, max: usize) -> Option<String> {
    (value.chars().count() > max).then(|| format!("{field} is longer than {max} characters"))
}

/// Check a notice and build the payload the desktops get.
fn checked(plugin: &str, incoming: Incoming) -> Result<Value, String> {
    if !KINDS.contains(&incoming.kind.as_str()) {
        return Err(format!("kind must be one of {}", KINDS.join(", ")));
    }
    let title = incoming.title.trim().to_string();
    if title.is_empty() && incoming.title_key.is_none() {
        return Err("a title is required".into());
    }
    let mut problems = vec![
        too_long("title", &title, MAX_TITLE),
        too_long("body", &incoming.body, MAX_BODY_TEXT),
    ];
    let key_prefix = format!("plugin.{plugin}.");
    for (field, key) in [("title_key", &incoming.title_key), ("body_key", &incoming.body_key), ("dedupe_key", &incoming.dedupe_key)] {
        if let Some(key) = key {
            problems.push(too_long(field, key, MAX_KEY));
            if field != "dedupe_key" && !key.starts_with(&key_prefix) {
                problems.push(Some(format!("{field} must start with {key_prefix}")));
            }
        }
    }
    if let Some(sound) = &incoming.sound {
        problems.push(too_long("sound", sound, MAX_SOUND));
        if !sound.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            problems.push(Some("sound must be a plain id".into()));
        }
    }
    let params_len = incoming.params.as_ref().map(|p| p.to_string().len()).unwrap_or(0);
    if params_len > MAX_ARGS || incoming.params.as_ref().is_some_and(|p| !p.is_object()) {
        problems.push(Some(format!("params must be an object under {MAX_ARGS} bytes")));
    }
    let args = incoming.action.map(|a| a.args);
    if args.as_ref().is_some_and(|a| a.to_string().len() > MAX_ARGS) {
        problems.push(Some(format!("action args are larger than {MAX_ARGS} bytes")));
    }
    if let Some(problem) = problems.into_iter().flatten().next() {
        return Err(problem);
    }
    Ok(json!({
        "id": uuid::Uuid::new_v4().to_string(),
        "plugin": plugin,
        "kind": incoming.kind,
        "title": title,
        "body": incoming.body,
        "title_key": incoming.title_key,
        "body_key": incoming.body_key,
        "params": incoming.params,
        "count": incoming.count,
        "sound": incoming.sound,
        "action": args.map(|args| json!({ "args": args })),
        "dedupe_key": incoming.dedupe_key,
        "at": chrono::Utc::now().timestamp_millis(),
    }))
}

fn is_local(request: &Request) -> bool {
    request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .is_some_and(|c| crate::api::remote::is_local(&c.0, request.headers()))
}

/// POST /api/notify
pub async fn notify(State(state): State<AppState>, request: Request) -> Response {
    let local = is_local(&request);
    let headers: HeaderMap = request.headers().clone();
    let bytes: Bytes = match axum::body::to_bytes(request.into_body(), MAX_BODY).await {
        Ok(bytes) => bytes,
        Err(_) => return reply(StatusCode::PAYLOAD_TOO_LARGE, "notification too large"),
    };

    // Who is speaking, and to whom.
    let presented = headers
        .get(proto::HOST_TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty());
    let mut incoming: Incoming = match serde_json::from_slice(&bytes) {
        Ok(incoming) => incoming,
        Err(error) => return reply(StatusCode::BAD_REQUEST, &format!("unreadable notification: {error}")),
    };
    let (plugin, user_id, source) = if let Some(presented) = presented {
        let Some(plugin) = plugin_for_token(presented).filter(|_| local) else {
            return reply(StatusCode::UNAUTHORIZED, "unknown plugin token");
        };
        // The token names the plugin: whatever the payload claims is ignored.
        let Some(user_id) = incoming.user_id.take().filter(|u| !u.trim().is_empty()) else {
            return reply(StatusCode::BAD_REQUEST, "user_id is required");
        };
        let source = format!("plugin:{plugin}");
        (plugin, user_id, source)
    } else {
        let traveler = match crate::auth::resolve_traveler(&state, &headers, local).await {
            Ok(Some(traveler)) => traveler,
            Ok(None) => return reply(StatusCode::UNAUTHORIZED, "sign in or use a plugin token"),
            Err(status) => return reply(status, "could not check the credentials"),
        };
        let Some(plugin) = incoming.plugin.take().filter(|p| state.plugins.is_installed(p)) else {
            return reply(StatusCode::BAD_REQUEST, "plugin must name an installed plugin");
        };
        if incoming.user_id.as_deref().is_some_and(|u| u != traveler.id) {
            return reply(StatusCode::FORBIDDEN, "a user can only notify their own desktops");
        }
        let source = format!("user:{}", traveler.id);
        (plugin, traveler.id, source)
    };

    let payload = match checked(&plugin, incoming) {
        Ok(payload) => payload,
        Err(problem) => return reply(StatusCode::BAD_REQUEST, &problem),
    };
    if !allow(&source) {
        return reply(StatusCode::TOO_MANY_REQUESTS, "too many notifications; try again shortly");
    }
    let delivered = deliver(&user_id, payload);
    Json(json!({ "success": true, "data": { "delivered": delivered }, "error": null })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn incoming(v: Value) -> Incoming {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn checks_kind_lengths_and_key_prefix() {
        assert!(checked("clock", incoming(json!({"kind": "alarm", "title": "Up"}))).is_ok());
        assert!(checked("clock", incoming(json!({"kind": "shout", "title": "Up"}))).is_err());
        assert!(checked("clock", incoming(json!({"kind": "info"}))).is_err());
        let long = "x".repeat(MAX_TITLE + 1);
        assert!(checked("clock", incoming(json!({"kind": "info", "title": long}))).is_err());
        assert!(checked("clock", incoming(json!({"kind": "info", "title_key": "plugin.mail.x"}))).is_err());
        assert!(checked("clock", incoming(json!({"kind": "info", "title_key": "plugin.clock.x"}))).is_ok());
        assert!(checked("clock", incoming(json!({"kind": "info", "title": "a", "sound": "../x"}))).is_err());
        let big = "y".repeat(MAX_ARGS + 1);
        assert!(checked("clock", incoming(json!({"kind": "info", "title": "a", "action": {"args": {"b": big}}}))).is_err());
    }

    #[test]
    fn payload_carries_the_given_plugin_name() {
        let v = checked("tasks", incoming(json!({"kind": "reminder", "title": "x", "plugin": "clock"}))).unwrap();
        assert_eq!(v["plugin"], "tasks");
    }

    #[test]
    fn rate_limit_allows_a_burst_then_stops() {
        let source = format!("test:{}", uuid::Uuid::new_v4());
        for _ in 0..BURST as usize {
            assert!(allow(&source));
        }
        assert!(!allow(&source));
    }

    #[test]
    fn tokens_name_their_plugin_until_revoked() {
        let token = issue_token("clock-test");
        assert_eq!(plugin_for_token(&token).as_deref(), Some("clock-test"));
        assert!(plugin_for_token("nope").is_none());
        revoke_token(&token);
        assert!(plugin_for_token(&token).is_none());
    }
}
