//! The operations: who may do what, and the commands that do it.
//!
//! Everything here is decided from the caller's uid (from `SO_PEERCRED`) and
//! the account files; nothing the server says about the caller is trusted.
//! Commands are run by a [`Runner`] and passwords checked by a [`Verifier`],
//! so the tests drive the real logic with fakes.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::json;

use crate::accounts::{Account, Db};
use crate::family;
use crate::family_ops;
use crate::protocol::{Request, Response};
use crate::rules;

/// One command to run. `stdin` holds secrets and is never printed.
pub struct Cmd {
    pub program: &'static str,
    pub args: Vec<String>,
    pub stdin: Option<String>,
    /// A failure is logged and ignored (stopping a session that is not there).
    pub best_effort: bool,
}

impl Cmd {
    pub(crate) fn new(program: &'static str, args: &[&str]) -> Self {
        Self { program, args: args.iter().map(|a| a.to_string()).collect(), stdin: None, best_effort: false }
    }

    /// The command line, for logs and dry runs; stdin is never included.
    pub fn describe(&self) -> String {
        let mut s = self.program.to_string();
        for a in &self.args {
            s.push(' ');
            if a.is_empty() || a.contains(' ') {
                s.push_str(&format!("'{a}'"));
            } else {
                s.push_str(a);
            }
        }
        if self.stdin.is_some() {
            s.push_str(" < (secret)");
        }
        s
    }
}

pub trait Runner: Send + Sync {
    /// Run `cmd`; `Err` carries a short reason (never the stdin).
    fn run(&self, cmd: &Cmd) -> Result<(), String>;
    /// True when commands are only reported.
    fn dry(&self) -> bool {
        false
    }
}

pub enum AuthError {
    Denied,
    Unavailable(String),
}

pub trait Verifier: Send + Sync {
    fn verify(&self, user: &str, password: &str) -> Result<(), AuthError>;
}

pub const ADDUSER: &str = "/usr/sbin/adduser";
pub const DELUSER: &str = "/usr/sbin/deluser";
pub const USERMOD: &str = "/usr/sbin/usermod";
pub const GPASSWD: &str = "/usr/bin/gpasswd";
pub const CHPASSWD: &str = "/usr/sbin/chpasswd";
pub const LOGINCTL: &str = "/usr/bin/loginctl";
pub const SYSTEMCTL: &str = "/usr/bin/systemctl";
pub const RM: &str = "/usr/bin/rm";

/// Groups a new person joins when they exist: LiteAura's own (sign in),
/// printers and scanners, sound, screen, Bluetooth, removable drives and
/// networks. The same list as `EXTRA_GROUPS` in the live image's
/// `adduser.conf`, applied here too so it holds on any system.
pub const PERSON_GROUPS: &[&str] =
    &["shiny", "lpadmin", "scanner", "audio", "video", "bluetooth", "plugdev", "netdev"];
/// Groups a child does not get: no printer administration, no network changes.
pub const CHILD_WITHOUT: &[&str] = &["lpadmin", "netdev"];

pub struct Env {
    /// `/` in production; a fake system in tests.
    pub root: PathBuf,
    pub admin_group: String,
    pub runner: Box<dyn Runner>,
    pub verifier: Box<dyn Verifier>,
    pub limiter: Limiter,
    /// One change at a time: two creates must not race for a name.
    pub changes: Mutex<()>,
    /// Unix seconds now (a fixed clock in tests).
    pub now: fn() -> i64,
}

/// Bounds how often one caller may try a password.
pub struct Limiter {
    tries: Mutex<std::collections::HashMap<u32, Vec<Instant>>>,
    window: Duration,
    max: usize,
}

impl Limiter {
    pub fn new(window: Duration, max: usize) -> Self {
        Self { tries: Mutex::new(Default::default()), window, max }
    }

    fn allow(&self, uid: u32) -> bool {
        let now = Instant::now();
        let mut map = self.tries.lock().unwrap_or_else(|e| e.into_inner());
        let times = map.entry(uid).or_default();
        times.retain(|t| now.duration_since(*t) < self.window);
        if times.len() >= self.max {
            return false;
        }
        times.push(now);
        true
    }
}

pub fn log(message: impl AsRef<str>) {
    eprintln!("[shiny-users] {}", message.as_ref());
}

/// A caller-supplied string made safe for the log.
pub(crate) fn shown(s: &str) -> String {
    s.chars().take(64).map(|c| if c.is_control() { '?' } else { c }).collect()
}

pub(crate) struct Caller {
    pub uid: u32,
    /// `None` for root, which has no person's account.
    pub account: Option<Account>,
    pub admin: bool,
}

impl Caller {
    pub fn name(&self) -> &str {
        self.account.as_ref().map(|a| a.name.as_str()).unwrap_or("root")
    }
}

fn who(uid: u32, db: &Db, env: &Env) -> Option<Caller> {
    if uid == 0 {
        return Some(Caller { uid, account: None, admin: true });
    }
    let account = db.account_by_uid(uid)?.clone();
    let admin = account.is_human() && db.in_group(&account, &env.admin_group);
    Some(Caller { uid, account: Some(account), admin })
}

/// Check the caller's own password. Root is not asked.
pub(crate) fn confirm(caller: &Caller, req: &Request, env: &Env) -> Result<(), Response> {
    if caller.uid == 0 {
        return Ok(());
    }
    let password = req.auth.as_deref().unwrap_or("");
    if password.is_empty() {
        return Err(Response::error("denied", "your password is needed"));
    }
    if password.len() > 1024 {
        return Err(Response::error("denied", "wrong password"));
    }
    if !env.limiter.allow(caller.uid) {
        log(format!("rate limited: uid {}", caller.uid));
        return Err(Response::error("rate_limited", "too many attempts, wait a minute"));
    }
    match env.verifier.verify(caller.name(), password) {
        Ok(()) => Ok(()),
        Err(AuthError::Denied) => {
            log(format!("wrong password from {}", shown(caller.name())));
            Err(Response::error("denied", "wrong password"))
        }
        Err(AuthError::Unavailable(why)) => Err(Response::error("unavailable", why)),
    }
}

