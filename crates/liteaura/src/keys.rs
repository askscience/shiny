//! The page-view key filter's accelerators.
//!
//! A Browser page is a native web view: while it has the keyboard, the app's
//! DOM never sees a key, so Ctrl+F, Ctrl+P, the zoom keys or Print Screen would
//! all be eaten by the page. The Qt side (`LiteAuraKeyFilter` in
//! `shim/liteaura.cpp`) intercepts a small set of accelerators instead and
//! reports each one as a `shortcut` view event naming its action; the web side
//! runs the same handler a keydown in its own document would.
//!
//! This module owns the set: the defaults, the parsing of accelerator strings
//! (`"Ctrl+Shift+G"`, `"Alt+Print"`) into the canonical form the shim matches
//! (`ctrl+alt+shift+meta+key`, modifiers in that order, key names lowercase),
//! and the DOM `key` / `code` a forwarded shortcut carries so the web side can
//! replay it as an ordinary key event. The web UI may replace the set with the
//! `setShortcuts` view op, for a future plugin shortcut registry.

use serde_json::{json, Value};

/// One accelerator: modifiers plus a canonical key name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Accelerator {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub meta: bool,
    pub key: String,
}

impl Accelerator {
    /// Parse `"Ctrl+Shift+G"`, `"ctrl+plus"`, `"Alt+Print"`. Modifier and key
    /// names are case-insensitive; a lone `+` key is written `Plus` (or as a
    /// trailing `+`, as in `"Ctrl++"`). `None` for an empty or modifier-only
    /// string.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        let text = text.trim();
        if text.is_empty() {
            return None;
        }
        // "Ctrl++" ends in the plus key itself: take it before splitting.
        let (body, trailing_plus) = match text.strip_suffix("++") {
            Some(rest) => (rest, true),
            None if text == "+" => ("", true),
            None => (text, false),
        };
        let mut accel = Self {
            ctrl: false,
            alt: false,
            shift: false,
            meta: false,
            key: String::new(),
        };
        let mut parts: Vec<&str> = body.split('+').map(str::trim).filter(|p| !p.is_empty()).collect();
        if trailing_plus {
            parts.push("plus");
        }
        let (last, mods) = parts.split_last()?;
        for part in mods {
            match part.to_ascii_lowercase().as_str() {
                "ctrl" | "control" => accel.ctrl = true,
                "alt" | "option" => accel.alt = true,
                "shift" => accel.shift = true,
                "meta" | "cmd" | "command" | "super" | "win" => accel.meta = true,
                _ => return None,
            }
        }
        accel.key = canonical_key(last)?;
        Some(accel)
    }

    /// `ctrl+alt+shift+meta+key`, only the modifiers that are held.
    #[must_use]
    pub fn canonical(&self) -> String {
        let mut out = String::new();
        for (held, name) in [
            (self.ctrl, "ctrl"),
            (self.alt, "alt"),
            (self.shift, "shift"),
            (self.meta, "meta"),
        ] {
            if held {
                out.push_str(name);
                out.push('+');
            }
        }
        out.push_str(&self.key);
        out
    }

    /// The DOM `key` and `code` this accelerator's key reports, so the web
    /// side can replay it to the listeners a real keydown would reach.
    #[must_use]
    pub fn dom_key(&self) -> (String, String) {
        let key = self.key.as_str();
        let pair = |k: &str, c: &str| (k.to_string(), c.to_string());
        if key.len() == 1 {
            let ch = key.chars().next().unwrap_or(' ');
            if ch.is_ascii_lowercase() {
                let shown = if self.shift { ch.to_ascii_uppercase() } else { ch };
                return (shown.to_string(), format!("Key{}", ch.to_ascii_uppercase()));
            }
            if ch.is_ascii_digit() {
                return (key.to_string(), format!("Digit{ch}"));
            }
        }
        if let Some(n) = key.strip_prefix('f').filter(|n| n.parse::<u8>().is_ok()) {
            return (format!("F{n}"), format!("F{n}"));
        }
        match key {
            "plus" => pair("+", "Equal"),
            "equal" => pair("=", "Equal"),
            "minus" => pair(if self.shift { "_" } else { "-" }, "Minus"),
            "escape" => pair("Escape", "Escape"),
            "print" => pair("PrintScreen", "PrintScreen"),
            "enter" => pair("Enter", "Enter"),
            "tab" => pair("Tab", "Tab"),
            "space" => pair(" ", "Space"),
            "backspace" => pair("Backspace", "Backspace"),
            "delete" => pair("Delete", "Delete"),
            "home" => pair("Home", "Home"),
            "end" => pair("End", "End"),
            "pageup" => pair("PageUp", "PageUp"),
            "pagedown" => pair("PageDown", "PageDown"),
            "left" => pair("ArrowLeft", "ArrowLeft"),
            "right" => pair("ArrowRight", "ArrowRight"),
            "up" => pair("ArrowUp", "ArrowUp"),
            "down" => pair("ArrowDown", "ArrowDown"),
            other => pair(other, ""),
        }
    }
}

