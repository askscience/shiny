//! The family ops: a child's rules, the parent's exceptions, screen time.
//!
//! Who may do what:
//!   * `family-get`: an administrator, or the child for its own rules;
//!   * `family-set`, `family-allow`, `family-revoke`: an administrator, with
//!     their password, for a child's account only;
//!   * `family-tick`: the child's own server (the caller is the child), one
//!     active minute at a time;
//!   * `family-usage`: an administrator;
//!   * `family-trophies`: the child (its own), or an administrator (the
//!     parent's trophies, and the earned ones when the child shares them);
//!   * `family-event`, `family-share`, `family-seen`: the child itself;
//!   * `family-give`, `family-give-again`, `family-take-back`: an
//!     administrator, with their password.
//!
//! The files: see `family.rs`. Writes go under `env.root`, so the tests use a
//! fake system; a dry run on the real root only reports them.

use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;

use serde_json::json;

use crate::accounts::{Account, Db};
use crate::family::{self, Exception, Rules, Usage};
use crate::ops::{admin_only, confirm, log, run_all, shown, target, Caller, Cmd, Env, SYSTEMCTL};
use crate::protocol::{Request, Response};
use crate::trophies;

/// A new child's rules from `create`'s `born` and `country`.
pub fn first_rules(req: &Request, now: i64) -> Result<Rules, Response> {
    let l = family::local(now);
    let born = req.born.as_deref().unwrap_or("").trim();
    let Some(band) = family::age(born, l.year, l.month).and_then(family::band_for_age) else {
        return Err(Response::error("invalid_birth", "a child account needs a month and year of birth under 18 years ago"));
    };
    let country = req.country.as_deref().unwrap_or("").trim().to_ascii_uppercase();
    let rules = Rules::new_child(born, &country, band);
    rules.validate(&l).map_err(|e| Response::error("invalid_rules", e))?;
    Ok(rules)
}

fn write_file(env: &Env, path: &Path, body: &[u8], mode: u32, dir_mode: u32) -> Result<(), String> {
    if env.runner.dry() && env.root == Path::new("/") {
        log(format!("dry run: would write {}", path.display()));
        return Ok(());
    }
    let dir = path.parent().ok_or("no folder")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(dir_mode));
    let tmp = path.with_extension("json.tmp");
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(mode)
        .open(&tmp)
        .map_err(|e| format!("{}: {e}", tmp.display()))?;
    f.write_all(body).and_then(|_| f.sync_all()).map_err(|e| format!("{}: {e}", tmp.display()))?;
    let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(mode));
    std::fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))
}

pub fn write_rules(env: &Env, user: &str, rules: &Rules) -> Result<(), String> {
    let body = serde_json::to_vec_pretty(rules).map_err(|e| e.to_string())?;
    write_file(env, &family::rules_path(&env.root, user), &body, 0o644, 0o755)
}

fn write_usage(env: &Env, user: &str, usage: &Usage) -> Result<(), String> {
    let body = serde_json::to_vec(usage).map_err(|e| e.to_string())?;
    write_file(env, &family::usage_path(&env.root, user), &body, 0o600, 0o700)
}

fn write_trophies(env: &Env, user: &str, st: &trophies::State) -> Result<(), String> {
    let body = serde_json::to_vec(st).map_err(|e| e.to_string())?;
    write_file(env, &trophies::path(&env.root, user), &body, 0o600, 0o700)
}

/// The parent's newest trophy for the login screen. Only where the machine
/// has a login screen (the looks folder exists); its mode is left alone.
fn write_note(env: &Env, user: &str, st: &trophies::State) {
    if env.runner.dry() && env.root == Path::new("/") {
        return;
    }
    let path = trophies::note_path(&env.root, user);
    let Some(notes) = path.parent() else { return };
    let Some(looks) = notes.parent() else { return };
    if !looks.is_dir() {
        return;
    }
    let Some(note) = trophies::note(st) else {
        let _ = std::fs::remove_file(&path);
        return;
    };
    if !notes.is_dir() && std::fs::create_dir(notes).is_ok() {
        let _ = std::fs::set_permissions(notes, std::fs::Permissions::from_mode(0o755));
    }
    let body = serde_json::to_vec(&note).unwrap_or_default();
    let tmp = path.with_extension("json.tmp");
    let written = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o644)
        .open(&tmp)
        .and_then(|mut f| f.write_all(&body))
        .and_then(|_| std::fs::rename(&tmp, &path));
    if let Err(e) = written {
        log(format!("login note for {user} not written: {e}"));
        let _ = std::fs::remove_file(&tmp);
    }
}

