//! Trophies for a child's account.
//!
//! The rules (from the family plan): never reward screen time, no streaks
//! that blame a missed day, no "come back" nudges, no rankings, rewards are
//! cosmetic only. A trophy is earned once (a few, like a birthday or a free
//! day, can be earned again and count up); hidden ones are not shown until
//! earned.
//!
//! The state lives with the rules, root-owned
//! (`/var/lib/liteaura/family/<user>.trophies.json`), so the parent can see
//! it when the child allows and the child cannot write it. Everything here is
//! pure: the helper reads the files, calls [`evaluate`] or [`event`], writes.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::family::{self, Local, Rules, Usage};

/// One catalogue entry: id, group, hidden until earned, can be earned again.
pub struct Trophy {
    pub id: &'static str,
    pub group: &'static str,
    pub hidden: bool,
    pub repeat: bool,
}

const fn t(id: &'static str, group: &'static str, hidden: bool, repeat: bool) -> Trophy {
    Trophy { id, group, hidden, repeat }
}

/// The catalogue. Titles and texts are in the web translations
/// (`trophies.<id>.title`, `trophies.<id>.text`).
pub const CATALOGUE: &[Trophy] = &[
    t("birthday", "growing", false, true),
    t("explorer", "growing", false, false),
    t("navigator", "growing", false, false),
    t("house_keys", "growing", false, false),
    t("diploma", "growing", false, false),
    t("switched_off", "rules", false, false),
    t("some_left", "rules", false, false),
    t("bedtime_on_time", "rules", false, false),
    t("wise", "rules", false, false),
    t("free_day", "balance", false, true),
    t("rested_eyes", "balance", false, false),
    t("weekend_out", "balance", false, true),
    t("fridge_gallery", "create", false, false),
    t("archivist", "create", false, false),
    t("cartographer", "create", false, false),
    t("writer", "create", false, false),
    t("composer", "create", false, false),
    t("why", "create", false, false),
    t("polyglot", "create", false, false),
    t("champion_password", "safe", false, false),
    t("web_agent", "safe", false, true),
    t("thanks", "kindness", false, false),
    t("birthday_card", "kindness", false, false),
    t("team", "kindness", false, false),
    t("astronaut", "world", false, false),
    t("globetrotter", "world", false, false),
    t("world_musician", "world", false, false),
    t("nature_watcher", "world", false, false),
    t("bookworm", "world", false, false),
    t("planner", "organised", false, false),
    t("tidy", "organised", false, false),
    t("first_snow", "seasons", false, true),
    t("halloween", "seasons", false, true),
    t("earth_day", "seasons", false, true),
    t("holidays", "seasons", false, true),
    t("detective", "surprise", true, false),
    t("quick_change", "surprise", true, false),
    t("computer_birthday", "surprise", true, true),
    t("wise_owl", "surprise", true, false),
    t("shooting_stars", "surprise", true, true),
    t("school_day", "surprise", true, true),
];

/// The parent's newest trophy for the child's login screen, kept beside the
/// looks the greeter reads (`/var/lib/shiny/looks/notes/<user>.json`, root's,
/// so no account can write it).
pub fn note_path(root: &Path, user: &str) -> PathBuf {
    root.join("var/lib/shiny/looks/notes").join(format!("{user}.json"))
}

/// What the login screen shows: the newest given trophy, or nothing.
pub fn note(st: &State) -> Option<serde_json::Value> {
    let g = st.given.iter().max_by_key(|g| g.last_at.max(g.at))?;
    Some(serde_json::json!({
        "icon": g.icon,
        "name": g.name,
        "message": g.message,
        "at": g.last_at.max(g.at),
    }))
}

pub fn find(id: &str) -> Option<&'static Trophy> {
    CATALOGUE.iter().find(|t| t.id == id)
}

/// Events a child's server may report. Each value is checked by [`event`].
pub const EVENTS: &[&str] = &[
    "signout", "blocked", "eye_break", "why", "thanks", "language", "theme", "wallpaper", "avatar",
    "about_secret", "print", "print_card", "scan", "route", "place", "earth_view", "continent", "words",
    "song", "radio_country", "book", "tasks_done", "tidy", "quiz_done", "nature_photo",
];