/// A key name in the shim's vocabulary, or `None` for a modifier / nothing.
fn canonical_key(name: &str) -> Option<String> {
    let lower = name.trim().to_ascii_lowercase();
    let key = match lower.as_str() {
        "" | "ctrl" | "control" | "alt" | "option" | "shift" | "meta" | "cmd" | "command"
        | "super" | "win" => return None,
        "+" | "plus" | "add" => "plus",
        "=" | "equal" | "equals" => "equal",
        "-" | "minus" | "_" | "subtract" => "minus",
        "esc" | "escape" => "escape",
        "print" | "printscreen" | "prtsc" | "prtscn" | "sysreq" => "print",
        "return" | "enter" => "enter",
        " " | "space" => "space",
        "del" | "delete" => "delete",
        "pgup" | "pageup" => "pageup",
        "pgdn" | "pagedown" => "pagedown",
        "arrowleft" | "left" => "left",
        "arrowright" | "right" => "right",
        "arrowup" | "up" => "up",
        "arrowdown" | "down" => "down",
        other => other,
    };
    Some(key.to_string())
}

/// When a binding applies beyond its keys.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum When {
    /// Whenever a page view has the keyboard.
    Always,
    /// Only while that page has a find in progress (Escape closes the find
    /// bar; otherwise it belongs to the page).
    Finding,
}

/// One accelerator and the action it is reported as.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Binding {
    pub accel: Accelerator,
    pub action: String,
    pub when: When,
}

impl Binding {
    fn new(keys: &str, action: &str, when: When) -> Self {
        Self {
            accel: Accelerator::parse(keys).expect("default accelerators parse"),
            action: action.to_string(),
            when,
        }
    }

    /// One `{keys, action, when?}` object from the web UI.
    fn from_value(value: &Value) -> Option<Self> {
        let accel = Accelerator::parse(value.get("keys")?.as_str()?)?;
        let action = value.get("action")?.as_str()?.trim();
        if action.is_empty() {
            return None;
        }
        let when = match value.get("when").and_then(Value::as_str) {
            Some("finding") => When::Finding,
            _ => When::Always,
        };
        Some(Self {
            accel,
            action: action.to_string(),
            when,
        })
    }
}

/// The set a page view intercepts until the web UI says otherwise: the
/// Browser's find / zoom / print keys and the Screenshot plugin's Print Screen
/// keys. Layout variants are listed separately (the plus key is shifted on a
/// US layout, plain on an Italian one).
#[must_use]
pub fn default_bindings() -> Vec<Binding> {
    use When::{Always, Finding};
    vec![
        Binding::new("Ctrl+F", "find", Always),
        Binding::new("Ctrl+G", "find-next", Always),
        Binding::new("Ctrl+Shift+G", "find-previous", Always),
        Binding::new("Escape", "find-close", Finding),
        Binding::new("Ctrl+Plus", "zoom-in", Always),
        Binding::new("Ctrl+Shift+Plus", "zoom-in", Always),
        Binding::new("Ctrl+Equal", "zoom-in", Always),
        Binding::new("Ctrl+Shift+Equal", "zoom-in", Always),
        Binding::new("Ctrl+Minus", "zoom-out", Always),
        Binding::new("Ctrl+Shift+Minus", "zoom-out", Always),
        Binding::new("Ctrl+0", "zoom-reset", Always),
        Binding::new("Ctrl+P", "print", Always),
        Binding::new("Print", "screenshot-full", Always),
        Binding::new("Shift+Print", "screenshot-region", Always),
        Binding::new("Alt+Print", "screenshot-window", Always),
    ]
}