/// A removed account leaves no rules, counters or trophies behind.
pub fn forget(env: &Env, user: &str) {
    if env.runner.dry() && env.root == Path::new("/") {
        return;
    }
    let _ = std::fs::remove_file(family::rules_path(&env.root, user));
    let _ = std::fs::remove_file(family::usage_path(&env.root, user));
    let _ = std::fs::remove_file(trophies::path(&env.root, user));
    let _ = std::fs::remove_file(trophies::tries_path(&env.root, user));
    let _ = std::fs::remove_file(trophies::note_path(&env.root, user));
}

/// The child's account a request is about, with its rules.
fn child<'a>(req: &Request, db: &'a Db, env: &Env) -> Result<(&'a Account, Rules), Response> {
    let account = target(req, db)?;
    match family::read_rules(&env.root, &account.name) {
        Some(rules) => Ok((account, rules)),
        None => Err(Response::error("not_child", "this is not a child's account")),
    }
}

fn is_self(caller: &Caller, account: &Account) -> bool {
    caller.account.as_ref().is_some_and(|a| a.name == account.name)
}

fn state(rules: &Rules, usage: &Usage, now: i64) -> serde_json::Value {
    let l = family::local(now);
    let status = family::status(rules, usage, &l, now);
    let age = family::age(&rules.born, l.year, l.month);
    let exceptions: Vec<&Exception> = rules.active_exceptions(now).collect();
    json!({
        "rules": rules,
        "age": age,
        "band": rules.current_band(&l),
        "status": status,
        "exceptions": exceptions,
    })
}

pub fn get(caller: &Caller, req: &Request, db: &Db, env: &Env) -> Response {
    // The child asks for its own rules without naming itself.
    let req_own;
    let req = if req.user.is_none() {
        req_own = Request { user: caller.account.as_ref().map(|a| a.name.clone()), ..Default::default() };
        &req_own
    } else {
        req
    };
    let (account, mut rules) = match child(req, db, env) {
        Ok(x) => x,
        Err(r) => return r,
    };
    if !caller.admin && !is_self(caller, account) {
        return Response::error("forbidden", "only an administrator can see a child's rules");
    }
    let now = (env.now)();
    rules.follow_band(&family::local(now));
    Response::ok(Some(state(&rules, &family::read_usage(&env.root, &account.name), now)))
}

pub fn set(caller: &Caller, req: &Request, db: &Db, env: &Env) -> Response {
    if let Err(r) = admin_only(caller) {
        return r;
    }
    let (account, old) = match child(req, db, env) {
        Ok(x) => x,
        Err(r) => return r,
    };
    let Some(value) = req.rules.clone() else {
        return Response::error("bad_request", "the rules are missing");
    };
    let mut rules: Rules = match serde_json::from_value(value) {
        Ok(r) => r,
        Err(e) => return Response::error("invalid_rules", format!("the rules cannot be read: {e}")),
    };
    let now = (env.now)();
    let l = family::local(now);
    rules.version = 1;
    rules.country = rules.country.trim().to_ascii_uppercase();
    // Exceptions have their own ops; consent keeps the day it was first given.
    rules.exceptions = old.exceptions.clone();
    for c in &mut rules.consent {
        c.at = old.consent.iter().find(|o| o.rule == c.rule).map(|o| o.at.clone()).unwrap_or_else(|| l.date.clone());
    }
    rules.consent.dedup_by(|a, b| a.rule == b.rule);
    rules.band = rules.current_band(&l).unwrap_or_default().to_string();
    if let Err(e) = rules.validate(&l) {
        return Response::error(if e.contains("birth") || e.contains("under 18") { "invalid_birth" } else { "invalid_rules" }, e);
    }
    if let Err(r) = confirm(caller, req, env) {
        return r;
    }
    rules.prune(now);
    match write_rules(env, &account.name, &rules) {
        Ok(()) => {
            log(format!("{} changed the family rules of {}", shown(caller.name()), account.name));
            Response::ok(Some(state(&rules, &family::read_usage(&env.root, &account.name), now)))
        }
        Err(e) => Response::error("failed", format!("could not save the rules: {e}")),
    }
}

