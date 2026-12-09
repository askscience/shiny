//! Host keyboard settings: the physical keyboard part of Settings → Keyboard.
//!
//! - **Layout** (and variant): which characters the keys type, an XKB layout
//!   such as `it` or `us` + `intl`. Applied with `setxkbmap`.
//! - **Key repeat**: how long a held key waits before repeating, and how many
//!   times a second it repeats. Applied with `xset r rate`.
//!
//! The choice is `~/.config/liteaura/keyboard.json` (`LITEAURA_KEYBOARD_FILE`
//! overrides it), holding only what the user touched; anything absent stays
//! as the system set it (`/etc/default/keyboard`). A background thread applies
//! it when the X server comes up and again whenever a device is plugged in,
//! because a new keyboard starts from the system layout.

use std::path::PathBuf;
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const DELAY_RANGE: (u32, u32) = (150, 1000);
pub const RATE_RANGE: (u32, u32) = (5, 60);

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct KeyboardSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub layout: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    /// Milliseconds a held key waits before it repeats.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repeat_delay: Option<u32>,
    /// Repeats per second.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repeat_rate: Option<u32>,
}

/// An XKB name: letters, digits, `_` and `-` only (it reaches a command line).
fn xkb_name(key: &str, value: &Value) -> Result<Option<String>, String> {
    match value {
        Value::Null => Ok(None),
        Value::String(s) if s.is_empty() => Ok(None),
        Value::String(s)
            if s.len() <= 32 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') =>
        {
            Ok(Some(s.clone()))
        }
        _ => Err(format!("{key}: expected an XKB name")),
    }
}

fn in_range(key: &str, value: &Value, (lo, hi): (u32, u32)) -> Result<Option<u32>, String> {
    match value {
        Value::Null => Ok(None),
        v => match v.as_u64() {
            Some(n) if (lo as u64..=hi as u64).contains(&n) => Ok(Some(n as u32)),
            _ => Err(format!("{key}: expected {lo}–{hi}")),
        },
    }
}

impl KeyboardSettings {
    /// Merge a partial request; `null` forgets an option (back to the system's).
    pub fn merge(&mut self, patch: &Value) -> Result<(), String> {
        let obj = patch.as_object().ok_or("expected an object")?;
        for (key, value) in obj {
            match key.as_str() {
                "layout" => {
                    self.layout = xkb_name(key, value)?;
                    // A variant belongs to its layout.
                    if !obj.contains_key("variant") {
                        self.variant = None;
                    }
                }
                "variant" => self.variant = xkb_name(key, value)?,
                "repeat_delay" => self.repeat_delay = in_range(key, value, DELAY_RANGE)?,
                "repeat_rate" => self.repeat_rate = in_range(key, value, RATE_RANGE)?,
                other => return Err(format!("unknown option {other}")),
            }
        }
        Ok(())
    }
}

fn settings_file() -> PathBuf {
    if let Some(p) = std::env::var_os("LITEAURA_KEYBOARD_FILE") {
        return PathBuf::from(p);
    }
    std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .unwrap_or_else(|| PathBuf::from(".config"))
        .join("liteaura")
        .join("keyboard.json")
}

fn load(path: &PathBuf) -> KeyboardSettings {
    std::fs::read_to_string(path).ok().and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default()
}

fn save(path: &PathBuf, settings: &KeyboardSettings) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(settings).unwrap_or_else(|_| "{}".into()))
        .map_err(|e| format!("could not write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("could not replace {}: {e}", path.display()))
}

/// The display to use: `$DISPLAY`, else the lowest local X socket (the server
/// is a systemd user service and rarely inherits `$DISPLAY`).
fn display_name() -> Option<String> {
    if let Some(d) = std::env::var_os("DISPLAY").filter(|d| !d.is_empty()) {
        return Some(d.to_string_lossy().into_owned());
    }
    std::fs::read_dir("/tmp/.X11-unix")
        .ok()?
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().to_string_lossy().strip_prefix('X')?.parse::<u32>().ok())
        .min()
        .map(|n| format!(":{n}"))
}

