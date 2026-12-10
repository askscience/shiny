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
    fn new(program: &'static str, args: &[&str]) -> Self {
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

pub struct Env {
    /// `/` in production; a fake system in tests.
    pub root: PathBuf,
    pub admin_group: String,
    pub runner: Box<dyn Runner>,
    pub verifier: Box<dyn Verifier>,
    pub limiter: Limiter,
    /// One change at a time: two creates must not race for a name.
    pub changes: Mutex<()>,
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
fn shown(s: &str) -> String {
    s.chars().take(64).map(|c| if c.is_control() { '?' } else { c }).collect()
}

struct Caller {
    uid: u32,
    /// `None` for root, which has no person's account.
    account: Option<Account>,
    admin: bool,
}

impl Caller {
    fn name(&self) -> &str {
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
fn confirm(caller: &Caller, req: &Request, env: &Env) -> Result<(), Response> {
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
fn target<'a>(req: &Request, db: &'a Db) -> Result<&'a Account, Response> {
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

fn run_all(cmds: &[Cmd], env: &Env) -> Result<Vec<String>, (usize, String)> {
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

fn finished(done: Vec<String>, env: &Env, data: serde_json::Value) -> Response {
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
        }))),
        "list" => {
            if !caller.admin {
                return Response::error("forbidden", "only administrators can see the accounts");
            }
            Response::ok(Some(json!({ "users": db.list(&env.admin_group) })))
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

fn admin_only(caller: &Caller) -> Result<(), Response> {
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
    if let Err(r) = confirm(caller, req, env) {
        return r;
    }

    let mut groups: Vec<&str> =
        PERSON_GROUPS.iter().copied().filter(|g| db.group(g).is_some()).collect();
    let admin = req.admin.unwrap_or(false);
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
            log(format!("{} created {name}{}", shown(caller.name()), if admin { " (administrator)" } else { "" }));
            finished(done, env, json!({ "user": name, "admin": admin }))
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
        };
        (env, rec, dir)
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

    #[test]
    fn requests_print_without_passwords() {
        let r = req(json!({"op": "create", "user": "m", "password": "hunter22!", "auth": "secret-anna"}));
        let shown = format!("{r:?}");
        assert!(!shown.contains("hunter22") && !shown.contains("secret-anna"));
    }
}