/// What an exception allows, checked per kind.
fn exception_value(what: &str, value: &str) -> Result<String, String> {
    if !family::EXCEPTION_KINDS.contains(&what) {
        return Err("unknown exception".into());
    }
    match what {
        "site" => {
            let v = value.trim().to_ascii_lowercase();
            family::valid_domain(&v).then_some(v).ok_or_else(|| "not a site name".into())
        }
        "app" => {
            let v = value.trim();
            family::valid_app(v).then(|| v.to_string()).ok_or_else(|| "not an app id".into())
        }
        "minutes" => match value.trim().parse::<u32>() {
            Ok(n) if (1..=600).contains(&n) => Ok(n.to_string()),
            _ => Err("extra minutes are 1 to 600".into()),
        },
        "social" | "bedtime" => Ok(String::new()),
        _ => Err("unknown exception".into()),
    }
}

pub fn allow(caller: &Caller, req: &Request, db: &Db, env: &Env) -> Response {
    if let Err(r) = admin_only(caller) {
        return r;
    }
    let (account, mut rules) = match child(req, db, env) {
        Ok(x) => x,
        Err(r) => return r,
    };
    let what = req.what.as_deref().unwrap_or("");
    let value = match exception_value(what, req.value.as_deref().unwrap_or("")) {
        Ok(v) => v,
        Err(e) => return Response::error("invalid_rules", e),
    };
    let now = (env.now)();
    let l = family::local(now);
    // Extra minutes count for today only.
    let duration = if what == "minutes" { "today" } else { req.duration.as_deref().unwrap_or("") };
    let until = match duration {
        "hour" => Some(now + 3600),
        "today" => Some(l.midnight),
        "always" => None,
        _ => return Response::error("bad_request", "the duration is hour, today or always"),
    };
    if let Err(r) = confirm(caller, req, env) {
        return r;
    }
    rules.prune(now);
    if what != "minutes" {
        rules.exceptions.retain(|e| !(e.kind == what && e.value == value));
    }
    rules.exceptions.push(Exception { kind: what.into(), value: value.clone(), until, at: now });
    match write_rules(env, &account.name, &rules) {
        Ok(()) => {
            log(format!("{} allowed {what} {} to {} ({duration})", shown(caller.name()), shown(&value), account.name));
            Response::ok(Some(state(&rules, &family::read_usage(&env.root, &account.name), now)))
        }
        Err(e) => Response::error("failed", format!("could not save the rules: {e}")),
    }
}

pub fn revoke(caller: &Caller, req: &Request, db: &Db, env: &Env) -> Response {
    if let Err(r) = admin_only(caller) {
        return r;
    }
    let (account, mut rules) = match child(req, db, env) {
        Ok(x) => x,
        Err(r) => return r,
    };
    let what = req.what.as_deref().unwrap_or("");
    let value = match exception_value(what, req.value.as_deref().unwrap_or("")) {
        Ok(v) => v,
        Err(e) => return Response::error("invalid_rules", e),
    };
    if let Err(r) = confirm(caller, req, env) {
        return r;
    }
    let now = (env.now)();
    rules.prune(now);
    rules.exceptions.retain(|e| !(e.kind == what && (what == "minutes" || e.value == value)));
    match write_rules(env, &account.name, &rules) {
        Ok(()) => Response::ok(Some(state(&rules, &family::read_usage(&env.root, &account.name), now))),
        Err(e) => Response::error("failed", format!("could not save the rules: {e}")),
    }
}

/// One active minute from the child's own server.
pub fn tick(caller: &Caller, req: &Request, env: &Env) -> Response {
    let Some(account) = caller.account.as_ref() else {
        return Response::error("not_child", "only a child's session counts time");
    };
    let Some(mut rules) = family::read_rules(&env.root, &account.name) else {
        return Response::error("not_child", "this is not a child's account");
    };
    let now = (env.now)();
    let l = family::local(now);
    if rules.follow_band(&l) {
        let _ = write_rules(env, &account.name, &rules);
    }
    let mut usage = family::read_usage(&env.root, &account.name);
    let counted = family::count(&mut usage, &l, now, req.app.as_deref());
    let status = family::status(&rules, &usage, &l, now);
    let mut ended = false;
    if matches!(status.state, "over" | "bedtime") {
        // The server locks the screen and stops ticking; activity still
        // reported after the grace means the lock was got around.
        if counted {
            let since = *usage.over_since.get_or_insert(now);
            if now - since >= family::GRACE_SECONDS {
                let unit = format!("shiny-kiosk@{}.service", account.name);
                let stop = [Cmd { best_effort: true, ..Cmd::new(SYSTEMCTL, &["stop", &unit]) }];
                let _ = run_all(&stop, env);
                log(format!("ended the session of {}: {}", account.name, status.state));
                usage.over_since = None;
                ended = true;
            }
        }
    } else {
        usage.over_since = None;
    }
    let mut fresh = Vec::new();
    if counted {
        if let Err(e) = write_usage(env, &account.name, &usage) {
            log(format!("cannot save the screen time of {}: {e}", account.name));
        }
        let mut st = trophies::read(&env.root, &account.name);
        if status.state == "bedtime" {
            trophies::note_bedtime_hit(&mut st, &l);
        }
        fresh = with_context(env, &account.name, &rules, &usage, now, |cx| trophies::evaluate(&mut st, cx));
        if let Err(e) = write_trophies(env, &account.name, &st) {
            log(format!("cannot save the trophies of {}: {e}", account.name));
        }
    }
    Response::ok(Some(json!({ "status": status, "counted": counted, "ended": ended, "trophies": fresh })))
}

