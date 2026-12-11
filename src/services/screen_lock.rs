//! The lock screen, held by the server.
//!
//! The lock screen used to live only in the page: reloading the page (by
//! hand, or because the app reloaded itself) brought the desktop back without
//! the password. The server now remembers that a screen is locked and, while
//! a lock that asks for the password is on, answers every API request from
//! that screen with `423 locked` except the few the lock screen itself needs.
//!
//! Each screen locks on its own: the machine's own (a loopback request that
//! did not come through a tunnel, the kiosk) and each remote session
//! (`auth::remote_sessions`, one per browser tab on Tailscale, Iroh, the LAN).
//! The computer locking itself after a while does not lock out someone using
//! it from a phone, and the other way round. The kiosk's key is fixed, so a
//! lock survives the shell relaunching itself for an update with a fresh
//! session token.
//!
//! The state is kept in a small file under the runtime directory, so a
//! restarted server keeps the screen locked too; a reboot ends the session
//! anyway.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::OnceLock;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

/// One locked screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Lock {
    /// When it locked (seconds since the epoch).
    pub since: i64,
    /// Unlocking asks for the account password.
    pub password: bool,
}

/// Which screen a request comes from: `local`, or a remote session's key.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Screen(String);

impl Screen {
    pub fn local() -> Self {
        Screen("local".into())
    }

    /// A remote screen, named by its session token (hashed, never stored).
    pub fn remote(token: &str) -> Self {
        use sha2::{Digest, Sha256};
        Screen(format!("r:{}", &hex::encode(Sha256::digest(token.as_bytes()))[..24]))
    }
}

pub struct ScreenLock {
    path: Option<PathBuf>,
    locks: Mutex<HashMap<Screen, Lock>>,
}

impl ScreenLock {
    pub fn new(path: Option<PathBuf>) -> Self {
        let locks = path
            .as_ref()
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|b| serde_json::from_slice::<HashMap<Screen, Lock>>(&b).ok())
            .unwrap_or_default()
            .into_iter()
            // Remote sessions live in memory, so their locks end with them.
            .filter(|(screen, _)| *screen == Screen::local())
            .collect();
        Self { path, locks: Mutex::new(locks) }
    }

    pub fn get(&self, screen: &Screen) -> Option<Lock> {
        self.locks.lock().get(screen).copied()
    }

    pub fn lock(&self, screen: &Screen, password: bool, now: i64) -> Lock {
        let mut locks = self.locks.lock();
        // Locking again never weakens a lock that asks for the password.
        let lock = match locks.get(screen) {
            Some(old) => Lock { since: old.since, password: old.password || password },
            None => Lock { since: now, password },
        };
        locks.insert(screen.clone(), lock);
        self.save(&locks);
        lock
    }

    pub fn unlock(&self, screen: &Screen) {
        let mut locks = self.locks.lock();
        if locks.remove(screen).is_some() {
            self.save(&locks);
        }
    }

    /// Requests from this screen are refused (a lock that asks for the password).
    pub fn blocks(&self, screen: &Screen) -> bool {
        self.get(screen).is_some_and(|l| l.password)
    }

    fn save(&self, locks: &HashMap<Screen, Lock>) {
        let Some(path) = &self.path else { return };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if locks.is_empty() {
            let _ = std::fs::remove_file(path);
            return;
        }
        if let Ok(body) = serde_json::to_vec(locks) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, body).is_ok() {
                let _ = std::fs::rename(&tmp, path);
            }
        }
    }
}

/// Where the lock is kept: the user's runtime directory.
fn default_path() -> Option<PathBuf> {
    let dir = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from)?;
    Some(dir.join("shiny").join("screen-lock.json"))
}

pub fn global() -> &'static ScreenLock {
    static LOCK: OnceLock<ScreenLock> = OnceLock::new();
    LOCK.get_or_init(|| ScreenLock::new(default_path()))
}

/// API calls a locked screen may still make: the lock itself, who is signed
/// in (read only, for the name and picture on the lock screen), the version
/// and signing out. Everything else answers `423 locked`.
pub fn allowed_while_locked(method: &str, path: &str) -> bool {
    if !path.starts_with("/api/") || path == "/api/screen-lock" || path.starts_with("/api/screen-lock/") {
        return true;
    }
    match method {
        "GET" | "HEAD" => matches!(path, "/api/travelers/me" | "/api/system/version"),
        "POST" => path == "/api/auth/logout",
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lock_survives_a_restart_and_each_screen_locks_alone() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("shiny/screen-lock.json");
        let s = ScreenLock::new(Some(path.clone()));
        s.lock(&Screen::local(), true, 100);
        assert!(s.blocks(&Screen::local()));
        assert!(!s.blocks(&Screen::remote("r-1")), "the phone is not locked by the computer");
        // A second lock without the password does not weaken the first.
        s.lock(&Screen::local(), false, 200);
        assert_eq!(s.get(&Screen::local()), Some(Lock { since: 100, password: true }));

        let again = ScreenLock::new(Some(path.clone()));
        assert!(again.blocks(&Screen::local()), "a restarted server keeps the screen locked");
        again.unlock(&Screen::local());
        assert!(!path.exists(), "nothing left once unlocked");
        assert!(!ScreenLock::new(Some(path)).blocks(&Screen::local()));
    }

    #[test]
    fn a_lock_without_the_password_blocks_nothing() {
        let s = ScreenLock::new(None);
        s.lock(&Screen::remote("r-1"), false, 1);
        assert!(s.get(&Screen::remote("r-1")).is_some());
        assert!(!s.blocks(&Screen::remote("r-1")));
    }

    #[test]
    fn what_a_locked_screen_may_call() {
        assert!(allowed_while_locked("GET", "/api/screen-lock"));
        assert!(allowed_while_locked("POST", "/api/screen-lock/unlock"));
        assert!(allowed_while_locked("GET", "/api/travelers/me"));
        assert!(!allowed_while_locked("PUT", "/api/travelers/me"));
        assert!(allowed_while_locked("POST", "/api/auth/logout"));
        assert!(allowed_while_locked("GET", "/js/app.js"));
        assert!(!allowed_while_locked("GET", "/api/files/list"));
        assert!(!allowed_while_locked("POST", "/api/auth/verify-password"), "the unlock route checks it");
        assert!(!allowed_while_locked("GET", "/api/screen-lockout"));
        assert!(!allowed_while_locked("POST", "/api/agent"));
    }
}
