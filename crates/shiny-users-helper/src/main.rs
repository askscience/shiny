//! `shiny-users-helper`: the privileged side of Settings > Users.
//!
//! Runs as **root** (socket-activated, `/run/shiny/users.sock`, mode 0660
//! root:shiny) and creates, changes and removes people's Linux accounts for
//! LiteAura's servers, which never run as root. `shiny-auth` stays
//! verify-only; this is a separate process with its own small surface.
//!
//! What it trusts and what it does not:
//!   * the caller is the uid from `SO_PEERCRED`, looked up in `/etc/passwd`;
//!     the request cannot say who is asking;
//!   * every change needs the caller's own password, checked here with PAM
//!     and rate-limited; account changes need the caller in the admin group
//!     (`sudo`), except a person's own password and full name;
//!   * only people's accounts (uid 1000..59999 with a login shell) are ever
//!     touched; never the last administrator, never the caller's own account
//!     when deleting;
//!   * names and full names are checked before they reach a command; the
//!     commands run with fixed absolute paths, an empty environment and no
//!     shell, and passwords only on `chpasswd`'s stdin;
//!   * one change at a time; a request is at most 8 KB, read within one
//!     deadline, with at most 16 connections served at once.
//!
//! `SHINY_USERS_DRY_RUN=1` reports the commands instead of running them (and
//! only then may `SHINY_USERS_ROOT` point at a fake system for tests; with
//! both, `SHINY_USERS_DEMO_PASSWORD` replaces PAM for demo servers).
//! Rules and commands: `src/ops.rs`. Protocol: `src/protocol.rs`.

mod accounts;
// Shared with shiny-auth, which uses parts the helper does not.
#[allow(dead_code)]
mod family;
mod family_ops;
mod lists;
mod trophies;
mod ops;
mod protocol;
mod rules;

#[allow(dead_code)]
#[path = "../../shiny-auth/src/pam.rs"]
mod pam;

use std::io::{self, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::io::{AsRawFd, FromRawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ops::{log, AuthError, Cmd, Env, Limiter, Runner, Verifier};
use protocol::{Request, Response};

const MAX_CONNECTIONS: usize = 16;
const MAX_LINE: usize = 8 * 1024;
const TIMEOUT: Duration = Duration::from_secs(10);

/// Runs the commands for real.
struct System;

impl Runner for System {
    fn run(&self, cmd: &Cmd) -> Result<(), String> {
        let mut child = Command::new(cmd.program)
            .args(&cmd.args)
            .env_clear()
            .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
            .env("LC_ALL", "C")
            .stdin(if cmd.stdin.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("cannot run {}: {e}", cmd.program))?;
        if let (Some(secret), Some(mut stdin)) = (cmd.stdin.as_deref(), child.stdin.take()) {
            stdin.write_all(secret.as_bytes()).map_err(|e| format!("{}: {e}", cmd.program))?;
        }
        let out = child.wait_with_output().map_err(|e| format!("{}: {e}", cmd.program))?;
        if out.status.success() {
            return Ok(());
        }
        let err = String::from_utf8_lossy(&out.stderr);
        let first = err.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
        let first: String = first.chars().take(200).map(|c| if c.is_control() { '?' } else { c }).collect();
        let program = cmd.program.rsplit('/').next().unwrap_or(cmd.program);
        Err(if first.is_empty() { format!("{program}: {}", out.status) } else { format!("{program}: {first}") })
    }
}

/// Only reports the commands.
struct DryRun;

impl Runner for DryRun {
    fn run(&self, _cmd: &Cmd) -> Result<(), String> {
        Ok(())
    }
    fn dry(&self) -> bool {
        true
    }
}

struct Pam {
    service: String,
}

/// Demo password for a dry run on fake accounts (`SHINY_USERS_ROOT`), so a
/// demo server can be unlocked without a real password. Never used otherwise.
struct DemoPassword(String);

impl Verifier for DemoPassword {
    fn verify(&self, _user: &str, password: &str) -> Result<(), AuthError> {
        if password == self.0 { Ok(()) } else { Err(AuthError::Denied) }
    }
}

impl Verifier for Pam {
    fn verify(&self, user: &str, password: &str) -> Result<(), AuthError> {
        match pam::verify(&self.service, user, password) {
            Ok(()) => Ok(()),
            Err(pam::PamError::Denied(..)) => Err(AuthError::Denied),
            Err(pam::PamError::Unavailable(m)) => Err(AuthError::Unavailable(m)),
        }
    }
}

fn env_var(key: &str) -> Option<String> {
    std::env::var(key).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn build_listener(sock: &str) -> io::Result<UnixListener> {
    if let Some(listener) = systemd_listener() {
        return Ok(listener);
    }
    let _ = std::fs::remove_file(sock);
    if let Some(parent) = std::path::Path::new(sock).parent() {
        std::fs::create_dir_all(parent).ok();
    }
    let listener = UnixListener::bind(sock)?;
    let _ = std::fs::set_permissions(sock, std::fs::Permissions::from_mode(0o660));
    Ok(listener)
}

fn systemd_listener() -> Option<UnixListener> {
    let pid: u32 = std::env::var("LISTEN_PID").ok()?.parse().ok()?;
    if pid != std::process::id() {
        return None;
    }
    let fds: i32 = std::env::var("LISTEN_FDS").ok()?.parse().ok()?;
    (fds >= 1).then(|| unsafe { UnixListener::from_raw_fd(3) })
}

fn peer_uid(stream: &UnixStream) -> Option<u32> {
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            &mut cred as *mut _ as *mut libc::c_void,
            &mut len,
        )
    };
    (rc == 0).then_some(cred.uid)
}

fn read_request(stream: &UnixStream, deadline: Instant) -> io::Result<Option<String>> {
    let mut buf = Vec::with_capacity(256);
    let mut chunk = [0u8; 512];
    let mut s = stream;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "request deadline"));
        }
        s.set_read_timeout(Some(left))?;
        let n = s.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        if let Some(i) = chunk[..n].iter().position(|&b| b == b'\n') {
            buf.extend_from_slice(&chunk[..i]);
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > MAX_LINE {
            return Ok(None);
        }
    }
    if buf.len() > MAX_LINE {
        return Ok(None);
    }
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