/// The person's account an op is about: it must exist and be a person's.
pub(crate) fn target<'a>(req: &Request, db: &'a Db) -> Result<&'a Account, Response> {
    let name = req.user.as_deref().unwrap_or("").trim();
    if !rules::plausible_name(name) {
        return Err(Response::error("invalid_user", "missing or invalid account name"));
    }
    match db.account(name) {
        Some(a) if a.is_human() => Ok(a),
        Some(_) => Err(Response::error("forbidden", "system accounts cannot be changed here")),
        None => Err(Response::error("not_found", "no such account")),
    }
}

pub(crate) fn run_all(cmds: &[Cmd], env: &Env) -> Result<Vec<String>, (usize, String)> {
    let mut done = Vec::new();
    for (i, cmd) in cmds.iter().enumerate() {
        log(format!("{}{}", if env.runner.dry() { "dry run: " } else { "run: " }, cmd.describe()));
        match env.runner.run(cmd) {
            Ok(()) => done.push(cmd.describe()),
            Err(e) if cmd.best_effort => log(format!("ignored: {e}")),
            Err(e) => return Err((i, e)),
        }
    }
    Ok(done)
}

pub(crate) fn finished(done: Vec<String>, env: &Env, data: serde_json::Value) -> Response {
    let mut data = data;
    if env.runner.dry() {
        data["dry_run"] = json!(done);
    }
    Response::ok(Some(data))
}

pub fn handle(uid: u32, req: &Request, env: &Env) -> Response {
    if req.op == "ping" {
        return Response::ok(None);
    }
    let db = match Db::read(&env.root) {
        Ok(db) => db,
        Err(e) => return Response::error("unavailable", format!("cannot read the accounts: {e}")),
    };
    let Some(caller) = who(uid, &db, env) else {
        return Response::error("forbidden", "unknown caller");
    };
    match req.op.as_str() {
        "whoami" => Response::ok(Some(json!({
            "name": caller.name(),
            "uid": caller.uid,
            "admin": caller.admin,
            "child": caller.account.as_ref().is_some_and(|a| family::read_rules(&env.root, &a.name).is_some()),
        }))),
        "list" => {
            if !caller.admin {
                return Response::error("forbidden", "only administrators can see the accounts");
            }
            let users: Vec<serde_json::Value> = db
                .list(&env.admin_group)
                .into_iter()
                .map(|u| {
                    let kind = if family::read_rules(&env.root, &u.name).is_some() {
                        "child"
                    } else if u.admin {
                        "admin"
                    } else {
                        "standard"
                    };
                    let mut v = json!(u);
                    v["kind"] = json!(kind);
                    v
                })
                .collect();
            Response::ok(Some(json!({ "users": users })))
        }
        "family-get" => family_ops::get(&caller, req, &db, env),
        "family-usage" => family_ops::usage(&caller, req, &db, env),
        "family-tick" => {
            let _one = env.changes.lock().unwrap_or_else(|e| e.into_inner());
            family_ops::tick(&caller, req, env)
        }
        "family-trophies" => family_ops::trophies_get(&caller, req, &db, env),
        "family-event" | "family-share" | "family-seen" => {
            let _one = env.changes.lock().unwrap_or_else(|e| e.into_inner());
            if req.op == "family-event" {
                family_ops::trophies_event(&caller, req, env)
            } else {
                family_ops::trophies_own(&caller, req, env)
            }
        }
        "family-give" | "family-give-again" | "family-take-back" => {
            let _one = env.changes.lock().unwrap_or_else(|e| e.into_inner());
            family_ops::trophies_give(&caller, req, &db, env)
        }
        "family-set" | "family-allow" | "family-revoke" => {
            let _one = env.changes.lock().unwrap_or_else(|e| e.into_inner());
            match req.op.as_str() {
                "family-set" => family_ops::set(&caller, req, &db, env),
                "family-allow" => family_ops::allow(&caller, req, &db, env),
                _ => family_ops::revoke(&caller, req, &db, env),
            }
        }
        // The padlock in Settings > Users: an administrator's password,
        // checked once when they unlock (each change checks it again).
        "check" => {
            if !caller.admin {
                return Response::error("forbidden", "only an administrator can do this");
            }
            match confirm(&caller, req, env) {
                Ok(()) => Response::ok(None),
                Err(r) => r,
            }
        }
        "create" | "set-password" | "set-admin" | "set-name" | "delete" => {
            let _one = env.changes.lock().unwrap_or_else(|e| e.into_inner());
            // Read again under the lock: another change may just have landed.
            let db = match Db::read(&env.root) {
                Ok(db) => db,
                Err(e) => return Response::error("unavailable", format!("cannot read the accounts: {e}")),
            };
            match req.op.as_str() {
                "create" => create(&caller, req, &db, env),
                "set-password" => set_password(&caller, req, &db, env),
                "set-admin" => set_admin(&caller, req, &db, env),
                "set-name" => set_name(&caller, req, &db, env),
                _ => delete(&caller, req, &db, env),
            }
        }
        "" => Response::error("bad_request", "missing op"),
        other => Response::error("unknown_op", format!("unknown op `{}`", shown(other))),
    }
}

pub(crate) fn admin_only(caller: &Caller) -> Result<(), Response> {
    if caller.admin {
        Ok(())
    } else {
        Err(Response::error("forbidden", "only an administrator can do this"))
    }
}

