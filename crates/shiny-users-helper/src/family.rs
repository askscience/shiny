//! Family rules for child accounts: the file format, the age bands and their
//! starting values, screen time and bedtime.
//!
//! The rules live in root-owned files outside the child's home, so nothing the
//! child can write changes them:
//!   * `/etc/liteaura/family/<user>.json` (0644): the rules, written only by
//!     `shiny-users-helper` for an administrator; read by the child's server
//!     and shell and by `shiny-auth`;
//!   * `/var/lib/liteaura/family/<user>.json` (0600): screen time counters,
//!     kept by the helper from the child's server's ticks.
//!
//! Shared with `shiny-auth` (`#[path]`), which only reads: keep this file to
//! `serde`, `serde_json`, `libc` and `std`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const RULES_DIR: &str = "etc/liteaura/family";
pub const STATE_DIR: &str = "var/lib/liteaura/family";

/// Web categories the rules can block (mapped to the open lists by the shell).
pub const CATEGORIES: &[&str] = &[
    "adult", "gambling", "dating", "violence", "drugs", "weapons", "social", "chat", "games", "phishing",
];
/// Legal rules a parent can consent to (the country table names them).
pub const CONSENT_RULES: &[&str] = &["social"];
/// What an exception can allow.
pub const EXCEPTION_KINDS: &[&str] = &["site", "app", "social", "minutes", "bedtime"];

/// Minutes before the end of the day's time when the child is warned.
pub const WARN_MINUTES: u32 = 5;
/// Ticks closer than this are not counted (one per active minute).
pub const TICK_SECONDS: i64 = 50;
/// Activity still reported this long after the time ran out ends the session.
pub const GRACE_SECONDS: i64 = 300;
/// Days of usage kept.
pub const KEEP_DAYS: usize = 8;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Rules {
    pub version: u32,
    /// Month and year of birth, `YYYY-MM`; the age band follows from it.
    pub born: String,
    /// ISO 3166-1 alpha-2 country, for the legal age table.
    pub country: String,
    /// The band the values below were last set for (see [`Rules::follow_band`]).
    pub band: String,
    pub consent: Vec<Consent>,
    pub web: Web,
    pub apps: Apps,
    pub time: Time,
    pub assistant: Assistant,
    pub exceptions: Vec<Exception>,
}