/// The bindings a `setShortcuts` op carries. A missing or non-array list
/// restores the defaults; entries that do not parse are skipped.
#[must_use]
pub fn bindings_from_op(value: &Value) -> Vec<Binding> {
    match value.get("shortcuts").and_then(Value::as_array) {
        Some(list) => list.iter().filter_map(Binding::from_value).collect(),
        None => default_bindings(),
    }
}

/// The JSON the shim takes: `[{keys, action, when}]`, keys canonical.
#[must_use]
pub fn bindings_json(bindings: &[Binding]) -> String {
    let list: Vec<Value> = bindings
        .iter()
        .map(|b| {
            json!({
                "keys": b.accel.canonical(),
                "action": b.action,
                "when": match b.when {
                    When::Always => "always",
                    When::Finding => "finding",
                },
            })
        })
        .collect();
    Value::Array(list).to_string()
}

/// Shape a `shortcut` view event from the shim's `{action, keys, repeat}`
/// payload: the action, whether the key is auto-repeating, and the key as the
/// DOM would report it.
#[must_use]
pub fn shortcut_event(id: &str, payload: &str) -> Value {
    let parsed = serde_json::from_str::<Value>(payload).unwrap_or(Value::Null);
    let action = parsed.get("action").and_then(Value::as_str).unwrap_or_default();
    let keys = parsed.get("keys").and_then(Value::as_str).unwrap_or_default();
    let repeat = parsed.get("repeat").and_then(Value::as_bool).unwrap_or(false);
    let mut event = json!({
        "id": id,
        "type": "shortcut",
        "action": action,
        "keys": keys,
        "repeat": repeat,
    });
    if let Some(accel) = Accelerator::parse(keys) {
        let (key, code) = accel.dom_key();
        event["key"] = json!(key);
        event["code"] = json!(code);
        event["ctrlKey"] = json!(accel.ctrl);
        event["altKey"] = json!(accel.alt);
        event["shiftKey"] = json!(accel.shift);
        event["metaKey"] = json!(accel.meta);
    }
    event
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_modifiers_in_any_order_and_case() {
        let a = Accelerator::parse("shift+CTRL+g").unwrap();
        assert_eq!(a.canonical(), "ctrl+shift+g");
        assert_eq!(Accelerator::parse("Alt+Print").unwrap().canonical(), "alt+print");
        assert_eq!(Accelerator::parse("Cmd+F").unwrap().canonical(), "meta+f");
    }

    #[test]
    fn plus_minus_and_aliases_are_canonical() {
        assert_eq!(Accelerator::parse("Ctrl++").unwrap().canonical(), "ctrl+plus");
        assert_eq!(Accelerator::parse("Ctrl+Plus").unwrap().canonical(), "ctrl+plus");
        assert_eq!(Accelerator::parse("Ctrl+=").unwrap().canonical(), "ctrl+equal");
        assert_eq!(Accelerator::parse("Ctrl+-").unwrap().canonical(), "ctrl+minus");
        assert_eq!(Accelerator::parse("Esc").unwrap().canonical(), "escape");
        assert_eq!(Accelerator::parse("PrintScreen").unwrap().canonical(), "print");
        assert_eq!(Accelerator::parse("+").unwrap().canonical(), "plus");
    }

    #[test]
    fn rejects_empty_and_modifier_only() {
        assert!(Accelerator::parse("").is_none());
        assert!(Accelerator::parse("Ctrl").is_none());
        assert!(Accelerator::parse("Ctrl+Shift").is_none());
        assert!(Accelerator::parse("Hyper+F").is_none());
    }

    #[test]
    fn dom_keys_match_what_the_web_side_checks() {
        let f = Accelerator::parse("Ctrl+F").unwrap().dom_key();
        assert_eq!(f, ("f".into(), "KeyF".into()));
        let g = Accelerator::parse("Ctrl+Shift+G").unwrap().dom_key();
        assert_eq!(g, ("G".into(), "KeyG".into()));
        assert_eq!(Accelerator::parse("Ctrl+0").unwrap().dom_key().1, "Digit0");
        assert_eq!(Accelerator::parse("Ctrl+Plus").unwrap().dom_key().0, "+");
        assert_eq!(Accelerator::parse("Shift+Print").unwrap().dom_key().0, "PrintScreen");
        assert_eq!(Accelerator::parse("F5").unwrap().dom_key(), ("F5".into(), "F5".into()));
    }

    #[test]
    fn defaults_cover_find_zoom_print_and_screenshots() {
        let defaults = default_bindings();
        let has = |keys: &str, action: &str| {
            defaults
                .iter()
                .any(|b| b.accel.canonical() == keys && b.action == action)
        };
        assert!(has("ctrl+f", "find"));
        assert!(has("ctrl+g", "find-next"));
        assert!(has("ctrl+shift+g", "find-previous"));
        assert!(has("ctrl+plus", "zoom-in"));
        assert!(has("ctrl+minus", "zoom-out"));
        assert!(has("ctrl+0", "zoom-reset"));
        assert!(has("ctrl+p", "print"));
        assert!(has("print", "screenshot-full"));
        assert!(has("shift+print", "screenshot-region"));
        assert!(has("alt+print", "screenshot-window"));
        let escape = defaults.iter().find(|b| b.accel.key == "escape").unwrap();
        assert_eq!(escape.when, When::Finding);
    }

    #[test]
    fn a_set_shortcuts_op_replaces_or_restores() {
        let op: Value = serde_json::from_str(
            r#"{"op":"setShortcuts","shortcuts":[{"keys":"Ctrl+K","action":"palette"},{"keys":"Escape","action":"close","when":"finding"},{"keys":"","action":"bad"},{"keys":"Ctrl+J"}]}"#,
        )
        .unwrap();
        let list = bindings_from_op(&op);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].accel.canonical(), "ctrl+k");
        assert_eq!(list[1].when, When::Finding);
        let reset: Value = serde_json::from_str(r#"{"op":"setShortcuts"}"#).unwrap();
        assert_eq!(bindings_from_op(&reset), default_bindings());
        let empty: Value = serde_json::from_str(r#"{"op":"setShortcuts","shortcuts":[]}"#).unwrap();
        assert!(bindings_from_op(&empty).is_empty());
    }

    #[test]
    fn the_shim_json_carries_canonical_keys() {
        let json = bindings_json(&[Binding::new("Shift+Ctrl+G", "find-previous", When::Always)]);
        let value: Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value[0]["keys"], "ctrl+shift+g");
        assert_eq!(value[0]["action"], "find-previous");
        assert_eq!(value[0]["when"], "always");
    }

    #[test]
    fn a_shortcut_event_carries_the_dom_key() {
        let event = shortcut_event("t1", r#"{"action":"screenshot-region","keys":"shift+print"}"#);
        assert_eq!(event["type"], "shortcut");
        assert_eq!(event["id"], "t1");
        assert_eq!(event["action"], "screenshot-region");
        assert_eq!(event["key"], "PrintScreen");
        assert_eq!(event["shiftKey"], true);
        assert_eq!(event["ctrlKey"], false);
        assert_eq!(event["repeat"], false);
        let held = shortcut_event("t1", r#"{"action":"zoom-in","keys":"ctrl+plus","repeat":true}"#);
        assert_eq!(held["repeat"], true);
    }
}