fn create(caller: &Caller, req: &Request, db: &Db, env: &Env) -> Response {
    if let Err(r) = admin_only(caller) {
        return r;
    }
    let name = req.user.as_deref().unwrap_or("").trim();
    if let Err(why) = rules::username(name) {
        return Response::error("invalid_user", why);
    }
    if db.account(name).is_some() || db.group(name).is_some() {
        return Response::error("exists", "this name is already taken");
    }
    let full = req.full_name.as_deref().unwrap_or("").trim();
    if let Err(why) = rules::full_name(full) {
        return Response::error("invalid_name", why);
    }
    let password = req.password.as_deref().unwrap_or("");
    if let Err(why) = rules::password(password) {
        return Response::error("invalid_password", why);
    }
    let kind = req.kind.as_deref().unwrap_or(if req.admin == Some(true) { "admin" } else { "standard" });
    let child_rules = match kind {
        "standard" | "admin" => None,
        "child" => match family_ops::first_rules(req, (env.now)()) {
            Ok(r) => Some(r),
            Err(r) => return r,
        },
        _ => return Response::error("bad_request", "the kind is standard, admin or child"),
    };
    if let Err(r) = confirm(caller, req, env) {
        return r;
    }

    let child = child_rules.is_some();
    let mut groups: Vec<&str> = PERSON_GROUPS
        .iter()
        .copied()
        .filter(|g| db.group(g).is_some())
        .filter(|g| !(child && CHILD_WITHOUT.contains(g)))
        .collect();
    let admin = !child && (kind == "admin" || req.admin.unwrap_or(false));
    if admin && db.group(&env.admin_group).is_some() {
        groups.push(&env.admin_group);
    }
    let mut cmds = vec![
        Cmd::new(ADDUSER, &["--quiet", "--disabled-password", "--comment", full, name]),
        Cmd { stdin: Some(format!("{name}:{password}\n")), ..Cmd::new(CHPASSWD, &[]) },
    ];
    if !groups.is_empty() {
        cmds.push(Cmd::new(USERMOD, &["--append", "--groups", &groups.join(","), name]));
    }
    match run_all(&cmds, env) {
        Ok(done) => {
            if let Some(rules) = &child_rules {
                if let Err(e) = family_ops::write_rules(env, name, rules) {
                    let undo = [Cmd::new(DELUSER, &["--quiet", "--remove-home", name])];
                    let _ = run_all(&undo, env);
                    return Response::error("failed", format!("could not save the family rules, nothing was kept: {e}"));
                }
                // The first child: get the web lists now, not at the next weekly run.
                if !env.runner.dry() && !crate::lists::fresh(&env.root) {
                    let root = env.root.clone();
                    std::thread::spawn(move || crate::lists::refresh(&root, true));
                }
            }
            log(format!(
                "{} created {name}{}",
                shown(caller.name()),
                if admin { " (administrator)" } else if child { " (child)" } else { "" }
            ));
            let kind = if child { "child" } else if admin { "admin" } else { "standard" };
            finished(done, env, json!({ "user": name, "admin": admin, "kind": kind }))
        }
        Err((0, e)) => Response::error("failed", format!("could not create the account: {e}")),
        Err((_, e)) => {
            // Half made: take the account away again so the name is free.
            let undo = [Cmd::new(DELUSER, &["--quiet", "--remove-home", name])];
            let _ = run_all(&undo, env);
            Response::error("failed", format!("could not finish the account, nothing was kept: {e}"))
        }
    }
}

fn set_password(caller: &Caller, req: &Request, db: &Db, env: &Env) -> Response {
    let account = match target(req, db) {
        Ok(a) => a,
        Err(r) => return r,
    };
    let own = caller.account.as_ref().is_some_and(|a| a.name == account.name);
    if !own && !caller.admin {
        return Response::error("forbidden", "you can only change your own password");
    }
    let password = req.password.as_deref().unwrap_or("");
    if let Err(why) = rules::password(password) {
        return Response::error("invalid_password", why);
    }
    if let Err(r) = confirm(caller, req, env) {
        return r;
    }
    let cmds = [Cmd { stdin: Some(format!("{}:{password}\n", account.name)), ..Cmd::new(CHPASSWD, &[]) }];
    match run_all(&cmds, env) {
        Ok(done) => {
            log(format!("{} changed the password of {}", shown(caller.name()), account.name));
            if own {
                family_ops::note_own_password(env, &account.name, password);
            }
            finished(done, env, json!({ "user": account.name }))
        }
        Err((_, e)) => Response::error("failed", format!("could not change the password: {e}")),
    }
}

fn set_admin(caller: &Caller, req: &Request, db: &Db, env: &Env) -> Response {
    if let Err(r) = admin_only(caller) {
        return r;
    }
    let account = match target(req, db) {
        Ok(a) => a,
        Err(r) => return r,
    };
    let Some(admin) = req.admin else {
        return Response::error("bad_request", "say whether the account should be an administrator");
    };
    if db.group(&env.admin_group).is_none() {
        return Response::error("unavailable", format!("there is no `{}` group", env.admin_group));
    }
    let is_admin = db.in_group(account, &env.admin_group);
    if is_admin == admin {
        return finished(Vec::new(), env, json!({ "user": account.name, "admin": admin }));
    }
    if !admin && db.admins(&env.admin_group).len() <= 1 {
        return Response::error("last_admin", "the computer needs at least one administrator");
    }
    if !admin && account.gid == db.group(&env.admin_group).map(|g| g.gid).unwrap_or(u32::MAX) {
        return Response::error("failed", "this account's main group is the administrators' group");
    }
    if let Err(r) = confirm(caller, req, env) {
        return r;
    }
    let cmds = if admin {
        [Cmd::new(USERMOD, &["--append", "--groups", &env.admin_group, &account.name])]
    } else {
        [Cmd::new(GPASSWD, &["--delete", &account.name, &env.admin_group])]
    };
    match run_all(&cmds, env) {
        Ok(done) => {
            log(format!(
                "{} {} {}",
                shown(caller.name()),
                if admin { "made an administrator:" } else { "removed administrator rights from" },
                account.name
            ));
            finished(done, env, json!({ "user": account.name, "admin": admin }))
        }
        Err((_, e)) => Response::error("failed", format!("could not change the account: {e}")),
    }
}

