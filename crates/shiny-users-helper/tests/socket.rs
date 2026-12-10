//! The real binary over its socket, in dry run against a fake system: the
//! caller is whoever runs the test, made an administrator in the fake files.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::process::{Child, Command};
use std::time::{Duration, Instant};

struct Helper {
    child: Child,
    sock: std::path::PathBuf,
    _dir: tempfile::TempDir,
}

impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn start() -> Helper {
    let uid = unsafe { libc::getuid() };
    let dir = tempfile::tempdir().unwrap();
    let etc = dir.path().join("etc");
    std::fs::create_dir_all(&etc).unwrap();
    std::fs::write(
        etc.join("passwd"),
        format!("root:x:0:0:root:/root:/bin/bash\nme:x:{uid}:{uid}:Me:/home/me:/bin/bash\nother:x:{o}:{o}:Other:/home/other:/bin/bash\n", o = uid + 1),
    )
    .unwrap();
    std::fs::write(etc.join("group"), "sudo:x:27:me\nshiny:x:900:me\n").unwrap();
    let sock = dir.path().join("users.sock");
    let child = Command::new(env!("CARGO_BIN_EXE_shiny-users-helper"))
        .env("SHINY_USERS_SOCK", &sock)
        .env("SHINY_USERS_DRY_RUN", "1")
        .env("SHINY_USERS_ROOT", dir.path())
        .env_remove("LISTEN_PID")
        .spawn()
        .unwrap();
    let start = Instant::now();
    while !sock.exists() {
        assert!(start.elapsed() < Duration::from_secs(10), "the helper did not start");
        std::thread::sleep(Duration::from_millis(20));
    }
    Helper { child, sock, _dir: dir }
}

fn ask(h: &Helper, line: &str) -> serde_json::Value {
    let mut s = UnixStream::connect(&h.sock).unwrap();
    s.write_all(line.as_bytes()).unwrap();
    s.write_all(b"\n").unwrap();
    let mut out = String::new();
    BufReader::new(s).read_line(&mut out).unwrap();
    serde_json::from_str(&out).unwrap()
}

#[test]
fn answers_over_the_socket() {
    let h = start();
    let me = ask(&h, r#"{"op":"whoami"}"#);
    assert_eq!(me["data"]["name"], "me");
    assert_eq!(me["data"]["admin"], true);

    let list = ask(&h, r#"{"op":"list"}"#);
    let names: Vec<&str> = list["data"]["users"].as_array().unwrap().iter().map(|u| u["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["me", "other"]);

    assert_eq!(ask(&h, "not json")["code"], "bad_request");
    assert_eq!(ask(&h, r#"{"op":"format-disk"}"#)["code"], "unknown_op");
    assert_eq!(ask(&h, &format!(r#"{{"op":"whoami","x":"{}"}}"#, "a".repeat(9000)))["code"], "too_large");
    // Checked before any password is asked for.
    assert_eq!(ask(&h, r#"{"op":"delete","user":"me"}"#)["code"], "self");
    assert_eq!(ask(&h, r#"{"op":"create","user":"Bad Name","password":"long enough"}"#)["code"], "invalid_user");
}

#[test]
fn a_fake_system_needs_dry_run() {
    let out = Command::new(env!("CARGO_BIN_EXE_shiny-users-helper"))
        .env("SHINY_USERS_ROOT", "/tmp")
        .env_remove("SHINY_USERS_DRY_RUN")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
}