/// The last seven days for the parent: minutes per day and the top apps.
pub fn usage(caller: &Caller, req: &Request, db: &Db, env: &Env) -> Response {
    if let Err(r) = admin_only(caller) {
        return r;
    }
    let (account, _) = match child(req, db, env) {
        Ok(x) => x,
        Err(r) => return r,
    };
    let usage = family::read_usage(&env.root, &account.name);
    Response::ok(Some(json!({ "user": account.name, "days": last_week(&usage, (env.now)()) })))
}

/// The last seven local days, newest first, with a zero for days not used.
fn last_week(usage: &Usage, now: i64) -> Vec<serde_json::Value> {
    let today = family::local(now);
    (0..7)
        .map(|i| {
            // Noon of each day, so a daylight saving change never skips one.
            let date = family::local(today.midnight - 43_200 - i * 86_400).date;
            let (minutes, apps) = match usage.days.get(&date) {
                Some(d) => {
                    let mut apps: Vec<(&String, &u32)> = d.apps.iter().collect();
                    apps.sort_by(|a, b| b.1.cmp(a.1).then(a.0.cmp(b.0)));
                    let apps: Vec<serde_json::Value> =
                        apps.into_iter().take(5).map(|(id, m)| json!({ "app": id, "minutes": m })).collect();
                    (d.minutes, apps)
                }
                None => (0, Vec::new()),
            };
            json!({ "date": date, "minutes": minutes, "apps": apps })
        })
        .collect()
}

// ── Trophies ───────────────────────────────────────────────────────────

/// Run `f` with what the trophies need besides their state.
fn with_context<T>(
    env: &Env,
    user: &str,
    rules: &Rules,
    usage: &Usage,
    now: i64,
    f: impl FnOnce(&trophies::Context) -> T,
) -> T {
    let l = family::local(now);
    let tries = trophies::read_tries(&env.root, user);
    let logins = trophies::read_logins(&env.root);
    let admins: Vec<String> = Db::read(&env.root)
        .map(|db| db.admins(&env.admin_group).into_iter().map(|a| a.name.clone()).collect())
        .unwrap_or_default();
    // "Team" only when every administrator's sign-ins are known.
    let admin_logins: Vec<&std::collections::BTreeSet<String>> =
        admins.iter().filter_map(|a| logins.get(a)).collect();
    let admin_logins = if !admins.is_empty() && admin_logins.len() == admins.len() { admin_logins } else { Vec::new() };
    let cx = trophies::Context { rules, usage, l: &l, now, tries: &tries, admin_logins };
    f(&cx)
}

/// The child itself, with its rules.
fn own_child(caller: &Caller, env: &Env) -> Result<(String, Rules), Response> {
    let Some(account) = caller.account.as_ref() else {
        return Err(Response::error("not_child", "this is not a child's account"));
    };
    match family::read_rules(&env.root, &account.name) {
        Some(rules) => Ok((account.name.clone(), rules)),
        None => Err(Response::error("not_child", "this is not a child's account")),
    }
}

pub fn trophies_get(caller: &Caller, req: &Request, db: &Db, env: &Env) -> Response {
    if req.user.is_none() {
        let (user, rules) = match own_child(caller, env) {
            Ok(x) => x,
            Err(r) => return r,
        };
        let mut st = trophies::read(&env.root, &user);
        let now = (env.now)();
        let usage = family::read_usage(&env.root, &user);
        if !with_context(env, &user, &rules, &usage, now, |cx| trophies::evaluate(&mut st, cx)).is_empty() {
            let _ = write_trophies(env, &user, &st);
        }
        return Response::ok(Some(trophies::view(&st, false)));
    }
    if let Err(r) = admin_only(caller) {
        return r;
    }
    let (account, _) = match child(req, db, env) {
        Ok(x) => x,
        Err(r) => return r,
    };
    Response::ok(Some(trophies::view(&trophies::read(&env.root, &account.name), true)))
}

