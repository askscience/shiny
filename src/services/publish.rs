//! Change-gated publishing for the host-panel services.

use std::sync::Mutex;

use serde::Serialize;

/// Publish a snapshot only when its serialized form changed.
///
/// The panel readers poll on an interval; this is what keeps idle SSE clients
/// from being woken for nothing. A top-level `updated_at` is left out of the
/// comparison: every snapshot stamps the time it was read, so with it no two
/// snapshots ever compared equal and Bluetooth pushed an event every 3 s.
pub(crate) fn publish_if_changed<T, F>(last_json: &Mutex<String>, status: T, publish: F)
where
    T: Serialize,
    F: FnOnce(T),
{
    let json = comparable_json(&status);
    {
        let mut last = last_json.lock().unwrap_or_else(|e| e.into_inner());
        if *last == json {
            return;
        }
        *last = json;
    }
    publish(status);
}

/// The snapshot as compared: its JSON without the top-level `updated_at`.
fn comparable_json<T: Serialize>(status: &T) -> String {
    match serde_json::to_value(status) {
        Ok(serde_json::Value::Object(mut map)) => {
            map.remove("updated_at");
            serde_json::Value::Object(map).to_string()
        }
        Ok(other) => other.to_string(),
        Err(_) => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Serialize)]
    struct Snap {
        on: bool,
        updated_at: String,
    }

    #[test]
    fn a_new_timestamp_alone_is_not_a_change() {
        let last = Mutex::new(String::new());
        let mut sent = 0;
        publish_if_changed(&last, Snap { on: true, updated_at: "1".into() }, |_| sent += 1);
        publish_if_changed(&last, Snap { on: true, updated_at: "2".into() }, |_| sent += 1);
        assert_eq!(sent, 1);
        publish_if_changed(&last, Snap { on: false, updated_at: "3".into() }, |_| sent += 1);
        assert_eq!(sent, 2);
    }
}
