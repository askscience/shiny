//! Sessions for remote screens (Tailscale Serve/Funnel, Iroh, the LAN).
//!
//! The account's durable token (`travelers.auth_token`) is the machine's own:
//! the kiosk gets it at start and keeps it. A remote browser used to receive
//! the same token at login and keep it for a year, so after one sign-in the
//! link opened the desktop with no password. Now a remote sign-in gets a
//! session of its own, kept here in memory only: it ends after
//! [`IDLE_SECS`] without use, when the server restarts, or at sign-out, and
//! the page keeps it only for the tab (`sessionStorage`). A remote request
//! is accepted with such a session and nothing else.

use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use sha2::{Digest, Sha256};

/// A remote session unused this long ends.
pub const IDLE_SECS: u64 = 8 * 3600;
/// Sessions kept at most; the oldest go first.
const MAX: usize = 64;

struct Entry {
    traveler_id: String,
    last: Instant,
}

#[derive(Default)]
pub struct RemoteSessions {
    map: Mutex<HashMap<String, Entry>>,
}

fn key(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

impl RemoteSessions {
    /// A new session for `traveler_id`: the token to hand to the page.
    pub fn open(&self, traveler_id: &str) -> String {
        let token = format!("r-{}", uuid::Uuid::new_v4());
        let mut map = self.map.lock();
        Self::prune(&mut map);
        if map.len() >= MAX {
            if let Some(oldest) = map.iter().min_by_key(|(_, e)| e.last).map(|(k, _)| k.clone()) {
                map.remove(&oldest);
            }
        }
        map.insert(key(&token), Entry { traveler_id: traveler_id.to_string(), last: Instant::now() });
        token
    }

    /// The account a live session belongs to (and the session is used now).
    pub fn check(&self, token: &str) -> Option<String> {
        let mut map = self.map.lock();
        let k = key(token);
        let entry = map.get_mut(&k)?;
        if entry.last.elapsed() > Duration::from_secs(IDLE_SECS) {
            map.remove(&k);
            return None;
        }
        entry.last = Instant::now();
        Some(entry.traveler_id.clone())
    }

    pub fn close(&self, token: &str) {
        self.map.lock().remove(&key(token));
    }

    /// Every remote session of an account (its password changed, it signed out everywhere).
    pub fn close_all(&self, traveler_id: &str) {
        self.map.lock().retain(|_, e| e.traveler_id != traveler_id);
    }

    fn prune(map: &mut HashMap<String, Entry>) {
        map.retain(|_, e| e.last.elapsed() <= Duration::from_secs(IDLE_SECS));
    }
}

pub fn global() -> &'static RemoteSessions {
    static S: OnceLock<RemoteSessions> = OnceLock::new();
    S.get_or_init(RemoteSessions::default)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_remote_session_opens_checks_and_closes() {
        let s = RemoteSessions::default();
        let token = s.open("anna");
        assert_eq!(s.check(&token).as_deref(), Some("anna"));
        assert_eq!(s.check("r-made-up"), None);
        s.close(&token);
        assert_eq!(s.check(&token), None);
        let a = s.open("anna");
        let b = s.open("luca");
        s.close_all("anna");
        assert_eq!(s.check(&a), None);
        assert_eq!(s.check(&b).as_deref(), Some("luca"));
    }
}