pub fn trophies_event(caller: &Caller, req: &Request, env: &Env) -> Response {
    let (user, rules) = match own_child(caller, env) {
        Ok(x) => x,
        Err(r) => return r,
    };
    let mut st = trophies::read(&env.root, &user);
    let now = (env.now)();
    let usage = family::read_usage(&env.root, &user);
    let name = req.event.as_deref().unwrap_or("");
    let value = req.value.as_deref().unwrap_or("");
    let got = with_context(env, &user, &rules, &usage, now, |cx| trophies::event(&mut st, name, value, cx));
    match got {
        Ok(fresh) => match write_trophies(env, &user, &st) {
            Ok(()) => Response::ok(Some(json!({ "trophies": fresh }))),
            Err(e) => Response::error("failed", format!("could not save the trophies: {e}")),
        },
        Err(e) => Response::error("bad_request", e),
    }
}

/// `family-share` and `family-seen`: the child's own choices.
pub fn trophies_own(caller: &Caller, req: &Request, env: &Env) -> Response {
    let (user, _) = match own_child(caller, env) {
        Ok(x) => x,
        Err(r) => return r,
    };
    let mut st = trophies::read(&env.root, &user);
    if req.op == "family-share" {
        let Some(share) = req.share else {
            return Response::error("bad_request", "say whether to share");
        };
        st.share = share;
    } else {
        st.fresh.clear();
    }
    match write_trophies(env, &user, &st) {
        Ok(()) => Response::ok(Some(trophies::view(&st, false))),
        Err(e) => Response::error("failed", format!("could not save the trophies: {e}")),
    }
}

/// `family-give`, `family-give-again`, `family-take-back`: the parent's own trophies.
pub fn trophies_give(caller: &Caller, req: &Request, db: &Db, env: &Env) -> Response {
    if let Err(r) = admin_only(caller) {
        return r;
    }
    let (account, _) = match child(req, db, env) {
        Ok(x) => x,
        Err(r) => return r,
    };
    let mut st = trophies::read(&env.root, &account.name);
    let now = (env.now)();
    // Checked before the password, so a typo in the name costs no attempt.
    let check = match req.op.as_str() {
        "family-give" => {
            let icon = req.icon.as_deref().unwrap_or("");
            let name = req.value.as_deref().unwrap_or("");
            let message = req.message.as_deref().unwrap_or("");
            let mut probe = st.clone();
            trophies::give(&mut probe, icon, name, message, now).map(|_| ())
        }
        _ => match req.id {
            Some(id) if st.given.iter().any(|g| g.id == id) => Ok(()),
            _ => Err("no such trophy".to_string()),
        },
    };
    if let Err(e) = check {
        return Response::error("invalid_trophy", e);
    }
    if let Err(r) = confirm(caller, req, env) {
        return r;
    }
    let done = match req.op.as_str() {
        "family-give" => trophies::give(
            &mut st,
            req.icon.as_deref().unwrap_or(""),
            req.value.as_deref().unwrap_or(""),
            req.message.as_deref().unwrap_or(""),
            now,
        )
        .map(|_| ()),
        "family-give-again" => trophies::give_again(&mut st, req.id.unwrap_or(0), now),
        _ => trophies::take_back(&mut st, req.id.unwrap_or(0)),
    };
    if let Err(e) = done {
        return Response::error("invalid_trophy", e);
    }
    match write_trophies(env, &account.name, &st) {
        Ok(()) => {
            write_note(env, &account.name, &st);
            log(format!("{} {} a trophy for {}", shown(caller.name()), if req.op == "family-take-back" { "took back" } else { "gave" }, account.name));
            Response::ok(Some(trophies::view(&st, true)))
        }
        Err(e) => Response::error("failed", format!("could not save the trophies: {e}")),
    }
}

/// A child changed its own password: a strong one earns a trophy.
pub fn note_own_password(env: &Env, user: &str, password: &str) {
    if family::read_rules(&env.root, user).is_none() {
        return;
    }
    let mut st = trophies::read(&env.root, user);
    if !trophies::note_password(&mut st, password, (env.now)()).is_empty() {
        let _ = write_trophies(env, user, &st);
    }
}