fn set_name(caller: &Caller, req: &Request, db: &Db, env: &Env) -> Response {
    let account = match target(req, db) {
        Ok(a) => a,
        Err(r) => return r,
    };
    let own = caller.account.as_ref().is_some_and(|a| a.name == account.name);
    if !own && !caller.admin {
        return Response::error("forbidden", "you can only change your own name");
    }
    let full = req.full_name.as_deref().unwrap_or("").trim();
    if let Err(why) = rules::full_name(full) {
        return Response::error("invalid_name", why);
    }
    if let Err(r) = confirm(caller, req, env) {
        return r;
    }
    let cmds = [Cmd::new(USERMOD, &["--comment", full, &account.name])];
    match run_all(&cmds, env) {
        Ok(done) => finished(done, env, json!({ "user": account.name, "full_name": full })),
        Err((_, e)) => Response::error("failed", format!("could not change the name: {e}")),
    }
}

fn delete(caller: &Caller, req: &Request, db: &Db, env: &Env) -> Response {
    if let Err(r) = admin_only(caller) {
        return r;
    }
    let account = match target(req, db) {
        Ok(a) => a,
        Err(r) => return r,
    };
    if caller.account.as_ref().is_some_and(|a| a.name == account.name) {
        return Response::error("self", "you cannot remove your own account");
    }
    if db.in_group(account, &env.admin_group) && db.admins(&env.admin_group).len() <= 1 {
        return Response::error("last_admin", "the computer needs at least one administrator");
    }
    if let Err(r) = confirm(caller, req, env) {
        return r;
    }
    let remove_home = req.remove_home.unwrap_or(false);
    let unit = format!("shiny-kiosk@{}.service", account.name);
    let mut cmds = vec![
        // Their session goes first: deluser refuses an account with processes.
        Cmd { best_effort: true, ..Cmd::new(SYSTEMCTL, &["stop", &unit]) },
        Cmd { best_effort: true, ..Cmd::new(LOGINCTL, &["terminate-user", &account.name]) },
    ];
    cmds.push(Cmd::new(DELUSER, &["--quiet", &account.name]));
    // The home folder goes by our hand, not `deluser --remove-home` (that
    // needs the full `perl` package): only `/home/<name>` itself, a real
    // folder, never across another file system.
    let home = format!("/home/{}", account.name);
    let removable = account.home == home
        && std::fs::symlink_metadata(env.root.join(home.trim_start_matches('/')))
            .is_ok_and(|m| m.is_dir());
    if remove_home && removable {
        cmds.push(Cmd::new(RM, &["-rf", "--one-file-system", "--", &home]));
    }
    let remove_home = remove_home && removable;
    match run_all(&cmds, env) {
        Ok(done) => {
            family_ops::forget(env, &account.name);
            log(format!(
                "{} removed {}{}",
                shown(caller.name()),
                account.name,
                if remove_home { " and the home folder" } else { " (home folder kept)" }
            ));
            finished(done, env, json!({ "user": account.name, "home_kept": !remove_home, "home": account.home }))
        }
        Err((_, e)) => Response::error("failed", format!("could not remove the account: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trophies;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;

    const PASSWD: &str = "root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
saned:x:110:115::/var/lib/saned:/usr/sbin/nologin
anna:x:1000:1000:Anna Rossi,,,:/home/anna:/bin/bash
luca:x:1001:1001:Luca:/home/luca:/bin/bash
";
    const GROUP: &str = "root:x:0:
sudo:x:27:anna
shiny:x:900:anna,luca
lpadmin:x:120:anna
audio:x:29:
family:x:1500:
anna:x:1000:
luca:x:1001:
";
    const ANNA: u32 = 1000;
    const LUCA: u32 = 1001;

    #[derive(Clone, Default)]
    struct Record(Arc<Mutex<Vec<(String, Option<String>)>>>, Option<&'static str>);
    impl Runner for Record {
        fn run(&self, cmd: &Cmd) -> Result<(), String> {
            self.0.lock().unwrap().push((cmd.describe(), cmd.stdin.clone()));
            match self.1 {
                Some(p) if cmd.program == p => Err("exit status 1".into()),
                _ => Ok(()),
            }
        }
    }
    impl Record {
        fn lines(&self) -> Vec<String> {
            self.0.lock().unwrap().iter().map(|(l, _)| l.clone()).collect()
        }
    }

    /// Everyone's password is "secret-<name>".
    struct Fake;
    impl Verifier for Fake {
        fn verify(&self, user: &str, password: &str) -> Result<(), AuthError> {
            if password == format!("secret-{user}") { Ok(()) } else { Err(AuthError::Denied) }
        }
    }

    fn system(passwd: &str, group: &str, failing: Option<&'static str>) -> (Env, Record, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("etc")).unwrap();
        std::fs::write(dir.path().join("etc/passwd"), passwd).unwrap();
        std::fs::write(dir.path().join("etc/group"), group).unwrap();
        for home in ["home/anna", "home/luca"] {
            std::fs::create_dir_all(dir.path().join(home)).unwrap();
        }
        let rec = Record(Default::default(), failing);
        let env = Env {
            root: dir.path().to_path_buf(),
            admin_group: "sudo".into(),
            runner: Box::new(rec.clone()),
            verifier: Box::new(Fake),
            limiter: Limiter::new(Duration::from_secs(60), 5),
            changes: Mutex::new(()),
            now: clock,
        };
        (env, rec, dir)
    }

    thread_local! {
        // Each test runs on its own thread: its clock is its own.
        static NOW: std::cell::Cell<i64> = const { std::cell::Cell::new(1_765_360_800) }; // 2025-12-10
    }
    fn clock() -> i64 {
        NOW.with(|n| n.get())
    }

    fn req(json: serde_json::Value) -> Request {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn whoami_and_list() {
        let (env, _, _d) = system(PASSWD, GROUP, None);
        let me = handle(ANNA, &req(json!({"op": "whoami"})), &env);
        assert_eq!(me.data.unwrap()["admin"], true);
        let luca = handle(LUCA, &req(json!({"op": "whoami"})), &env);
        assert_eq!(luca.data.unwrap()["admin"], false);

        let list = handle(ANNA, &req(json!({"op": "list"})), &env);
        let users = list.data.unwrap()["users"].clone();
        assert_eq!(users.as_array().unwrap().len(), 2, "only people, not daemon or saned");
        assert_eq!(handle(LUCA, &req(json!({"op": "list"})), &env).code, "forbidden");
        assert_eq!(handle(4242, &req(json!({"op": "list"})), &env).code, "forbidden");
    }

    #[test]
    fn an_admin_creates_an_account_with_its_groups() {
        let (env, rec, _d) = system(PASSWD, GROUP, None);
        let r = handle(ANNA, &req(json!({
            "op": "create", "user": "marta", "full_name": "Marta Bianchi",
            "password": "a good password", "admin": true, "auth": "secret-anna"
        })), &env);
        assert!(r.ok, "{r:?}");
        assert_eq!(rec.lines(), [
            "/usr/sbin/adduser --quiet --disabled-password --comment 'Marta Bianchi' marta",
            "/usr/sbin/chpasswd < (secret)",
            "/usr/sbin/usermod --append --groups shiny,lpadmin,audio,sudo marta",
        ]);
        let calls = rec.0.lock().unwrap();
        assert_eq!(calls[1].1.as_deref(), Some("marta:a good password\n"), "the password goes on stdin");
        assert!(calls.iter().all(|(line, _)| !line.contains("a good password")));
    }

    #[test]
    fn creating_needs_an_admin_and_the_right_password() {
        let (env, rec, _d) = system(PASSWD, GROUP, None);
        let body = |auth: &str| req(json!({
            "op": "create", "user": "marta", "password": "a good password", "auth": auth
        }));
        assert_eq!(handle(LUCA, &body("secret-luca"), &env).code, "forbidden");
        assert_eq!(handle(ANNA, &body("nope"), &env).code, "denied");
        assert_eq!(handle(ANNA, &body(""), &env).code, "denied");
        assert!(rec.lines().is_empty());
    }

    #[test]
    fn creating_checks_the_name_and_password_first() {
        let (env, rec, _d) = system(PASSWD, GROUP, None);
        let try_ = |user: &str, password: &str| handle(ANNA, &req(json!({
            "op": "create", "user": user, "password": password, "auth": "secret-anna"
        })), &env).code;
        assert_eq!(try_("luca", "a good password"), "exists");
        assert_eq!(try_("family", "a good password"), "exists", "a group of that name exists");
        assert_eq!(try_("audio", "a good password"), "invalid_user", "reserved");
        assert_eq!(try_("root", "a good password"), "invalid_user");
        assert_eq!(try_("Marta", "a good password"), "invalid_user");
        assert_eq!(try_("marta;id", "a good password"), "invalid_user");
        assert_eq!(try_("marta", "short"), "invalid_password");
        assert!(rec.lines().is_empty());
    }

    #[test]
    fn a_half_made_account_is_taken_away() {
        let (env, rec, _d) = system(PASSWD, GROUP, Some(CHPASSWD));
        let r = handle(ANNA, &req(json!({
            "op": "create", "user": "marta", "password": "a good password", "auth": "secret-anna"
        })), &env);
        assert_eq!(r.code, "failed");
        assert_eq!(rec.lines().last().unwrap(), "/usr/sbin/deluser --quiet --remove-home marta");
    }

    #[test]
    fn passwords_own_and_others() {
        let (env, rec, _d) = system(PASSWD, GROUP, None);
        let set = |uid, user: &str, auth: &str| handle(uid, &req(json!({
            "op": "set-password", "user": user, "password": "a new password", "auth": auth
        })), &env).code;
        assert_eq!(set(LUCA, "luca", "secret-luca"), "success", "anyone changes their own");
        assert_eq!(set(LUCA, "anna", "secret-luca"), "forbidden");
        assert_eq!(set(LUCA, "luca", "wrong"), "denied", "with their current password");
        assert_eq!(set(ANNA, "luca", "secret-anna"), "success", "an admin changes anyone's");
        assert_eq!(set(ANNA, "daemon", "secret-anna"), "forbidden", "never a system account");
        assert_eq!(set(ANNA, "root", "secret-anna"), "forbidden");
        assert_eq!(set(ANNA, "ghost", "secret-anna"), "not_found");
        assert_eq!(rec.lines().len(), 2);
    }

    #[test]
    fn the_last_admin_stays() {
        let (env, rec, _d) = system(PASSWD, GROUP, None);
        let demote = handle(ANNA, &req(json!({
            "op": "set-admin", "user": "anna", "admin": false, "auth": "secret-anna"
        })), &env);
        assert_eq!(demote.code, "last_admin");
        let promote = handle(ANNA, &req(json!({
            "op": "set-admin", "user": "luca", "admin": true, "auth": "secret-anna"
        })), &env);
        assert!(promote.ok);
        assert_eq!(rec.lines(), ["/usr/sbin/usermod --append --groups sudo luca"]);
    }

    #[test]
    fn demoting_when_there_are_two_admins() {
        let group = GROUP.replace("sudo:x:27:anna", "sudo:x:27:anna,luca");
        let (env, rec, _d) = system(PASSWD, &group, None);
        let r = handle(ANNA, &req(json!({
            "op": "set-admin", "user": "luca", "admin": false, "auth": "secret-anna"
        })), &env);
        assert!(r.ok, "{r:?}");
        assert_eq!(rec.lines(), ["/usr/bin/gpasswd --delete luca sudo"]);
        // A standard user cannot touch admin rights at all.
        let (env, _, _d2) = system(PASSWD, &group, None);
        let r = handle(LUCA, &req(json!({
            "op": "set-admin", "user": "luca", "admin": true, "auth": "secret-luca"
        })), &env);
        assert!(r.ok, "luca is an admin in this system");
    }

    #[test]
    fn removing_accounts() {
        let (env, rec, _d) = system(PASSWD, GROUP, None);
        let del = |uid, user: &str, auth: &str, remove_home: bool| handle(uid, &req(json!({
            "op": "delete", "user": user, "auth": auth, "remove_home": remove_home
        })), &env);
        assert_eq!(del(ANNA, "anna", "secret-anna", false).code, "self");
        assert_eq!(del(LUCA, "anna", "secret-luca", false).code, "forbidden");
        let r = del(ANNA, "luca", "secret-anna", true);
        assert!(r.ok);
        assert_eq!(r.data.unwrap()["home_kept"], false);
        assert_eq!(rec.lines(), [
            "/usr/bin/systemctl stop shiny-kiosk@luca.service",
            "/usr/bin/loginctl terminate-user luca",
            "/usr/sbin/deluser --quiet luca",
            "/usr/bin/rm -rf --one-file-system -- /home/luca",
        ]);
    }

    #[test]
    fn only_a_real_home_folder_is_removed() {
        let passwd = PASSWD.replace("/home/luca:", "/srv/luca:");
        let (env, rec, _d) = system(&passwd, GROUP, None);
        let r = handle(ANNA, &req(json!({
            "op": "delete", "user": "luca", "auth": "secret-anna", "remove_home": true
        })), &env);
        assert_eq!(r.data.unwrap()["home_kept"], true, "a home outside /home/<name> stays");
        assert!(rec.lines().iter().all(|l| !l.starts_with("/usr/bin/rm")));

        let (env, rec, d) = system(PASSWD, GROUP, None);
        std::fs::remove_dir(d.path().join("home/luca")).unwrap();
        std::os::unix::fs::symlink("/etc", d.path().join("home/luca")).unwrap();
        handle(ANNA, &req(json!({
            "op": "delete", "user": "luca", "auth": "secret-anna", "remove_home": true
        })), &env);
        assert!(rec.lines().iter().all(|l| !l.starts_with("/usr/bin/rm")), "never through a link");
    }

    #[test]
    fn root_needs_no_password_and_stops_at_the_last_admin_too() {
        let (env, _, _d) = system(PASSWD, GROUP, None);
        let r = handle(0, &req(json!({"op": "delete", "user": "anna"})), &env);
        assert_eq!(r.code, "last_admin");
        let r = handle(0, &req(json!({"op": "delete", "user": "luca"})), &env);
        assert!(r.ok);
    }

    #[test]
    fn names_are_checked() {
        let (env, rec, _d) = system(PASSWD, GROUP, None);
        let r = handle(LUCA, &req(json!({
            "op": "set-name", "user": "luca", "full_name": "Luca Verdi", "auth": "secret-luca"
        })), &env);
        assert!(r.ok);
        let r = handle(LUCA, &req(json!({
            "op": "set-name", "user": "luca", "full_name": "x:0:0", "auth": "secret-luca"
        })), &env);
        assert_eq!(r.code, "invalid_name");
        assert_eq!(rec.lines(), ["/usr/sbin/usermod --comment 'Luca Verdi' luca"]);
    }

    #[test]
    fn the_padlock_checks_an_admin_password() {
        let (env, rec, _d) = system(PASSWD, GROUP, None);
        assert!(handle(ANNA, &req(json!({"op": "check", "auth": "secret-anna"})), &env).ok);
        assert_eq!(handle(ANNA, &req(json!({"op": "check", "auth": "nope"})), &env).code, "denied");
        assert_eq!(handle(LUCA, &req(json!({"op": "check", "auth": "secret-luca"})), &env).code, "forbidden");
        assert!(rec.lines().is_empty());
    }

    #[test]
    fn password_guessing_is_bounded() {
        let (env, _, _d) = system(PASSWD, GROUP, None);
        let body = req(json!({"op": "set-name", "user": "luca", "full_name": "L", "auth": "wrong"}));
        let codes: Vec<String> = (0..7).map(|_| handle(LUCA, &body, &env).code).collect();
        assert_eq!(codes.iter().filter(|c| *c == "denied").count(), 5);
        assert_eq!(codes.last().unwrap(), "rate_limited");
    }

    fn make_child(env: &Env) -> Response {
        handle(ANNA, &req(json!({
            "op": "create", "user": "sara", "full_name": "Sara", "password": "a good password",
            "kind": "child", "born": "2016-05", "country": "it", "auth": "secret-anna"
        })), env)
    }

    #[test]
    fn a_child_account_gets_rules_and_fewer_groups() {
        let (env, rec, d) = system(PASSWD, GROUP, None);
        let r = make_child(&env);
        assert!(r.ok, "{r:?}");
        assert_eq!(r.data.unwrap()["kind"], "child");
        assert_eq!(rec.lines()[2], "/usr/sbin/usermod --append --groups shiny,audio sara", "no lpadmin, never sudo");
        let rules = family::read_rules(d.path(), "sara").unwrap();
        assert_eq!((rules.band.as_str(), rules.country.as_str(), rules.time.daily_minutes), ("9-12", "IT", 120));
        let mode = std::fs::metadata(family::rules_path(d.path(), "sara")).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o644);

        // An adult cannot be a child; an unknown kind is refused.
        let r = handle(ANNA, &req(json!({
            "op": "create", "user": "old", "password": "a good password", "kind": "child",
            "born": "1990-01", "country": "IT", "auth": "secret-anna"
        })), &env);
        assert_eq!(r.code, "invalid_birth");
        let r = handle(ANNA, &req(json!({
            "op": "create", "user": "x", "password": "a good password", "kind": "boss", "auth": "secret-anna"
        })), &env);
        assert_eq!(r.code, "bad_request");
    }

    #[test]
    fn the_list_and_whoami_say_who_is_a_child() {
        let passwd = format!("{PASSWD}sara:x:1002:1002:Sara:/home/sara:/bin/bash\n");
        let (env, _, d) = system(&passwd, GROUP, None);
        family_ops::write_rules(&env, "sara", &family::Rules::new_child("2016-05", "IT", "9-12")).unwrap();
        let list = handle(ANNA, &req(json!({"op": "list"})), &env).data.unwrap();
        let kinds: Vec<(String, String)> = list["users"].as_array().unwrap().iter()
            .map(|u| (u["name"].as_str().unwrap().into(), u["kind"].as_str().unwrap().into())).collect();
        assert_eq!(kinds, [("anna".into(), "admin".into()), ("luca".into(), "standard".into()), ("sara".into(), "child".into())]);
        assert_eq!(handle(1002, &req(json!({"op": "whoami"})), &env).data.unwrap()["child"], true);
        drop(d);
    }

    #[test]
    fn only_an_admin_changes_a_childs_rules() {
        let passwd = format!("{PASSWD}sara:x:1002:1002:Sara:/home/sara:/bin/bash\n");
        let (env, _, d) = system(&passwd, GROUP, None);
        family_ops::write_rules(&env, "sara", &family::Rules::new_child("2016-05", "IT", "9-12")).unwrap();
        let mut rules = serde_json::to_value(family::read_rules(d.path(), "sara").unwrap()).unwrap();
        rules["time"]["daily_minutes"] = json!(90);
        rules["consent"] = json!([{"rule": "social"}]);
        let set = |uid, user: &str, rules: &serde_json::Value, auth: &str| handle(uid, &req(json!({
            "op": "family-set", "user": user, "rules": rules, "auth": auth
        })), &env);
        assert_eq!(set(LUCA, "sara", &rules, "secret-luca").code, "forbidden");
        assert_eq!(set(1002, "sara", &rules, "secret-sara").code, "forbidden", "not the child itself");
        assert_eq!(set(ANNA, "sara", &rules, "nope").code, "denied");
        assert_eq!(set(ANNA, "luca", &rules, "secret-anna").code, "not_child");
        let r = set(ANNA, "sara", &rules, "secret-anna");
        assert!(r.ok, "{r:?}");
        let saved = family::read_rules(d.path(), "sara").unwrap();
        assert_eq!(saved.time.daily_minutes, 90);
        assert_eq!(saved.consent[0].at, family::local(clock()).date, "consent is dated");
        let mut bad = rules.clone();
        bad["web"]["categories"] = json!(["cats"]);
        assert_eq!(set(ANNA, "sara", &bad, "secret-anna").code, "invalid_rules");

        // The child reads its own rules; another standard user cannot.
        let own = handle(1002, &req(json!({"op": "family-get"})), &env);
        assert!(own.ok, "{own:?}");
        assert_eq!(handle(LUCA, &req(json!({"op": "family-get", "user": "sara"})), &env).code, "forbidden");
    }

    #[test]
    fn trophies_events_sharing_and_a_parents_own() {
        let passwd = format!("{PASSWD}sara:x:1002:1002:Sara:/home/sara:/bin/bash\n");
        let (env, _, d) = system(&passwd, GROUP, None);
        family_ops::write_rules(&env, "sara", &family::Rules::new_child("2016-05", "IT", "9-12")).unwrap();
        let ev = |uid, event: &str, value: &str| handle(uid, &req(json!({"op": "family-event", "event": event, "value": value})), &env);
        assert_eq!(ev(LUCA, "about_secret", "").code, "not_child");
        assert_eq!(ev(1002, "minutes", "600").code, "bad_request");
        let got = ev(1002, "about_secret", "");
        assert!(got.ok, "{got:?}");
        assert!(got.data.unwrap()["trophies"].as_array().unwrap().iter().any(|t| t == "detective"));
        let mode = std::fs::metadata(trophies::path(d.path(), "sara")).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "root-only, the child cannot change it");

        // The parent sees its own trophies, the earned ones only when shared.
        let view = |uid| handle(uid, &req(json!({"op": "family-trophies", "user": "sara"})), &env);
        assert_eq!(view(LUCA).code, "forbidden");
        assert!(view(ANNA).data.unwrap()["trophies"].is_null());
        assert!(handle(1002, &req(json!({"op": "family-share", "share": true})), &env).ok);
        let shared = view(ANNA).data.unwrap();
        assert!(shared["trophies"].as_array().unwrap().iter().any(|t| t["id"] == "detective"));

        let give = |auth: &str, icon: &str| handle(ANNA, &req(json!({
            "op": "family-give", "user": "sara", "icon": icon, "value": "Homework done",
            "message": "Well done!", "auth": auth
        })), &env);
        assert_eq!(give("secret-anna", "skull").code, "invalid_trophy", "checked before the password");
        assert_eq!(give("nope", "star").code, "denied");
        // A machine with a login screen gets the note for it.
        std::fs::create_dir_all(d.path().join("var/lib/shiny/looks")).unwrap();
        assert!(give("secret-anna", "star").ok);
        let note: serde_json::Value =
            serde_json::from_slice(&std::fs::read(trophies::note_path(d.path(), "sara")).unwrap()).unwrap();
        assert_eq!(note["message"], "Well done!");
        let own = handle(1002, &req(json!({"op": "family-trophies"})), &env).data.unwrap();
        assert_eq!(own["given"][0]["name"], "Homework done");
        assert!(own["fresh"].as_array().unwrap().iter().any(|f| f == "given:1"));
        assert!(handle(1002, &req(json!({"op": "family-seen"})), &env).ok);
        let undo = handle(ANNA, &req(json!({"op": "family-take-back", "user": "sara", "id": 1, "auth": "secret-anna"})), &env);
        assert!(undo.ok, "{undo:?}");
        assert!(trophies::read(d.path(), "sara").given.is_empty());
        assert!(!trophies::note_path(d.path(), "sara").exists(), "undone: no note left");
    }

    #[test]
    fn exceptions_for_an_hour_today_or_always() {
        let passwd = format!("{PASSWD}sara:x:1002:1002:Sara:/home/sara:/bin/bash\n");
        let (env, _, d) = system(&passwd, GROUP, None);
        family_ops::write_rules(&env, "sara", &family::Rules::new_child("2016-05", "IT", "9-12")).unwrap();
        let allow = |what: &str, value: &str, duration: &str| handle(ANNA, &req(json!({
            "op": "family-allow", "user": "sara", "what": what, "value": value,
            "duration": duration, "auth": "secret-anna"
        })), &env);
        assert!(allow("site", "Scuola.Example.org", "always").ok);
        assert!(allow("app", "videos", "hour").ok);
        assert!(allow("minutes", "30", "always").ok, "extra minutes are for today whatever was asked");
        assert_eq!(allow("site", "not a site", "always").code, "invalid_rules");
        assert_eq!(allow("rocket", "", "always").code, "invalid_rules");
        assert_eq!(allow("app", "videos", "forever").code, "bad_request");
        let rules = family::read_rules(d.path(), "sara").unwrap();
        let now = clock();
        let by = |k: &str| rules.exceptions.iter().find(|e| e.kind == k).unwrap().clone();
        assert_eq!((by("site").value.as_str(), by("site").until), ("scuola.example.org", None));
        assert_eq!(by("app").until, Some(now + 3600));
        assert_eq!(by("minutes").until, Some(family::local(now).midnight));

        let r = handle(ANNA, &req(json!({
            "op": "family-revoke", "user": "sara", "what": "site", "value": "scuola.example.org", "auth": "secret-anna"
        })), &env);
        assert!(r.ok);
        assert_eq!(family::read_rules(d.path(), "sara").unwrap().exceptions.len(), 2);
    }

    #[test]
    fn ticks_count_screen_time_and_end_a_session_that_ignores_the_lock() {
        let passwd = format!("{PASSWD}sara:x:1002:1002:Sara:/home/sara:/bin/bash\n");
        let (env, rec, d) = system(&passwd, GROUP, None);
        let mut rules = family::Rules::new_child("2016-05", "IT", "9-12");
        rules.time = family::Time { daily_minutes: 2, bedtime: vec![] };
        family_ops::write_rules(&env, "sara", &rules).unwrap();
        let tick = || handle(1002, &req(json!({"op": "family-tick", "app": "music"})), &env);
        assert_eq!(handle(LUCA, &req(json!({"op": "family-tick"})), &env).code, "not_child");

        let start = clock();
        let at = |secs: i64| NOW.with(|n| n.set(start + secs));
        assert_eq!(tick().data.unwrap()["status"]["state"], "warn", "one minute of two left");
        assert_eq!(tick().data.unwrap()["counted"], false, "the same minute");
        at(60);
        assert_eq!(tick().data.unwrap()["status"]["state"], "over");
        // Still active past the limit: after the grace, the session ends.
        for (i, secs) in [120, 180, 240, 300].iter().enumerate() {
            at(*secs);
            assert_eq!(tick().data.unwrap()["ended"], false, "tick {i}");
        }
        at(360);
        assert_eq!(tick().data.unwrap()["ended"], true);
        assert_eq!(rec.lines(), ["/usr/bin/systemctl stop shiny-kiosk@sara.service"]);
        at(0);

        let usage = handle(ANNA, &req(json!({"op": "family-usage", "user": "sara"})), &env).data.unwrap();
        assert_eq!(usage["days"][0]["apps"][0]["app"], "music");
        let days = usage["days"].as_array().unwrap();
        assert_eq!(days.len(), 7, "a whole week, unused days as zero");
        assert_eq!(days[6]["minutes"], 0);
        assert!(days[0]["date"].as_str() > days[1]["date"].as_str(), "newest first");
        let mode = std::fs::metadata(family::usage_path(d.path(), "sara")).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn removing_a_child_removes_its_rules() {
        let passwd = format!("{PASSWD}sara:x:1002:1002:Sara:/home/sara:/bin/bash\n");
        let (env, _, d) = system(&passwd, GROUP, None);
        family_ops::write_rules(&env, "sara", &family::Rules::new_child("2016-05", "IT", "9-12")).unwrap();
        let r = handle(ANNA, &req(json!({"op": "delete", "user": "sara", "auth": "secret-anna"})), &env);
        assert!(r.ok);
        assert!(family::read_rules(d.path(), "sara").is_none());
    }

    #[test]
    fn requests_print_without_passwords() {
        let r = req(json!({"op": "create", "user": "m", "password": "hunter22!", "auth": "secret-anna"}));
        let shown = format!("{r:?}");
        assert!(!shown.contains("hunter22") && !shown.contains("secret-anna"));
    }
}