impl Default for Rules {
    fn default() -> Self {
        Self {
            version: 1,
            born: String::new(),
            country: String::new(),
            band: String::new(),
            consent: Vec::new(),
            web: Web::default(),
            apps: Apps::default(),
            time: Time::default(),
            assistant: Assistant { enabled: true },
            exceptions: Vec::new(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Web {
    /// `filter` (categories blocked) or `allowlist` (only `allow`).
    pub mode: String,
    pub categories: Vec<String>,
    /// Family DNS over HTTPS in the child's shell, no fallback.
    pub family_dns: bool,
    pub allow: Vec<String>,
    pub block: Vec<String>,
}

impl Default for Web {
    fn default() -> Self {
        Self { mode: "filter".into(), categories: Vec::new(), family_dns: true, allow: Vec::new(), block: Vec::new() }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Apps {
    /// Plugin ids allowed whatever their rating.
    pub allow: Vec<String>,
    /// Plugin ids hidden whatever their rating.
    pub block: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Time {
    /// 0 = no daily limit.
    pub daily_minutes: u32,
    /// Empty, or `[from, to]` as `HH:MM` (may cross midnight).
    pub bedtime: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Assistant {
    pub enabled: bool,
}

impl Default for Assistant {
    fn default() -> Self {
        Self { enabled: true }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Consent {
    pub rule: String,
    /// The day the parent gave it, `YYYY-MM-DD`.
    pub at: String,
}

/// Something the parent allowed for a while (or always).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Exception {
    /// `site`, `app`, `social`, `minutes` or `bedtime`.
    pub kind: String,
    /// The site or app id; the number of minutes for `minutes`; empty otherwise.
    pub value: String,
    /// Unix seconds it ends; `None` = always.
    pub until: Option<i64>,
    /// Unix seconds it was given.
    pub at: i64,
}

impl Exception {
    pub fn active(&self, now: i64) -> bool {
        self.until.is_none_or(|u| u > now)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Usage {
    /// `YYYY-MM-DD` → that day's use.
    pub days: BTreeMap<String, Day>,
    pub last_tick: i64,
    /// When activity was first seen after the time ran out or at bedtime.
    pub over_since: Option<i64>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Day {
    pub minutes: u32,
    /// Plugin id → minutes in front.
    pub apps: BTreeMap<String, u32>,
}

/// Local calendar facts for one instant.
#[derive(Clone, Debug, PartialEq)]
pub struct Local {
    pub year: i32,
    pub month: u32,
    /// `YYYY-MM-DD`.
    pub date: String,
    pub minute_of_day: u32,
    /// Unix seconds of the next local midnight.
    pub midnight: i64,
    /// Day of the month, 1 to 31.
    pub day: u32,
    /// 0 = Sunday … 6 = Saturday.
    pub weekday: u32,
}

/// The system's local time (`localtime_r`, the machine's time zone).
pub fn local(now: i64) -> Local {
    let t: libc::time_t = now as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::localtime_r(&t, &mut tm) };
    let minute_of_day = (tm.tm_hour * 60 + tm.tm_min) as u32;
    let into_day = minute_of_day as i64 * 60 + tm.tm_sec as i64;
    Local {
        year: tm.tm_year + 1900,
        month: (tm.tm_mon + 1) as u32,
        date: format!("{:04}-{:02}-{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday),
        minute_of_day,
        midnight: now - into_day + 86_400,
        day: tm.tm_mday as u32,
        weekday: tm.tm_wday as u32,
    }
}

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// `YYYY-MM` → (year, month).
pub fn parse_born(born: &str) -> Option<(i32, u32)> {
    let (y, m) = born.split_once('-')?;
    if y.len() != 4 || m.len() != 2 {
        return None;
    }
    let y: i32 = y.parse().ok()?;
    let m: u32 = m.parse().ok()?;
    (1900..=9999).contains(&y).then_some(())?;
    (1..=12).contains(&m).then_some((y, m))
}

/// Whole years of age in the given month (the birthday month counts).
pub fn age(born: &str, year: i32, month: u32) -> Option<i32> {
    let (by, bm) = parse_born(born)?;
    let months = (year * 12 + month as i32) - (by * 12 + bm as i32);
    (months >= 0).then_some(months / 12)
}

/// `under-9`, `9-12` or `13-17`; `None` from 18 on (or a birth in the future).
pub fn band_for_age(age: i32) -> Option<&'static str> {
    match age {
        0..=8 => Some("under-9"),
        9..=12 => Some("9-12"),
        13..=17 => Some("13-17"),
        _ => None,
    }
}

/// The starting values of a band.
pub struct Defaults {
    pub mode: &'static str,
    pub categories: &'static [&'static str],
    pub daily_minutes: u32,
    pub bedtime: [&'static str; 2],
    pub apps_block: &'static [&'static str],
}

pub fn defaults(band: &str) -> Defaults {
    match band {
        "under-9" => Defaults {
            mode: "allowlist",
            categories: &[
                "adult", "gambling", "dating", "violence", "drugs", "weapons", "social", "chat", "games", "phishing",
            ],
            daily_minutes: 60,
            bedtime: ["20:00", "07:00"],
            apps_block: &["mail"],
        },
        "9-12" => Defaults {
            mode: "filter",
            categories: &["adult", "gambling", "dating", "violence", "drugs", "weapons", "chat", "phishing"],
            daily_minutes: 120,
            bedtime: ["21:00", "07:00"],
            apps_block: &["mail"],
        },
        _ => Defaults {
            mode: "filter",
            categories: &["adult", "gambling", "drugs", "phishing"],
            daily_minutes: 0,
            bedtime: ["23:00", "06:30"],
            apps_block: &[],
        },
    }
}

fn strings(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

impl Rules {
    /// A child's first rules: the band's starting values.
    pub fn new_child(born: &str, country: &str, band: &str) -> Self {
        let d = defaults(band);
        Self {
            born: born.into(),
            country: country.into(),
            band: band.into(),
            web: Web { mode: d.mode.into(), categories: strings(d.categories), ..Web::default() },
            apps: Apps { allow: Vec::new(), block: strings(d.apps_block) },
            time: Time { daily_minutes: d.daily_minutes, bedtime: strings(&d.bedtime) },
            ..Self::default()
        }
    }

    /// The band for this month, or `None` once the child is 18.
    pub fn current_band(&self, l: &Local) -> Option<&'static str> {
        band_for_age(age(&self.born, l.year, l.month)?)
    }

    /// When the child moved to another band (a birthday), each value still at
    /// the old band's starting value takes the new band's; what the parent
    /// set by hand stays. Returns whether anything changed.
    pub fn follow_band(&mut self, l: &Local) -> bool {
        let Some(new) = self.current_band(l) else { return false };
        if self.band == new {
            return false;
        }
        if self.band.is_empty() {
            self.band = new.into();
            return true;
        }
        let (old, next) = (defaults(&self.band), defaults(new));
        if self.web.mode == old.mode {
            self.web.mode = next.mode.into();
        }
        if self.web.categories == strings(old.categories) {
            self.web.categories = strings(next.categories);
        }
        if self.time.daily_minutes == old.daily_minutes {
            self.time.daily_minutes = next.daily_minutes;
        }
        if self.time.bedtime == strings(&old.bedtime) {
            self.time.bedtime = strings(&next.bedtime);
        }
        if self.apps.block == strings(old.apps_block) {
            self.apps.block = strings(next.apps_block);
        }
        self.band = new.into();
        true
    }

    /// Check everything a parent (through the server) can send. `l` is today.
    pub fn validate(&self, l: &Local) -> Result<(), String> {
        if parse_born(&self.born).is_none() {
            return Err("the date of birth must be YYYY-MM".into());
        }
        if self.current_band(l).is_none() {
            return Err("a child account is for someone under 18".into());
        }
        if !valid_country(&self.country) {
            return Err("the country must be a two-letter code".into());
        }
        if !matches!(self.web.mode.as_str(), "filter" | "allowlist") {
            return Err("unknown web mode".into());
        }
        if let Some(c) = self.web.categories.iter().find(|c| !CATEGORIES.contains(&c.as_str())) {
            return Err(format!("unknown web category `{}`", shown(c)));
        }
        for list in [&self.web.allow, &self.web.block] {
            if list.len() > 500 {
                return Err("too many sites".into());
            }
            if let Some(d) = list.iter().find(|d| !valid_domain(d)) {
                return Err(format!("not a site name: `{}`", shown(d)));
            }
        }
        for list in [&self.apps.allow, &self.apps.block] {
            if list.len() > 200 {
                return Err("too many apps".into());
            }
            if let Some(a) = list.iter().find(|a| !valid_app(a)) {
                return Err(format!("not an app id: `{}`", shown(a)));
            }
        }
        if self.time.daily_minutes > 1440 {
            return Err("the daily time is at most 24 hours".into());
        }
        match self.time.bedtime.as_slice() {
            [] => {}
            [from, to] if clock(from).is_some() && clock(to).is_some() && from != to => {}
            _ => return Err("bedtime is two different times, HH:MM".into()),
        }
        if self.consent.len() > CONSENT_RULES.len()
            || self.consent.iter().any(|c| !CONSENT_RULES.contains(&c.rule.as_str()))
        {
            return Err("unknown consent".into());
        }
        if self.exceptions.len() > 500 {
            return Err("too many exceptions".into());
        }
        Ok(())
    }

    /// The exceptions still running at `now`.
    pub fn active_exceptions(&self, now: i64) -> impl Iterator<Item = &Exception> {
        self.exceptions.iter().filter(move |e| e.active(now))
    }

    /// Forget exceptions that ended.
    pub fn prune(&mut self, now: i64) {
        self.exceptions.retain(|e| e.active(now));
    }
}

/// Where the day stands for a child.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Status {
    pub used_minutes: u32,
    /// Today's limit with the extra minutes the parent gave; `None` = no limit.
    pub limit_minutes: Option<u32>,
    pub left_minutes: Option<u32>,
    pub bedtime: bool,
    /// `ok`, `warn` (a few minutes left), `over` or `bedtime`.
    pub state: &'static str,
}

/// `HH:MM` → minute of the day.
pub fn clock(s: &str) -> Option<u32> {
    let (h, m) = s.split_once(':')?;
    if h.len() != 2 || m.len() != 2 {
        return None;
    }
    let (h, m): (u32, u32) = (h.parse().ok()?, m.parse().ok()?);
    (h < 24 && m < 60).then_some(h * 60 + m)
}

pub fn in_bedtime(bedtime: &[String], minute: u32) -> bool {
    let [from, to] = bedtime else { return false };
    let (Some(from), Some(to)) = (clock(from), clock(to)) else { return false };
    if from < to {
        (from..to).contains(&minute)
    } else {
        minute >= from || minute < to
    }
}

pub fn status(rules: &Rules, usage: &Usage, l: &Local, now: i64) -> Status {
    let used = usage.days.get(&l.date).map(|d| d.minutes).unwrap_or(0);
    let extra: u32 = rules
        .active_exceptions(now)
        .filter(|e| e.kind == "minutes")
        .filter_map(|e| e.value.parse::<u32>().ok())
        .sum();
    let limit = (rules.time.daily_minutes > 0).then(|| rules.time.daily_minutes + extra);
    let left = limit.map(|lim| lim.saturating_sub(used));
    let bedtime_lifted = rules.active_exceptions(now).any(|e| e.kind == "bedtime");
    let bedtime = !bedtime_lifted && in_bedtime(&rules.time.bedtime, l.minute_of_day);
    let state = if bedtime {
        "bedtime"
    } else {
        match left {
            Some(0) => "over",
            Some(n) if n <= WARN_MINUTES => "warn",
            _ => "ok",
        }
    };
    Status { used_minutes: used, limit_minutes: limit, left_minutes: left, bedtime, state }
}

/// Count one active minute (and the app in front). `false` when the tick
/// came too soon after the last one and was not counted.
pub fn count(usage: &mut Usage, l: &Local, now: i64, app: Option<&str>) -> bool {
    if now - usage.last_tick < TICK_SECONDS && now >= usage.last_tick {
        return false;
    }
    usage.last_tick = now;
    let day = usage.days.entry(l.date.clone()).or_default();
    day.minutes = day.minutes.saturating_add(1);
    if let Some(app) = app.filter(|a| valid_app(a)) {
        *day.apps.entry(app.to_string()).or_default() += 1;
    }
    while usage.days.len() > KEEP_DAYS {
        let first = usage.days.keys().next().cloned();
        if let Some(first) = first {
            usage.days.remove(&first);
        }
    }
    true
}

pub fn valid_country(c: &str) -> bool {
    c.len() == 2 && c.bytes().all(|b| b.is_ascii_uppercase())
}

pub fn valid_domain(d: &str) -> bool {
    let d = d.strip_prefix("*.").unwrap_or(d);
    d.len() <= 253
        && d.contains('.')
        && !d.starts_with('.')
        && !d.ends_with('.')
        && !d.contains("..")
        && d.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
}

pub fn valid_app(a: &str) -> bool {
    (1..=64).contains(&a.len())
        && a.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_' || b == b':')
}

fn shown(s: &str) -> String {
    s.chars().take(64).map(|c| if c.is_control() { '?' } else { c }).collect()
}

pub fn rules_path(root: &Path, user: &str) -> PathBuf {
    root.join(RULES_DIR).join(format!("{user}.json"))
}

pub fn usage_path(root: &Path, user: &str) -> PathBuf {
    root.join(STATE_DIR).join(format!("{user}.json"))
}

/// The account's rules, if it is a child's. A file that cannot be read or
/// parsed still makes the account a child's, with the strictest starting
/// values: a broken file must never lift the rules.
pub fn read_rules(root: &Path, user: &str) -> Option<Rules> {
    let path = rules_path(root, user);
    match std::fs::read_to_string(&path) {
        Ok(text) => Some(serde_json::from_str(&text).unwrap_or_else(|_| Rules::new_child("", "", "under-9"))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => Some(Rules::new_child("", "", "under-9")),
    }
}

pub fn read_usage(root: &Path, user: &str) -> Usage {
    std::fs::read_to_string(usage_path(root, user))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// Why `shiny-auth` must not start a session now: `("bedtime" | "time_up", message)`.
pub fn login_block(root: &Path, user: &str, now: i64) -> Option<(&'static str, &'static str)> {
    let rules = read_rules(root, user)?;
    let l = local(now);
    match status(&rules, &read_usage(root, user), &l, now).state {
        "bedtime" => Some(("bedtime", "it is bedtime")),
        "over" => Some(("time_up", "no time left today")),
        _ => None,
    }
}

// ── Apps: OARS content ratings ─────────────────────────────────────────

/// Minimum age per OARS 1.1 key for `none`, `mild`, `moderate`, `intense`,
/// following the OARS → age table AppStream uses (GNOME's parental controls).
const OARS_AGES: &[(&str, [u8; 4])] = &[
    ("violence-cartoon", [0, 3, 4, 6]),
    ("violence-fantasy", [0, 3, 7, 8]),
    ("violence-realistic", [0, 4, 9, 14]),
    ("violence-bloodshed", [0, 9, 11, 18]),
    ("violence-sexual", [0, 18, 18, 18]),
    ("violence-desecration", [0, 3, 7, 13]),
    ("violence-slavery", [0, 7, 13, 18]),
    ("violence-worship", [0, 3, 7, 15]),
    ("drugs-alcohol", [0, 11, 13, 16]),
    ("drugs-narcotics", [0, 12, 14, 17]),
    ("drugs-tobacco", [0, 10, 13, 13]),
    ("sex-nudity", [0, 12, 14, 14]),
    ("sex-themes", [0, 13, 14, 15]),
    ("sex-homosexuality", [0, 13, 14, 15]),
    ("sex-prostitution", [0, 12, 14, 18]),
    ("sex-adultery", [0, 8, 10, 18]),
    ("sex-appearance", [0, 10, 15, 15]),
    ("language-profanity", [0, 8, 11, 14]),
    ("language-humor", [0, 3, 8, 14]),
    ("language-discrimination", [0, 9, 10, 11]),
    ("social-chat", [0, 4, 10, 13]),
    ("social-info", [0, 0, 13, 13]),
    ("social-audio", [0, 15, 15, 15]),
    ("social-location", [0, 13, 13, 13]),
    ("social-contacts", [0, 12, 12, 12]),
    ("money-purchasing", [0, 12, 14, 15]),
    ("money-gambling", [0, 18, 18, 18]),
    ("money-advertising", [0, 0, 0, 0]),
];

/// Plugins a child never gets, whatever the rules say.
pub const NEVER_FOR_CHILDREN: &[&str] = &["terminal", "installer", "updates"];

/// A plugin's `[content_rating]` (OARS 1.1): key → `none|mild|moderate|intense`.
pub type ContentRating = BTreeMap<String, String>;

/// The `[content_rating]` table of a `plugin.toml` text, without `type`.
/// `None` when the plugin declares nothing (hidden for children).
pub fn content_rating_from_toml_lines(text: &str) -> Option<ContentRating> {
    // A tiny reader for one flat table, so this file needs no TOML crate.
    let mut inside = false;
    let mut found = false;
    let mut out = ContentRating::new();
    for line in text.lines() {
        let line = line.split('#').next().unwrap_or("").trim();
        if line.starts_with('[') {
            inside = line == "[content_rating]";
            found |= inside;
            continue;
        }
        if !inside || line.is_empty() {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else { continue };
        let (k, v) = (k.trim().trim_matches('"'), v.trim().trim_matches('"'));
        if k != "type" {
            out.insert(k.to_string(), v.to_string());
        }
    }
    found.then_some(out)
}

/// The youngest age a rating suits. An unknown value counts as `intense`;
/// an unknown key is ignored.
pub fn rating_min_age(rating: &ContentRating) -> u8 {
    rating
        .iter()
        .filter_map(|(k, v)| {
            let ages = OARS_AGES.iter().find(|(key, _)| key == k)?.1;
            let i = match v.as_str() {
                "none" => 0,
                "mild" => 1,
                "moderate" => 2,
                _ => 3,
            };
            Some(ages[i])
        })
        .max()
        .unwrap_or(0)
}

/// Whether a rating describes a social app (talks with or shares with others).
pub fn rating_is_social(rating: &ContentRating) -> bool {
    rating.iter().any(|(k, v)| {
        // Talking with other people; sharing a little profile info is not
        // "social media" in the sense of the laws.
        matches!(k.as_str(), "social-chat" | "social-contacts" | "social-audio") && v != "none"
    })
}

// ── Country rules (social media age laws) ──────────────────────────────

/// `family-rules.json`: per country, the legal rules for minors online.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct LawTable {
    pub version: u32,
    pub updated: String,
    pub countries: BTreeMap<String, Vec<Law>>,
}

/// Where the law table is found, relative to the root: the copy
/// `shiny-users-helper --refresh-lists` took from the signed catalogue, then
/// the one shipped in the package. The newer `updated` wins.
pub const LAW_FILES: &[&str] = &["var/lib/liteaura/family-rules.json", "usr/share/shiny/family-rules.json"];

/// The newest readable law table among `paths` (by `updated`), empty if none.
pub fn read_laws(paths: &[PathBuf]) -> LawTable {
    paths
        .iter()
        .filter_map(|p| std::fs::read_to_string(p).ok())
        .filter_map(|text| serde_json::from_str::<LawTable>(&text).ok())
        .filter(|t| t.version == 1)
        .max_by(|a, b| a.updated.cmp(&b.updated))
        .unwrap_or_default()
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Law {
    /// `social` (social networks).
    pub rule: String,
    /// Full access from this age.
    pub age: u8,
    /// Allowed with a parent's consent from this age; `None` = no consent
    /// exception in the law.
    pub consent_from: Option<u8>,
    /// `YYYY-MM-DD` it applies from.
    pub from: String,
    /// `in_force`, `planned` or `proposed` (only `in_force` applies).
    pub status: String,
    pub source: String,
    #[serde(default)]
    pub note: String,
}

impl LawTable {
    /// The rule in force today for a country, if any.
    pub fn law(&self, country: &str, rule: &str, l: &Local) -> Option<&Law> {
        self.countries
            .get(country)?
            .iter()
            .find(|law| law.rule == rule && law.status == "in_force" && law.from.as_str() <= l.date.as_str())
    }
}

/// Why social apps and sites are blocked for this child now, if they are.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct SocialBlock {
    pub country: String,
    pub law: Law,
    /// The law lets a parent consent at the child's age.
    pub consent_possible: bool,
}

pub fn social_blocked(rules: &Rules, table: &LawTable, l: &Local, now: i64) -> Option<SocialBlock> {
    let law = table.law(&rules.country, "social", l)?;
    let age = age(&rules.born, l.year, l.month)?;
    if age >= law.age as i32 || rules.active_exceptions(now).any(|e| e.kind == "social") {
        return None;
    }
    let consent_possible = law.consent_from.is_some_and(|c| age >= c as i32);
    if consent_possible && rules.consent.iter().any(|c| c.rule == "social") {
        return None;
    }
    Some(SocialBlock { country: rules.country.clone(), law: law.clone(), consent_possible })
}

/// The web categories in force: the rules' own, `social` added by the
/// country's law, `social` removed by a running exception.
pub fn effective_categories(rules: &Rules, table: &LawTable, l: &Local, now: i64) -> Vec<String> {
    let mut cats = rules.web.categories.clone();
    if social_blocked(rules, table, l, now).is_some() && !cats.iter().any(|c| c == "social") {
        cats.push("social".into());
    }
    if rules.active_exceptions(now).any(|e| e.kind == "social") {
        cats.retain(|c| c != "social");
    }
    cats
}

/// Whether a child may use a plugin; `Err` says why not: `system`,
/// `parent`, `unrated`, `age` or `law`.
pub fn plugin_allowed(
    rules: &Rules,
    id: &str,
    rating: Option<&ContentRating>,
    social: Option<&SocialBlock>,
    l: &Local,
    now: i64,
) -> Result<(), &'static str> {
    if NEVER_FOR_CHILDREN.contains(&id) {
        return Err("system");
    }
    if rules.active_exceptions(now).any(|e| e.kind == "app" && e.value == id) {
        return Ok(());
    }
    if rules.apps.block.iter().any(|a| a == id) {
        return Err("parent");
    }
    if rules.apps.allow.iter().any(|a| a == id) {
        return Ok(());
    }
    let Some(rating) = rating else { return Err("unrated") };
    let age = age(&rules.born, l.year, l.month).unwrap_or(0);
    if rating_min_age(rating) as i32 > age {
        return Err("age");
    }
    if social.is_some() && rating_is_social(rating) {
        return Err("law");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn day(date: &str, minute: u32) -> Local {
        let (y, rest) = date.split_once('-').unwrap();
        let m: u32 = rest[..2].parse().unwrap();
        Local { year: y.parse().unwrap(), month: m, date: date.into(), minute_of_day: minute, midnight: 0, day: 1, weekday: 1 }
    }

    #[test]
    fn bands_follow_the_date_of_birth() {
        assert_eq!(age("2015-04", 2026, 3), Some(10));
        assert_eq!(age("2015-04", 2026, 4), Some(11), "the birthday month counts");
        assert_eq!(age("2030-01", 2026, 12), None);
        assert_eq!(band_for_age(8), Some("under-9"));
        assert_eq!(band_for_age(12), Some("9-12"));
        assert_eq!(band_for_age(17), Some("13-17"));
        assert_eq!(band_for_age(18), None);
        assert_eq!(parse_born("2015-4"), None);
        assert_eq!(parse_born("2015-13"), None);
    }

    #[test]
    fn a_birthday_moves_only_the_untouched_values() {
        let mut r = Rules::new_child("2014-01", "IT", "9-12");
        r.time.daily_minutes = 90; // the parent's own choice
        assert!(r.follow_band(&day("2027-01-02", 600)), "13 in January 2027");
        assert_eq!(r.band, "13-17");
        assert_eq!(r.time.daily_minutes, 90, "kept");
        assert_eq!(r.time.bedtime, ["23:00", "06:30"], "moved");
        assert_eq!(r.web.categories, ["adult", "gambling", "drugs", "phishing"]);
        assert!(r.apps.block.is_empty());
        assert!(!r.follow_band(&day("2027-02-01", 600)));
    }

    #[test]
    fn validation() {
        let today = day("2026-12-10", 600);
        let ok = Rules::new_child("2016-05", "IT", "9-12");
        assert_eq!(ok.validate(&today), Ok(()));
        let bad = |f: &dyn Fn(&mut Rules)| {
            let mut r = ok.clone();
            f(&mut r);
            r.validate(&today).is_err()
        };
        assert!(bad(&|r| r.born = "2000-01".into()), "an adult");
        assert!(bad(&|r| r.country = "it".into()));
        assert!(bad(&|r| r.web.categories.push("music".into())));
        assert!(bad(&|r| r.web.allow.push("bad domain".into())));
        assert!(bad(&|r| r.web.allow.push("localhost".into())));
        assert!(bad(&|r| r.apps.block.push("../x".into())));
        assert!(bad(&|r| r.time.daily_minutes = 2000));
        assert!(bad(&|r| r.time.bedtime = vec!["21:00".into()]));
        assert!(bad(&|r| r.time.bedtime = vec!["25:00".into(), "07:00".into()]));
        assert!(bad(&|r| r.consent.push(Consent { rule: "porn".into(), at: String::new() })));
        assert!(!bad(&|r| r.web.allow.push("*.school.example.org".into())));
    }

    #[test]
    fn time_left_bedtime_and_extra_minutes() {
        let mut r = Rules::new_child("2016-05", "IT", "9-12"); // 120 min, 21:00-07:00
        let mut u = Usage::default();
        let l = day("2026-12-10", 15 * 60);
        u.days.insert(l.date.clone(), Day { minutes: 116, apps: Default::default() });
        assert_eq!(status(&r, &u, &l, 1000).state, "warn");
        u.days.get_mut(&l.date).unwrap().minutes = 120;
        assert_eq!(status(&r, &u, &l, 1000).state, "over");
        r.exceptions.push(Exception { kind: "minutes".into(), value: "30".into(), until: Some(2000), at: 900 });
        let s = status(&r, &u, &l, 1000);
        assert_eq!((s.state, s.left_minutes), ("ok", Some(30)));
        assert_eq!(status(&r, &u, &l, 2000).state, "over", "the extra time ended");

        let night = day("2026-12-10", 22 * 60);
        assert_eq!(status(&r, &Usage::default(), &night, 1000).state, "bedtime");
        let morning = day("2026-12-10", 6 * 60 + 59);
        assert_eq!(status(&r, &Usage::default(), &morning, 1000).state, "bedtime");
        let seven = day("2026-12-10", 7 * 60);
        assert_eq!(status(&r, &Usage::default(), &seven, 1000).state, "ok");
        r.exceptions.push(Exception { kind: "bedtime".into(), value: String::new(), until: None, at: 900 });
        assert_eq!(status(&r, &Usage::default(), &night, 1000).state, "ok", "lifted");

        let teen = Rules { time: Time { daily_minutes: 0, bedtime: vec![] }, ..r.clone() };
        assert_eq!(status(&teen, &u, &l, 1000).left_minutes, None, "no limit");
    }

    #[test]
    fn ticks_count_once_a_minute_and_keep_a_week() {
        let mut u = Usage::default();
        let l = day("2026-12-10", 600);
        assert!(count(&mut u, &l, 1_000, Some("music")));
        assert!(!count(&mut u, &l, 1_030, Some("music")), "too soon");
        assert!(count(&mut u, &l, 1_060, Some("../evil")));
        let d = &u.days[&l.date];
        assert_eq!(d.minutes, 2);
        assert_eq!(d.apps.get("music"), Some(&1));
        assert_eq!(d.apps.len(), 1, "a bad app id is not stored");
        for i in 0..12 {
            count(&mut u, &day(&format!("2026-11-{:02}", i + 1), 600), 10_000 + i * 100, None);
        }
        assert_eq!(u.days.len(), KEEP_DAYS);
    }

    #[test]
    fn a_broken_rules_file_stays_strict() {
        let dir = std::env::temp_dir().join(format!("family-broken-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(RULES_DIR)).unwrap();
        std::fs::write(rules_path(&dir, "kid"), "{not json").unwrap();
        let r = read_rules(&dir, "kid").unwrap();
        assert_eq!(r.time.daily_minutes, 60);
        assert!(read_rules(&dir, "adult").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn content_ratings_give_an_age() {
        let text = "name = \"chat\"\n[content_rating]\ntype = \"oars-1.1\"\nsocial-chat = \"moderate\" # talks\nviolence-cartoon = \"mild\"\n[build]\nrustc = \"x\"\n";
        let r = content_rating_from_toml_lines(text).unwrap();
        assert_eq!(r.len(), 2);
        assert_eq!(rating_min_age(&r), 10);
        assert!(rating_is_social(&r));
        assert_eq!(content_rating_from_toml_lines("name = \"x\"\n"), None, "no table, no rating");
        let empty = content_rating_from_toml_lines("[content_rating]\ntype = \"oars-1.1\"\n").unwrap();
        assert_eq!(rating_min_age(&empty), 0, "declared and harmless");
        let odd: ContentRating = [("sex-themes".to_string(), "weird".to_string())].into();
        assert_eq!(rating_min_age(&odd), 15, "an unknown value counts as intense");
    }

    fn laws() -> LawTable {
        serde_json::from_str(r#"{"version":1,"countries":{
            "AU":[{"rule":"social","age":16,"consent_from":null,"from":"2025-12-10","status":"in_force","source":"x"}],
            "PT":[{"rule":"social","age":16,"consent_from":13,"from":"2026-01-01","status":"in_force","source":"x"}],
            "DK":[{"rule":"social","age":15,"consent_from":null,"from":"2027-07-01","status":"planned","source":"x"}]
        }}"#).unwrap()
    }

    #[test]
    fn country_laws_block_social_until_their_age() {
        let l = day("2026-12-10", 600);
        let mut r = Rules::new_child("2012-01", "AU", "13-17"); // 14
        let block = social_blocked(&r, &laws(), &l, 1000).unwrap();
        assert!(!block.consent_possible, "Australia has no consent exception");
        assert!(effective_categories(&r, &laws(), &l, 1000).contains(&"social".to_string()));
        r.consent.push(Consent { rule: "social".into(), at: "2026-12-01".into() });
        assert!(social_blocked(&r, &laws(), &l, 1000).is_some(), "consent does not lift a ban");
        r.exceptions.push(Exception { kind: "social".into(), value: String::new(), until: None, at: 1 });
        assert!(social_blocked(&r, &laws(), &l, 1000).is_none(), "the parent's own choice does");

        let mut pt = Rules::new_child("2012-01", "PT", "13-17");
        assert!(social_blocked(&pt, &laws(), &l, 1000).unwrap().consent_possible);
        pt.consent.push(Consent { rule: "social".into(), at: "2026-12-01".into() });
        assert!(social_blocked(&pt, &laws(), &l, 1000).is_none(), "consent counts in Portugal from 13");

        let dk = Rules::new_child("2012-01", "DK", "13-17");
        assert!(social_blocked(&dk, &laws(), &l, 1000).is_none(), "planned laws are shown, not applied");
        let it = Rules::new_child("2012-01", "IT", "13-17");
        assert!(social_blocked(&it, &laws(), &l, 1000).is_none());
    }

    #[test]
    fn which_apps_a_child_gets() {
        let l = day("2026-12-10", 600);
        let mut r = Rules::new_child("2016-05", "AU", "9-12"); // 10
        let soft: ContentRating = [("violence-cartoon".to_string(), "mild".to_string())].into();
        let chat: ContentRating = [("social-chat".to_string(), "mild".to_string())].into();
        let gore: ContentRating = [("violence-bloodshed".to_string(), "intense".to_string())].into();
        let social = social_blocked(&r, &laws(), &l, 1000);
        let ok = |r: &Rules, id: &str, rating: Option<&ContentRating>| plugin_allowed(r, id, rating, social.as_ref(), &l, 1000);
        assert_eq!(ok(&r, "terminal", Some(&soft)), Err("system"));
        assert_eq!(ok(&r, "music", None), Err("unrated"));
        assert_eq!(ok(&r, "music", Some(&soft)), Ok(()));
        assert_eq!(ok(&r, "game", Some(&gore)), Err("age"));
        assert_eq!(ok(&r, "chat", Some(&chat)), Err("law"));
        r.apps.allow.push("game".into());
        assert_eq!(ok(&r, "game", Some(&gore)), Ok(()), "the parent allows it");
        r.apps.block.push("music".into());
        assert_eq!(ok(&r, "music", Some(&soft)), Err("parent"));
        r.exceptions.push(Exception { kind: "app".into(), value: "music".into(), until: Some(2000), at: 1 });
        assert_eq!(ok(&r, "music", Some(&soft)), Ok(()), "for an hour");
        r.apps.allow.push("terminal".into());
        assert_eq!(ok(&r, "terminal", Some(&soft)), Err("system"), "never");
    }

}