/// The pictures a parent picks from for a trophy of their own.
pub const GIVEN_ICONS: &[&str] = &[
    "star", "heart", "trophy", "medal", "crown", "rocket", "book", "pencil", "music", "palette", "sun",
    "moon", "flower", "tree", "paw", "ball", "bike", "home", "broom", "tooth", "chef", "gift", "smile",
    "rainbow",
];

/// How many of each thing make the trophy.
const WHY_QUESTIONS: u32 = 20;
const THANK_YOUS: u32 = 10;
const EYE_BREAKS: u32 = 10;
const WRITER_WORDS: u32 = 300;
const PLACES: usize = 10;
const CONTINENTS: usize = 7;
const RADIO_COUNTRIES: usize = 5;
const BOOKS: usize = 5;
const LANGUAGES: usize = 3;
const SOME_LEFT_MINUTES: u32 = 15;
const SOME_LEFT_DAYS: usize = 5;
const BEDTIME_DAYS: usize = 7;
const WEEKEND_MINUTES: u32 = 30;
/// A blocked page (or a refused sign-in at bedtime) not tried again within
/// this long counts as taken calmly.
const CALM_SECONDS: i64 = 600;
const KEEP_DAY_FACTS: usize = 62;
const MAX_SET: usize = 64;
const MAX_GIVEN: usize = 100;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Earned {
    pub at: i64,
    pub count: u32,
}

/// A trophy the parent made and gave.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Given {
    pub id: u32,
    pub icon: String,
    pub name: String,
    pub message: String,
    pub count: u32,
    pub at: i64,
    pub last_at: i64,
}

/// What happened on one day, kept for the time trophies.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct DayFacts {
    pub minutes: u32,
    pub limit: Option<u32>,
    pub bedtime_set: bool,
    /// The bedtime lock came up while the computer was in use.
    pub bedtime_hit: bool,
    /// Signed out or locked with time still left.
    pub stopped_early: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct State {
    pub version: u32,
    /// The first day trophies were counted (`YYYY-MM-DD`).
    pub since: String,
    pub earned: BTreeMap<String, Earned>,
    pub given: Vec<Given>,
    /// The child lets the parent see the earned trophies.
    pub share: bool,
    /// Earned or given since the child last looked: `<id>` or `given:<n>`.
    pub fresh: Vec<String>,
    pub counters: BTreeMap<String, u32>,
    pub sets: BTreeMap<String, BTreeSet<String>>,
    pub days: BTreeMap<String, DayFacts>,
    /// Days already counted as free days.
    pub free_days: BTreeSet<String>,
    /// Saturdays of weekends already counted.
    pub weekends: BTreeSet<String>,
    /// Blocked pages: (host, when).
    pub blocked: Vec<(String, i64)>,
    /// The age the last birthday trophy was for.
    pub birthday_age: Option<i32>,
    /// Trophy id → the year a seasonal trophy was last earned.
    pub season_year: BTreeMap<String, i32>,
    /// Theme, wallpaper and avatar changes: kind → date.
    pub looks: BTreeMap<String, String>,
    /// The garden widget grows one step each day the child stopped early.
    pub garden: u32,
}

pub fn path(root: &Path, user: &str) -> PathBuf {
    root.join(family::STATE_DIR).join(format!("{user}.trophies.json"))
}

/// Sign-ins refused at bedtime, written by `shiny-auth`.
pub fn tries_path(root: &Path, user: &str) -> PathBuf {
    root.join(family::STATE_DIR).join(format!("{user}.tries.json"))
}

/// The days each account signed in, written by `shiny-auth`.
pub fn logins_path(root: &Path) -> PathBuf {
    root.join(family::STATE_DIR).join("logins.json")
}