fn reply(stream: &UnixStream, resp: &Response) -> io::Result<()> {
    let mut s = stream;
    s.write_all(resp.to_line().as_bytes())?;
    s.flush()
}

fn serve(stream: UnixStream, env: &Env) -> io::Result<()> {
    let Some(uid) = peer_uid(&stream) else {
        return reply(&stream, &Response::error("forbidden", "cannot read the caller"));
    };
    // Deleting a large home folder can take a while: the answer may come late.
    stream.set_write_timeout(Some(TIMEOUT)).ok();
    let line = match read_request(&stream, Instant::now() + TIMEOUT)? {
        Some(line) => line,
        None => return reply(&stream, &Response::error("too_large", "request too large")),
    };
    if line.trim().is_empty() {
        return Ok(());
    }
    let req: Request = match serde_json::from_str(line.trim()) {
        Ok(req) => req,
        Err(_) => return reply(&stream, &Response::error("bad_request", "invalid JSON")),
    };
    reply(&stream, &ops::handle(uid, &req, env))
}

struct Slot(Arc<AtomicUsize>);
impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn main() {
    // The weekly timer (and a new child's account) refresh the web lists.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--refresh-lists") {
        let force = args.iter().any(|a| a == "--force");
        let root = env_var("SHINY_USERS_ROOT").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"));
        let written = lists::refresh(&root, force);
        log(format!("lists refreshed: {written} categories"));
        std::process::exit(0);
    }
    let sock = env_var("SHINY_USERS_SOCK").unwrap_or_else(|| "/run/shiny/users.sock".into());
    let dry = env_var("SHINY_USERS_DRY_RUN").is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let root = match env_var("SHINY_USERS_ROOT") {
        Some(r) if dry => PathBuf::from(r),
        Some(_) => {
            log("fatal: SHINY_USERS_ROOT is only allowed with SHINY_USERS_DRY_RUN=1");
            std::process::exit(2);
        }
        None => PathBuf::from("/"),
    };
    let fake_root = root != std::path::Path::new("/");
    let env = Arc::new(Env {
        root,
        admin_group: env_var("SHINY_USERS_ADMIN_GROUP").unwrap_or_else(|| "sudo".into()),
        runner: if dry { Box::new(DryRun) } else { Box::new(System) },
        verifier: match env_var("SHINY_USERS_DEMO_PASSWORD") {
            Some(p) if fake_root => Box::new(DemoPassword(p)),
            Some(_) => {
                log("fatal: SHINY_USERS_DEMO_PASSWORD needs SHINY_USERS_DRY_RUN=1 and SHINY_USERS_ROOT");
                std::process::exit(2);
            }
            None => Box::new(Pam {
                service: env_var("SHINY_USERS_PAM_SERVICE").unwrap_or_else(|| "shiny".into()),
            }),
        },
        limiter: Limiter::new(Duration::from_secs(60), 10),
        changes: Mutex::new(()),
        now: family::now,
    });
    if !pam::available() {
        log(format!("WARNING: PAM unavailable: {}", pam::unavailable_reason().unwrap_or_default()));
    }
    if dry {
        log(format!("dry run: commands are reported, not run (accounts read from {})", env.root.display()));
    }
    let listener = match build_listener(&sock) {
        Ok(l) => l,
        Err(e) => {
            log(format!("fatal: cannot listen on {sock}: {e}"));
            std::process::exit(1);
        }
    };
    log(format!("listening on {sock}"));

    let active = Arc::new(AtomicUsize::new(0));
    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => {
                if active.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
                    active.fetch_sub(1, Ordering::SeqCst);
                    stream.set_write_timeout(Some(Duration::from_secs(1))).ok();
                    let _ = reply(&stream, &Response::error("busy", "too many connections, retry"));
                    continue;
                }
                let slot = Slot(active.clone());
                let env = env.clone();
                let spawned = std::thread::Builder::new().spawn(move || {
                    let _slot = slot;
                    if let Err(e) = serve(stream, &env) {
                        log(format!("connection error: {e}"));
                    }
                });
                if let Err(e) = spawned {
                    log(format!("cannot start a connection thread: {e}"));
                }
            }
            Err(e) => {
                log(format!("accept failed: {e}"));
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }
}