fn run(display: &str, program: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new(program)
        .arg("-display")
        .arg(display)
        .args(args)
        .output()
        .map_err(|e| format!("{program}: {e}"))?;
    if !out.status.success() {
        return Err(format!("{program}: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// `setxkbmap -query` → (layout, variant).
fn parse_query(text: &str) -> (Option<String>, Option<String>) {
    let field = |name: &str| {
        text.lines()
            .find_map(|l| l.strip_prefix(name)?.trim_start().strip_prefix(':').map(|v| v.trim().to_string()))
            .filter(|v| !v.is_empty())
    };
    (field("layout"), field("variant"))
}

/// `xset q` → (delay ms, rate per second).
fn parse_xset(text: &str) -> (Option<u32>, Option<u32>) {
    let line = text.lines().find(|l| l.contains("auto repeat delay")).unwrap_or("");
    let num_after = |label: &str| {
        line.split(label).nth(1)?.trim_start_matches(':').split_whitespace().next()?.parse().ok()
    };
    (num_after("delay:"), num_after("rate:"))
}

/// The layouts XKB knows, `(code, English name)`, by name.
fn parse_layouts(text: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut in_layouts = false;
    for line in text.lines() {
        if let Some(section) = line.strip_prefix('!') {
            in_layouts = section.trim() == "layout";
            continue;
        }
        if !in_layouts {
            continue;
        }
        let mut parts = line.split_whitespace();
        if let Some(code) = parts.next() {
            let name = parts.collect::<Vec<_>>().join(" ");
            if !name.is_empty() {
                out.push((code.to_string(), name));
            }
        }
    }
    out.sort_by(|a, b| a.1.cmp(&b.1));
    out
}

fn layouts() -> Vec<Value> {
    ["/usr/share/X11/xkb/rules/evdev.lst", "/usr/share/X11/xkb/rules/base.lst"]
        .iter()
        .find_map(|p| std::fs::read_to_string(p).ok())
        .map(|t| parse_layouts(&t))
        .unwrap_or_default()
        .into_iter()
        .map(|(code, name)| json!({ "code": code, "name": name }))
        .collect()
}

/// Apply the stored choice to the display. Options left unset are not
/// touched.
fn apply(display: &str, s: &KeyboardSettings) -> Result<(), String> {
    if let Some(layout) = &s.layout {
        let mut args = vec!["-layout", layout.as_str()];
        if let Some(v) = &s.variant {
            args.extend(["-variant", v.as_str()]);
        } else {
            args.extend(["-variant", ""]);
        }
        run(display, "setxkbmap", &args)?;
    }
    if s.repeat_delay.is_some() || s.repeat_rate.is_some() {
        // xset wants both; fill in what the display has now.
        let (cur_delay, cur_rate) = run(display, "xset", &["q"]).map(|t| parse_xset(&t)).unwrap_or((None, None));
        let delay = s.repeat_delay.or(cur_delay).unwrap_or(600).to_string();
        let rate = s.repeat_rate.or(cur_rate).unwrap_or(25).to_string();
        run(display, "xset", &["r", "rate", &delay, &rate])?;
    }
    Ok(())
}

fn status_for(path: &PathBuf) -> Value {
    let settings = load(path);
    let Some(display) = display_name() else {
        return json!({ "available": false, "reason": "no X display", "settings": settings, "layouts": layouts() });
    };
    let query = run(&display, "setxkbmap", &["-query"]);
    let (layout, variant) = match &query {
        Ok(text) => parse_query(text),
        Err(_) => (None, None),
    };
    let (delay, rate) = run(&display, "xset", &["q"]).map(|t| parse_xset(&t)).unwrap_or((None, None));
    json!({
        "available": query.is_ok(),
        "reason": query.err(),
        "settings": settings,
        "current": { "layout": layout, "variant": variant, "repeat_delay": delay, "repeat_rate": rate },
        "ranges": { "repeat_delay": [DELAY_RANGE.0, DELAY_RANGE.1], "repeat_rate": [RATE_RANGE.0, RATE_RANGE.1] },
        "layouts": layouts(),
    })
}

#[derive(Clone)]
pub struct HwKeyboardService {
    path: PathBuf,
    lock: std::sync::Arc<std::sync::Mutex<()>>,
}

impl Default for HwKeyboardService {
    fn default() -> Self {
        Self::new()
    }
}

impl HwKeyboardService {
    #[must_use]
    pub fn new() -> Self {
        Self { path: settings_file(), lock: Default::default() }
    }

    pub async fn status(&self) -> Value {
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || status_for(&path))
            .await
            .unwrap_or_else(|_| json!({ "available": false, "reason": "keyboard probe failed" }))
    }

    pub async fn update(&self, patch: Value) -> Result<Value, String> {
        let svc = self.clone();
        tokio::task::spawn_blocking(move || {
            let _guard = svc.lock.lock().unwrap_or_else(|e| e.into_inner());
            let mut settings = load(&svc.path);
            settings.merge(&patch)?;
            save(&svc.path, &settings)?;
            if let Some(display) = display_name() {
                apply(&display, &settings)?;
            }
            Ok(status_for(&svc.path))
        })
        .await
        .map_err(|e| e.to_string())?
    }

    /// Apply the stored choice once the X server is up, and again after
    /// every device hotplug, for as long as the process runs.
    pub fn start(&self) {
        let path = self.path.clone();
        let spawned = std::thread::Builder::new().name("keyboard-settings".into()).spawn(move || watch(path));
        if let Err(err) = spawned {
            tracing::warn!("keyboard: could not start the hotplug watcher: {err}");
        }
    }
}

#[cfg(target_os = "linux")]
fn watch(path: PathBuf) {
    use std::time::Duration;
    use x11rb::connection::Connection;
    use x11rb::protocol::xinput::{self, ConnectionExt as _};
    use x11rb::protocol::Event;
    use x11rb::rust_connection::RustConnection;

    let mut logged = false;
    loop {
        let connected = display_name().and_then(|name| {
            let (conn, screen) = RustConnection::connect(Some(&name)).ok()?;
            conn.xinput_xi_query_version(2, 2).ok()?.reply().ok()?;
            Some((name, conn, screen))
        });
        match connected {
            Some((name, conn, screen)) => {
                logged = false;
                let settings = load(&path);
                if settings != KeyboardSettings::default() {
                    if let Err(err) = apply(&name, &settings) {
                        tracing::warn!("keyboard: could not apply settings: {err}");
                    }
                }
                let root = conn.setup().roots[screen].root;
                let mask = xinput::EventMask { deviceid: 0, mask: vec![xinput::XIEventMask::HIERARCHY] };
                if conn.xinput_xi_select_events(root, &[mask]).is_err() || conn.flush().is_err() {
                    std::thread::sleep(Duration::from_secs(5));
                    continue;
                }
                loop {
                    match conn.wait_for_event() {
                        Ok(Event::XinputHierarchy(ev)) => {
                            let added = u32::from(xinput::HierarchyMask::SLAVE_ADDED)
                                | u32::from(xinput::HierarchyMask::DEVICE_ENABLED);
                            if u32::from(ev.flags) & added != 0 {
                                std::thread::sleep(Duration::from_millis(300));
                                let settings = load(&path);
                                if settings != KeyboardSettings::default() {
                                    let _ = apply(&name, &settings);
                                }
                            }
                        }
                        Ok(_) => {}
                        Err(_) => break,
                    }
                }
            }
            None => {
                if !logged {
                    tracing::info!("keyboard: waiting for an X display");
                    logged = true;
                }
            }
        }
        std::thread::sleep(Duration::from_secs(5));
    }
}

#[cfg(not(target_os = "linux"))]
fn watch(_path: PathBuf) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_sets_checks_and_forgets() {
        let mut s = KeyboardSettings::default();
        s.merge(&json!({ "layout": "it", "repeat_delay": 300, "repeat_rate": 40 })).unwrap();
        assert_eq!(s.layout.as_deref(), Some("it"));
        assert_eq!(s.repeat_delay, Some(300));
        s.merge(&json!({ "variant": "mac" })).unwrap();
        assert_eq!(s.variant.as_deref(), Some("mac"));
        // A new layout drops the old variant.
        s.merge(&json!({ "layout": "us" })).unwrap();
        assert_eq!(s.variant, None);
        s.merge(&json!({ "repeat_delay": null })).unwrap();
        assert_eq!(s.repeat_delay, None);
        assert!(s.merge(&json!({ "layout": "it; rm -rf /" })).is_err());
        assert!(s.merge(&json!({ "repeat_rate": 500 })).is_err());
        assert!(s.merge(&json!({ "volume": 1 })).is_err());
    }

    #[test]
    fn parses_setxkbmap_and_xset() {
        let q = "rules:      evdev\nmodel:      pc105\nlayout:     it\nvariant:    mac\n";
        assert_eq!(parse_query(q), (Some("it".into()), Some("mac".into())));
        assert_eq!(parse_query("layout:     us\n"), (Some("us".into()), None));
        let x = "Keyboard Control:\n  auto repeat:  on    key click percent:  0\n  auto repeat delay:  660    repeat rate:  25\n";
        assert_eq!(parse_xset(x), (Some(660), Some(25)));
    }

    #[test]
    fn parses_the_layout_list() {
        let lst = "! model\n  pc105  Generic\n\n! layout\n  us              English (US)\n  it              Italian\n\n! variant\n  mac  it: Italian (Macintosh)\n";
        assert_eq!(parse_layouts(lst), vec![("us".into(), "English (US)".into()), ("it".into(), "Italian".into())]);
    }
}