pub fn read(root: &Path, user: &str) -> State {
    std::fs::read_to_string(path(root, user)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

pub fn read_tries(root: &Path, user: &str) -> Vec<i64> {
    std::fs::read_to_string(tries_path(root, user)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

pub type Logins = BTreeMap<String, BTreeSet<String>>;

pub fn read_logins(root: &Path) -> Logins {
    std::fs::read_to_string(logins_path(root)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

/// `shiny-auth`: a refused sign-in at bedtime (the last 20 kept).
#[allow(dead_code)]
pub fn note_bedtime_try(tries: &mut Vec<i64>, now: i64) {
    tries.push(now);
    let excess = tries.len().saturating_sub(20);
    tries.drain(..excess);
}

/// `shiny-auth`: an account signed in today (the last 14 days kept).
#[allow(dead_code)]
pub fn note_login(logins: &mut Logins, user: &str, l: &Local) {
    let days = logins.entry(user.to_string()).or_default();
    days.insert(l.date.clone());
    while days.len() > 14 {
        let first = days.iter().next().cloned();
        if let Some(first) = first {
            days.remove(&first);
        }
    }
}

/// The date `offset` days from today (negative = past).
fn date_from(l: &Local, offset: i64) -> String {
    family::local(l.midnight - 43_200 + offset * 86_400).date
}

impl State {
    #[cfg(test)]
    fn has(&self, id: &str) -> bool {
        self.earned.contains_key(id)
    }

    fn award(&mut self, id: &str, now: i64, out: &mut Vec<String>) {
        let Some(trophy) = find(id) else { return };
        let e = self.earned.entry(id.to_string()).or_default();
        if e.count > 0 && !trophy.repeat {
            return;
        }
        if e.count == 0 {
            e.at = now;
        }
        e.count = e.count.saturating_add(1);
        out.push(id.to_string());
        if !self.fresh.iter().any(|f| f == id) {
            self.fresh.push(id.to_string());
        }
    }

    fn count(&self, key: &str) -> u32 {
        self.counters.get(key).copied().unwrap_or(0)
    }

    fn set_len(&self, key: &str) -> usize {
        self.sets.get(key).map(|s| s.len()).unwrap_or(0)
    }

    fn add_to_set(&mut self, key: &str, value: &str) {
        let set = self.sets.entry(key.to_string()).or_default();
        if set.len() < MAX_SET {
            set.insert(value.to_string());
        }
    }

    /// A day's facts; call `trim_days` after.
    fn day(&mut self, date: &str) -> &mut DayFacts {
        self.days.entry(date.to_string()).or_default()
    }

    fn trim_days(&mut self) {
        while self.days.len() > KEEP_DAY_FACTS {
            let first = self.days.keys().next().cloned();
            if let Some(first) = first {
                self.days.remove(&first);
            }
        }
        while self.free_days.len() > 400 {
            let first = self.free_days.iter().next().cloned();
            if let Some(first) = first {
                self.free_days.remove(&first);
            }
        }
        while self.weekends.len() > 120 {
            let first = self.weekends.iter().next().cloned();
            if let Some(first) = first {
                self.weekends.remove(&first);
            }
        }
    }
}

/// What the time and age trophies need besides the state.
pub struct Context<'a> {
    pub rules: &'a Rules,
    pub usage: &'a Usage,
    pub l: &'a Local,
    pub now: i64,
    /// Refused sign-ins at bedtime.
    pub tries: &'a [i64],
    /// Administrators' sign-in days (for "Team").
    pub admin_logins: Vec<&'a BTreeSet<String>>,
}

fn minutes_on(st: &State, usage: &Usage, date: &str) -> u32 {
    usage.days.get(date).map(|d| d.minutes).or_else(|| st.days.get(date).map(|d| d.minutes)).unwrap_or(0)
}

/// Recompute the trophies that follow from time, age and dates. Returns
/// the newly earned ids.
pub fn evaluate(st: &mut State, cx: &Context) -> Vec<String> {
    let mut out = Vec::new();
    let (l, now) = (cx.l, cx.now);
    st.version = 1;
    if st.since.is_empty() {
        st.since = l.date.clone();
    }

    // Today's facts, from the counters the helper keeps.
    let status = family::status(cx.rules, cx.usage, l, now);
    let today = st.day(&l.date);
    today.minutes = status.used_minutes;
    today.limit = status.limit_minutes;
    today.bedtime_set = cx.rules.time.bedtime.len() == 2;
    st.trim_days();

    // Growing up.
    if let Some(age) = family::age(&cx.rules.born, l.year, l.month) {
        if age >= 9 {
            st.award("explorer", now, &mut out);
        }
        if age >= 13 {
            st.award("navigator", now, &mut out);
            st.award("house_keys", now, &mut out);
        }
        if age >= 18 {
            st.award("diploma", now, &mut out);
        }
        let birth_month = family::parse_born(&cx.rules.born).map(|(_, m)| m);
        if st.birthday_age.is_none() {
            st.birthday_age = Some(if birth_month == Some(l.month) { age - 1 } else { age });
        }
        if birth_month == Some(l.month) && st.birthday_age.is_some_and(|a| a < age) {
            st.birthday_age = Some(age);
            st.award("birthday", now, &mut out);
        }
    }

    // Free days and quiet weekends: past days after the first one counted.
    for k in 1..=7 {
        let date = date_from(l, -k);
        if date <= st.since || st.free_days.contains(&date) {
            continue;
        }
        if minutes_on(st, cx.usage, &date) == 0 {
            st.free_days.insert(date.clone());
            st.award("free_day", now, &mut out);
            if date.ends_with("-04-22") {
                st.award("earth_day", now, &mut out);
            }
            if !cx.admin_logins.is_empty() && cx.admin_logins.iter().any(|days| !days.contains(&date)) {
                st.award("team", now, &mut out);
            }
        }
    }
    // The last finished weekend: today's weekday says how far back Saturday is.
    let back_to_saturday = match l.weekday {
        0 => 8, // Sunday: the weekend before, today is not over
        w => (w as i64) + 1,
    };
    let saturday = date_from(l, -back_to_saturday);
    let sunday = date_from(l, -back_to_saturday + 1);
    if saturday > st.since && !st.weekends.contains(&saturday) {
        st.weekends.insert(saturday.clone());
        if minutes_on(st, cx.usage, &saturday) + minutes_on(st, cx.usage, &sunday) < WEEKEND_MINUTES {
            st.award("weekend_out", now, &mut out);
        }
    }

    // Kept rules, counted over past days (never a streak).
    let month = &l.date[..7];
    let some_left = st
        .days
        .iter()
        .filter(|(d, _)| d.starts_with(month) && **d < l.date)
        .filter(|(_, f)| f.minutes > 0 && f.limit.is_some_and(|lim| lim >= f.minutes + SOME_LEFT_MINUTES))
        .count();
    if some_left >= SOME_LEFT_DAYS {
        st.award("some_left", now, &mut out);
    }
    let on_time = st.days.iter().filter(|(d, f)| **d < l.date && f.bedtime_set && f.minutes > 0 && !f.bedtime_hit).count();
    if on_time >= BEDTIME_DAYS {
        st.award("bedtime_on_time", now, &mut out);
    }
    if calm(&st.blocked.iter().map(|(h, at)| (h.as_str(), *at)).collect::<Vec<_>>(), now) {
        st.award("wise", now, &mut out);
    }
    if calm(&cx.tries.iter().map(|at| ("", *at)).collect::<Vec<_>>(), now) {
        st.award("wise_owl", now, &mut out);
    }

    // Dates, while the computer is in use.
    if status.used_minutes > 0 {
        let md = &l.date[5..];
        let seasonal: &[(&str, bool)] = &[
            ("first_snow", md == "12-01"),
            ("halloween", md == "10-31"),
            ("shooting_stars", md == "08-10"),
            ("holidays", l.month == 7),
            ("school_day", l.month == 9 && (1..=5).contains(&l.weekday)),
        ];
        for (id, today) in seasonal {
            if *today && st.season_year.get(*id) != Some(&l.year) {
                st.season_year.insert(id.to_string(), l.year);
                st.award(id, now, &mut out);
            }
        }
        if let Some(rest) = st.since.get(4..) {
            let since_year: i32 = st.since.get(..4).and_then(|y| y.parse().ok()).unwrap_or(l.year);
            let years = l.year - since_year - i32::from(&l.date[4..] < rest);
            let counted = st.earned.get("computer_birthday").map(|e| e.count as i32).unwrap_or(0);
            if years > counted {
                st.award("computer_birthday", now, &mut out);
            }
        }
    }
    out
}

/// A blocked page (or refused sign-in) older than the calm time, with no
/// other try of the same thing close to it, before or after.
fn calm(entries: &[(&str, i64)], now: i64) -> bool {
    entries.iter().enumerate().any(|(i, (what, at))| {
        now - at >= CALM_SECONDS
            && !entries
                .iter()
                .enumerate()
                .any(|(j, (w, other))| j != i && w == what && (other - at).abs() < CALM_SECONDS)
    })
}

/// One reported event. `Err` for an unknown event or a bad value.
pub fn event(st: &mut State, name: &str, value: &str, cx: &Context) -> Result<Vec<String>, String> {
    if !EVENTS.contains(&name) {
        return Err("unknown event".into());
    }
    let value = value.trim();
    if value.len() > 64 || value.chars().any(|c| c.is_control()) {
        return Err("bad value".into());
    }
    let short = |v: &str| v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'));
    let (l, now) = (cx.l, cx.now);
    let mut out = Vec::new();
    match name {
        "signout" => {
            let status = family::status(cx.rules, cx.usage, l, now);
            let early = status.used_minutes > 0 && matches!(status.state, "ok" | "warn");
            if early {
                let day = st.day(&l.date);
                if !day.stopped_early {
                    day.stopped_early = true;
                    st.garden = st.garden.saturating_add(1);
                }
                st.award("switched_off", now, &mut out);
            }
        }
        "blocked" => {
            if !family::valid_domain(&value.to_ascii_lowercase()) {
                return Err("not a site".into());
            }
            st.blocked.push((value.to_ascii_lowercase(), now));
            let excess = st.blocked.len().saturating_sub(20);
            st.blocked.drain(..excess);
        }
        "eye_break" | "why" | "thanks" | "words" => {
            let n = if name == "words" {
                value.parse::<u32>().map_err(|_| "a number".to_string())?
            } else {
                st.count(name).saturating_add(1)
            };
            let key = name.to_string();
            let best = st.count(&key).max(n);
            st.counters.insert(key, best);
            match name {
                "eye_break" if best >= EYE_BREAKS => st.award("rested_eyes", now, &mut out),
                "why" if best >= WHY_QUESTIONS => st.award("why", now, &mut out),
                "thanks" if best >= THANK_YOUS => st.award("thanks", now, &mut out),
                "words" if best >= WRITER_WORDS => st.award("writer", now, &mut out),
                _ => {}
            }
        }
        "language" | "place" | "continent" | "radio_country" | "book" => {
            if value.is_empty() || !short(value) {
                return Err("bad value".into());
            }
            st.add_to_set(name, &value.to_ascii_lowercase());
            let n = st.set_len(name);
            match name {
                "language" if n >= LANGUAGES => st.award("polyglot", now, &mut out),
                "place" if n >= PLACES => st.award("cartographer", now, &mut out),
                "continent" if n >= CONTINENTS => st.award("globetrotter", now, &mut out),
                "radio_country" if n >= RADIO_COUNTRIES => st.award("world_musician", now, &mut out),
                "book" if n >= BOOKS => st.award("bookworm", now, &mut out),
                _ => {}
            }
        }
        "theme" | "wallpaper" | "avatar" => {
            st.looks.insert(name.to_string(), l.date.clone());
            if ["theme", "wallpaper", "avatar"].iter().all(|k| st.looks.get(*k) == Some(&l.date)) {
                st.award("quick_change", now, &mut out);
            }
        }
        "print" if value == "image" => st.award("fridge_gallery", now, &mut out),
        "print" => {}
        other => {
            let id = match other {
                "about_secret" => "detective",
                "print_card" => "birthday_card",
                "scan" => "archivist",
                "route" => "cartographer",
                "earth_view" => "astronaut",
                "song" => "composer",
                "tasks_done" => "planner",
                "tidy" => "tidy",
                "quiz_done" => "web_agent",
                "nature_photo" => "nature_watcher",
                _ => return Err("unknown event".into()),
            };
            if id == "web_agent" {
                // Once a month: finishing the quiz is what counts.
                let month: i32 = l.year * 100 + l.month as i32;
                if st.season_year.get("web_agent") == Some(&month) {
                    return Ok(out);
                }
                st.season_year.insert("web_agent".into(), month);
            }
            st.award(id, now, &mut out);
        }
    }
    st.trim_days();
    out.extend(evaluate(st, cx));
    Ok(out)
}

/// The bedtime lock came up while the computer was in use (from a tick).
pub fn note_bedtime_hit(st: &mut State, l: &Local) {
    st.day(&l.date).bedtime_hit = true;
    st.trim_days();
}

/// A strong password changed by the child itself.
pub fn note_password(st: &mut State, password: &str, now: i64) -> Vec<String> {
    let mut out = Vec::new();
    let classes = [
        password.chars().any(|c| c.is_lowercase()),
        password.chars().any(|c| c.is_uppercase()),
        password.chars().any(|c| c.is_ascii_digit()),
        password.chars().any(|c| !c.is_alphanumeric()),
    ]
    .iter()
    .filter(|b| **b)
    .count();
    if password.chars().count() >= 12 && classes >= 3 {
        st.award("champion_password", now, &mut out);
    }
    out
}

/// A parent's own trophy: a picture from [`GIVEN_ICONS`], a name and an
/// optional message. Giving the same name and picture again counts it up.
pub fn give(st: &mut State, icon: &str, name: &str, message: &str, now: i64) -> Result<u32, String> {
    if !GIVEN_ICONS.contains(&icon) {
        return Err("unknown picture".into());
    }
    let name = name.trim();
    let message = message.trim();
    if name.is_empty() || name.chars().count() > 40 || name.chars().any(|c| c.is_control()) {
        return Err("the name is 1 to 40 characters".into());
    }
    if message.chars().count() > 200 || message.chars().any(|c| c.is_control() && c != '\n') {
        return Err("the message is at most 200 characters".into());
    }
    if let Some(g) = st.given.iter_mut().find(|g| g.icon == icon && g.name == name) {
        g.count = g.count.saturating_add(1);
        g.last_at = now;
        g.message = message.to_string();
        let id = g.id;
        st.fresh.push(format!("given:{id}"));
        return Ok(id);
    }
    if st.given.len() >= MAX_GIVEN {
        return Err("too many trophies".into());
    }
    let id = st.given.iter().map(|g| g.id).max().unwrap_or(0) + 1;
    st.given.push(Given {
        id,
        icon: icon.into(),
        name: name.into(),
        message: message.into(),
        count: 1,
        at: now,
        last_at: now,
    });
    st.fresh.push(format!("given:{id}"));
    Ok(id)
}

/// Give a parent's trophy once more.
pub fn give_again(st: &mut State, id: u32, now: i64) -> Result<(), String> {
    let g = st.given.iter_mut().find(|g| g.id == id).ok_or("no such trophy")?;
    g.count = g.count.saturating_add(1);
    g.last_at = now;
    st.fresh.push(format!("given:{id}"));
    Ok(())
}

/// Undo the last giving of a parent's trophy (the whole trophy when it was
/// given once).
pub fn take_back(st: &mut State, id: u32) -> Result<(), String> {
    let i = st.given.iter().position(|g| g.id == id).ok_or("no such trophy")?;
    if st.given[i].count > 1 {
        st.given[i].count -= 1;
    } else {
        st.given.remove(i);
        st.fresh.retain(|f| f != &format!("given:{id}"));
    }
    Ok(())
}

/// The child's view: earned and given trophies, the catalogue with what is
/// still to find (hidden ones without their id), the garden.
pub fn view(st: &State, for_parent: bool) -> serde_json::Value {
    let catalogue: Vec<serde_json::Value> = CATALOGUE
        .iter()
        .filter_map(|t| {
            let earned = st.earned.get(t.id);
            if for_parent && earned.is_none() {
                return None;
            }
            Some(match earned {
                Some(e) => serde_json::json!({ "id": t.id, "group": t.group, "earned": true, "at": e.at, "count": e.count }),
                None if t.hidden => serde_json::json!({ "id": null, "group": t.group, "earned": false }),
                None => serde_json::json!({ "id": t.id, "group": t.group, "earned": false }),
            })
        })
        .collect();
    serde_json::json!({
        "trophies": if for_parent && !st.share { serde_json::Value::Null } else { serde_json::json!(catalogue) },
        "given": st.given,
        "share": st.share,
        "garden": st.garden,
        "fresh": if for_parent { serde_json::json!([]) } else { serde_json::json!(st.fresh) },
        "earned_count": st.earned.len(),
        "total": CATALOGUE.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = 86_400;
    // 2026-03-04 12:00 UTC: Wednesday 4 March in any time zone within ±11 h.
    const WED: i64 = 1_772_625_600;

    fn rules(born: &str) -> Rules {
        let mut r = Rules::new_child(born, "IT", "9-12");
        r.time.daily_minutes = 60;
        r
    }

    fn run(st: &mut State, r: &Rules, usage: &Usage, now: i64) -> Vec<String> {
        let l = family::local(now);
        let cx = Context { rules: r, usage, l: &l, now, tries: &[], admin_logins: vec![] };
        evaluate(st, &cx)
    }

    fn ev(st: &mut State, r: &Rules, usage: &Usage, now: i64, name: &str, value: &str) -> Vec<String> {
        let l = family::local(now);
        let cx = Context { rules: r, usage, l: &l, now, tries: &[], admin_logins: vec![] };
        event(st, name, value, &cx).unwrap()
    }

    fn used(usage: &mut Usage, now: i64, minutes: u32) {
        let date = family::local(now).date;
        usage.days.entry(date).or_default().minutes = minutes;
    }

    #[test]
    fn age_trophies_and_a_birthday() {
        let r = rules("2016-03");
        let mut st = State::default();
        let mut usage = Usage::default();
        used(&mut usage, WED, 5);
        let got = run(&mut st, &r, &usage, WED);
        assert!(got.contains(&"explorer".to_string()));
        assert!(got.contains(&"birthday".to_string()), "first seen in the birth month: {got:?}");
        assert!(!run(&mut st, &r, &usage, WED + 60).contains(&"birthday".to_string()), "once a year");
        assert!(!st.has("navigator"));
    }

    #[test]
    fn a_free_day_counts_only_after_the_first_day() {
        let r = rules("2016-08");
        let mut st = State::default();
        let mut usage = Usage::default();
        used(&mut usage, WED, 10);
        run(&mut st, &r, &usage, WED);
        assert!(!st.has("free_day"), "days before the first one are not free days");
        // Thursday unused, Friday used.
        used(&mut usage, WED + 2 * DAY, 20);
        let got = run(&mut st, &r, &usage, WED + 2 * DAY);
        assert!(got.contains(&"free_day".to_string()), "{got:?}");
        assert!(run(&mut st, &r, &usage, WED + 2 * DAY + 60).is_empty() || !st.fresh.is_empty());
        assert_eq!(st.earned["free_day"].count, 1, "the same day counts once");
    }

    #[test]
    fn stopping_early_grows_the_garden_once_a_day() {
        let r = rules("2016-08");
        let mut st = State::default();
        let mut usage = Usage::default();
        used(&mut usage, WED, 10);
        let got = ev(&mut st, &r, &usage, WED, "signout", "");
        assert!(got.contains(&"switched_off".to_string()));
        ev(&mut st, &r, &usage, WED + 60, "signout", "");
        assert_eq!(st.garden, 1);
        // With no time left it is not stopping early.
        used(&mut usage, WED + DAY, 60);
        ev(&mut st, &r, &usage, WED + DAY, "signout", "");
        assert_eq!(st.garden, 1);
    }

    #[test]
    fn counters_sets_and_quick_change() {
        let r = rules("2016-08");
        let mut st = State::default();
        let usage = Usage::default();
        for _ in 0..19 {
            assert!(!ev(&mut st, &r, &usage, WED, "why", "").contains(&"why".to_string()));
        }
        assert!(ev(&mut st, &r, &usage, WED, "why", "").contains(&"why".to_string()));
        for lang in ["it", "en"] {
            ev(&mut st, &r, &usage, WED, "language", lang);
        }
        ev(&mut st, &r, &usage, WED, "language", "en");
        assert!(!st.has("polyglot"), "two distinct languages");
        ev(&mut st, &r, &usage, WED, "language", "fr");
        assert!(st.has("polyglot"));
        ev(&mut st, &r, &usage, WED, "theme", "");
        ev(&mut st, &r, &usage, WED, "wallpaper", "");
        assert!(!st.has("quick_change"));
        ev(&mut st, &r, &usage, WED + DAY, "avatar", "");
        assert!(!st.has("quick_change"), "not the same day");
        ev(&mut st, &r, &usage, WED + DAY, "theme", "");
        ev(&mut st, &r, &usage, WED + DAY, "wallpaper", "");
        assert!(st.has("quick_change"));
        assert!(ev(&mut st, &r, &usage, WED, "words", "120").is_empty());
        assert!(ev(&mut st, &r, &usage, WED, "words", "320").contains(&"writer".to_string()));
    }

    #[test]
    fn bad_events_are_refused() {
        let r = rules("2016-08");
        let mut st = State::default();
        let usage = Usage::default();
        let l = family::local(WED);
        let cx = Context { rules: &r, usage: &usage, l: &l, now: WED, tries: &[], admin_logins: vec![] };
        assert!(event(&mut st, "minutes", "60", &cx).is_err());
        assert!(event(&mut st, "language", "../../etc", &cx).is_err());
        assert!(event(&mut st, "blocked", "not a site", &cx).is_err());
        assert!(event(&mut st, "words", "lots", &cx).is_err());
    }

    #[test]
    fn a_blocked_page_taken_calmly() {
        let r = rules("2016-08");
        let mut st = State::default();
        let usage = Usage::default();
        ev(&mut st, &r, &usage, WED, "blocked", "games.example.com");
        ev(&mut st, &r, &usage, WED + 60, "blocked", "games.example.com");
        assert!(run(&mut st, &r, &usage, WED + 700).is_empty(), "tried again right away");
        ev(&mut st, &r, &usage, WED + 2000, "blocked", "video.example.com");
        assert!(run(&mut st, &r, &usage, WED + 2700).contains(&"wise".to_string()));
    }

    #[test]
    fn seasons_once_a_year_while_in_use() {
        let r = rules("2016-08");
        let mut st = State::default();
        let mut usage = Usage::default();
        let halloween = 1_793_448_000; // 2026-10-31 12:00 UTC
        assert!(!run(&mut st, &r, &usage, halloween).contains(&"halloween".to_string()), "not in use");
        used(&mut usage, halloween, 3);
        assert!(run(&mut st, &r, &usage, halloween).contains(&"halloween".to_string()));
        assert!(!run(&mut st, &r, &usage, halloween + 60).contains(&"halloween".to_string()));
    }

    #[test]
    fn parents_trophies_count_up_and_undo() {
        let mut st = State::default();
        let id = give(&mut st, "star", "Homework done", "Well done!", 10).unwrap();
        assert_eq!(give(&mut st, "star", "Homework done", "", 20).unwrap(), id);
        assert_eq!(st.given[0].count, 2);
        take_back(&mut st, id).unwrap();
        assert_eq!(st.given[0].count, 1);
        take_back(&mut st, id).unwrap();
        assert!(st.given.is_empty());
        assert!(give(&mut st, "skull", "x", "", 1).is_err());
        assert!(give(&mut st, "star", "", "", 1).is_err());
        assert!(give(&mut st, "star", &"x".repeat(41), "", 1).is_err());
    }

    #[test]
    fn the_parent_sees_only_what_is_shared() {
        let mut st = State::default();
        st.earned.insert("why".into(), Earned { at: 1, count: 1 });
        assert!(view(&st, true)["trophies"].is_null());
        st.share = true;
        assert_eq!(view(&st, true)["trophies"].as_array().unwrap().len(), 1);
        let child = view(&st, false);
        let all = child["trophies"].as_array().unwrap();
        assert_eq!(all.len(), CATALOGUE.len());
        assert!(all.iter().any(|t| t["id"].is_null()), "hidden trophies have no id");
    }

    #[test]
    fn a_strong_password() {
        let mut st = State::default();
        assert!(note_password(&mut st, "short1A", 1).is_empty());
        assert_eq!(note_password(&mut st, "Correct-horse-42", 1), vec!["champion_password"]);
    }
}
