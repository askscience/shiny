//! Family rules in the shell: a child's web filter.
//!
//! When this shell runs on a child's account (`/etc/liteaura/family/<user>.json`,
//! root-owned, see `crates/shiny-users-helper/src/family.rs`), every request
//! QtWebEngine makes is checked here before the ad filter, and the ad
//! filter's on/off switch does not touch it:
//!
//!   * sites in the categories the rules (and the country's law) block, from
//!     the open lists the helper keeps in `/var/lib/liteaura/family-lists`;
//!   * in `allowlist` mode only the parent's sites;
//!   * the parent's own blocked and allowed sites and running exceptions;
//!   * SafeSearch: Google, Bing and DuckDuckGo searches get their strict
//!     setting; the shim adds `YouTube-Restrict: Strict` on YouTube;
//!   * a blocked page opens the app's "blocked by the family settings" page;
//!     a blocked resource inside a page is just not loaded.
//!
//! The family DNS over HTTPS (no fallback) is set by the shim before the
//! first profile. Rules are re-read every few seconds, so a parent's change
//! needs no new session. Adults: nothing here runs.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

use parking_lot::RwLock;

#[allow(dead_code)]
#[path = "../../shiny-users-helper/src/family.rs"]
mod rules;

use rules::{LawTable, Rules};

/// The family DNS: CleanBrowsing's Family filter (adult sites, proxies and
/// VPNs blocked, SafeSearch and YouTube Restricted Mode forced).
pub const FAMILY_DOH: &str = "https://doh.cleanbrowsing.org/doh/family-filter/";
pub const LISTS_DIR: &str = "var/lib/liteaura/family-lists";
/// Proxies and VPNs: always blocked for a child.
const ALWAYS: &str = "bypass";

struct Family {
    user: String,
    root: PathBuf,
    app_host: String,
    app_origin: String,
    state: RwLock<State>,
}

#[derive(Default)]
struct State {
    rules: Option<Rules>,
    mtime: Option<SystemTime>,
    laws: LawTable,
    sets: HashMap<String, (Option<SystemTime>, fst::Set<Vec<u8>>)>,
}

static FAMILY: OnceLock<Family> = OnceLock::new();

/// What to do with one request.
#[derive(Debug, PartialEq)]
pub enum Decision {
    Allow,
    Block,
    Redirect(String),
}

fn current_user() -> Option<String> {
    let uid = unsafe { libc::getuid() };
    let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
    let mut buf = vec![0 as libc::c_char; 4096];
    let mut out: *mut libc::passwd = std::ptr::null_mut();
    let rc = unsafe { libc::getpwuid_r(uid, &mut pwd, buf.as_mut_ptr(), buf.len(), &mut out) };
    if rc != 0 || out.is_null() {
        return None;
    }
    let name = unsafe { std::ffi::CStr::from_ptr(pwd.pw_name) };
    Some(name.to_string_lossy().into_owned())
}

fn mtime(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

fn host_of_origin(origin: &str) -> String {
    split_url(origin).map(|u| u.host.to_string()).unwrap_or_default()
}

/// Set up at start. Returns whether this is a child's account. For a demo
/// only, `LITEAURA_FAMILY_USER` + `LITEAURA_FAMILY_ROOT` name a fake child,
/// and only when the real account has no rules.
pub fn install(app_origin: &str) -> bool {
    let root = PathBuf::from("/");
    let real = current_user();
    let (user, root) = match real {
        Some(u) if rules::read_rules(&root, &u).is_some() => (u, root),
        _ => match (std::env::var("LITEAURA_FAMILY_USER"), std::env::var("LITEAURA_FAMILY_ROOT")) {
            (Ok(u), Ok(r)) if !u.is_empty() && !r.is_empty() => (u, PathBuf::from(r)),
            _ => return false,
        },
    };
    let family = Family {
        app_host: host_of_origin(app_origin),
        app_origin: app_origin.trim_end_matches('/').to_string(),
        user,
        root,
        state: RwLock::new(State::default()),
    };
    family.reload();
    if family.state.read().rules.is_none() {
        return false;
    }
    println!("liteaura: family rules for {} (web filter on)", family.user);
    let _ = FAMILY.set(family);
    std::thread::Builder::new()
        .name("family-rules".into())
        .spawn(|| loop {
            std::thread::sleep(Duration::from_secs(5));
            if let Some(f) = FAMILY.get() {
                f.reload();
            }
        })
        .ok();
    true
}

/// Whether the family DNS should be used (a child, unless the parent turned it off).
pub fn family_dns() -> bool {
    FAMILY.get().and_then(|f| f.state.read().rules.as_ref().map(|r| r.web.family_dns)).unwrap_or(false)
}

impl Family {
    fn reload(&self) {
        let path = rules::rules_path(&self.root, &self.user);
        let t = mtime(&path);
        let mut st = self.state.write();
        if st.rules.is_none() || t != st.mtime {
            st.rules = rules::read_rules(&self.root, &self.user);
            st.mtime = t;
        }
        let law_paths: Vec<PathBuf> = match std::env::var("LITEAURA_FAMILY_LAWS") {
            Ok(p) => vec![PathBuf::from(p)],
            Err(_) => rules::LAW_FILES.iter().map(|f| Path::new("/").join(f)).collect(),
        };
        let laws = rules::read_laws(&law_paths);
        if laws.version == 1 {
            st.laws = laws;
        }
        // Every list that exists, loaded once and again when it changes.
        let dir = self.root.join(LISTS_DIR);
        for cat in rules::CATEGORIES.iter().copied().chain(std::iter::once(ALWAYS)) {
            let file = dir.join(format!("{cat}.fst"));
            let t = mtime(&file);
            if t.is_none() {
                st.sets.remove(cat);
                continue;
            }
            if st.sets.get(cat).is_some_and(|(seen, _)| *seen == t) {
                continue;
            }
            match std::fs::read(&file).map_err(|e| e.to_string()).and_then(|b| fst::Set::new(b).map_err(|e| e.to_string())) {
                Ok(set) => {
                    st.sets.insert(cat.to_string(), (t, set));
                }
                Err(e) => eprintln!("liteaura: family list {cat} unusable: {e}"),
            }
        }
    }

    fn check(&self, url: &str, resource_type: i32) -> Decision {
        let Some(u) = split_url(url) else { return Decision::Allow };
        if !matches!(u.scheme, "http" | "https") {
            return Decision::Allow;
        }
        let host = u.host.trim_end_matches('.').to_ascii_lowercase();
        if host == self.app_host || host == "localhost" || host == "127.0.0.1" || host == "[::1]" {
            return Decision::Allow;
        }
        let st = self.state.read();
        let Some(rules) = st.rules.as_ref() else { return Decision::Allow };
        let now = rules::now();
        let main = resource_type == 0;
        let frame = main || resource_type == 1;
        let refuse = |why: &str| {
            if main {
                Decision::Redirect(format!(
                    "{}/family-blocked.html?host={}&why={}",
                    self.app_origin,
                    encode(&host),
                    why
                ))
            } else {
                Decision::Block
            }
        };

        let excepted = rules.active_exceptions(now).any(|e| e.kind == "site" && matches_site(&host, &e.value));
        if !excepted {
            if rules.web.block.iter().any(|s| matches_site(&host, s)) {
                return refuse("parent");
            }
            let allowed = rules.web.allow.iter().any(|s| matches_site(&host, s));
            if rules.web.mode == "allowlist" {
                if !allowed {
                    return refuse("allowlist");
                }
            } else if !allowed {
                let l = rules::local(now);
                let mut cats = rules::effective_categories(rules, &st.laws, &l, now);
                cats.push(ALWAYS.to_string());
                for cat in &cats {
                    if let Some((_, set)) = st.sets.get(cat.as_str()) {
                        if suffixes(&host).any(|h| set.contains(h)) {
                            return refuse(cat);
                        }
                    }
                }
            }
        }
        if frame {
            if let Some(strict) = safe_search(&u, &host) {
                return Decision::Redirect(strict);
            }
        }
        Decision::Allow
    }
}

/// The decision for one request (Allow for adults).
pub fn check(url: &str, resource_type: i32) -> Decision {
    match FAMILY.get() {
        Some(f) => f.check(url, resource_type),
        None => Decision::Allow,
    }
}

/// `host`, then each parent domain: `a.b.example.com`, `b.example.com`, `example.com`.
fn suffixes(host: &str) -> impl Iterator<Item = &str> {
    let mut rest = Some(host);
    std::iter::from_fn(move || {
        let cur = rest?;
        rest = cur.split_once('.').map(|(_, r)| r).filter(|r| r.contains('.'));
        Some(cur)
    })
}

/// A site entry (`example.org` or `*.example.org`) covers the host and its subdomains.
fn matches_site(host: &str, site: &str) -> bool {
    let site = site.trim().trim_start_matches("*.").trim_end_matches('.').to_ascii_lowercase();
    !site.is_empty() && (host == site || host.ends_with(&format!(".{site}")))
}

struct Url<'a> {
    scheme: &'a str,
    host: &'a str,
    /// From the first `/` (or empty) to the end, query included.
    rest: &'a str,
    /// Everything before `rest`.
    head: &'a str,
}

fn split_url(url: &str) -> Option<Url<'_>> {
    let (scheme, after) = url.split_once("://")?;
    let end = after.find(['/', '?', '#']).unwrap_or(after.len());
    let authority = &after[..end];
    let hostport = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
    let host = if hostport.starts_with('[') {
        &hostport[..hostport.find(']').map(|i| i + 1).unwrap_or(hostport.len())]
    } else {
        hostport.split(':').next().unwrap_or("")
    };
    let head_len = scheme.len() + 3 + end;
    Some(Url { scheme, host, rest: &url[head_len..], head: &url[..head_len] })
}

/// The strict version of a search URL, when it is one and not strict yet.
fn safe_search(u: &Url<'_>, host: &str) -> Option<String> {
    let (path, query) = match u.rest.split_once('?') {
        Some((p, q)) => (p, q.split('#').next().unwrap_or("")),
        None => (u.rest.split('#').next().unwrap_or(""), ""),
    };
    let has = |k: &str, v: &str| query.split('&').any(|kv| kv == format!("{k}={v}"));
    let without = |k: &str| query.split('&').filter(|kv| !kv.starts_with(&format!("{k}="))).filter(|kv| !kv.is_empty()).collect::<Vec<_>>();
    let (key, value) = if is_google(host) && path.starts_with("/search") {
        ("safe", "active")
    } else if (host == "www.bing.com" || host == "bing.com") && path.starts_with("/search") {
        ("adlt", "strict")
    } else if matches!(host, "duckduckgo.com" | "html.duckduckgo.com" | "lite.duckduckgo.com")
        && query.split('&').any(|kv| kv.starts_with("q="))
    {
        ("kp", "1")
    } else {
        return None;
    };
    if has(key, value) {
        return None;
    }
    let mut parts = without(key);
    let pair = format!("{key}={value}");
    parts.push(&pair);
    Some(format!("{}{}?{}", u.head, path, parts.join("&")))
}

fn is_google(host: &str) -> bool {
    let h = host.strip_prefix("www.").unwrap_or(host);
    h.strip_prefix("google.").is_some_and(|tld| !tld.is_empty() && tld.split('.').all(|p| p.len() <= 3 && !p.is_empty()))
}

fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-._".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn family(rules: Rules, lists: &[(&str, &[&str])]) -> (Family, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let mut sets = HashMap::new();
        for (cat, domains) in lists {
            let mut v: Vec<&str> = domains.to_vec();
            v.sort();
            sets.insert(cat.to_string(), (None, fst::Set::from_iter(v).unwrap()));
        }
        let f = Family {
            user: "sara".into(),
            root: dir.path().to_path_buf(),
            app_host: "127.0.0.1".into(),
            app_origin: "http://127.0.0.1:8080".into(),
            state: RwLock::new(State { rules: Some(rules), mtime: None, laws: LawTable::default(), sets }),
        };
        (f, dir)
    }

    #[test]
    fn categories_block_sites_and_their_subdomains() {
        let r = Rules::new_child("2016-05", "IT", "9-12");
        let (f, _d) = family(r, &[("adult", &["bad.example"]), ("bypass", &["vpn.example"])]);
        assert_eq!(
            f.check("https://www.bad.example/x", 0),
            Decision::Redirect("http://127.0.0.1:8080/family-blocked.html?host=www.bad.example&why=adult".into())
        );
        assert_eq!(f.check("https://cdn.bad.example/img.png", 5), Decision::Block, "a resource is just not loaded");
        assert_eq!(f.check("https://vpn.example/", 0).ne(&Decision::Allow), true, "proxies always");
        assert_eq!(f.check("https://good.example/", 0), Decision::Allow);
        assert_eq!(f.check("http://127.0.0.1:8080/api/x", 0), Decision::Allow, "the app itself");
        assert_eq!(f.check("liteaura://x", 0), Decision::Allow);
    }

    #[test]
    fn the_parents_sites_and_exceptions() {
        let mut r = Rules::new_child("2016-05", "IT", "9-12");
        r.web.allow.push("bad.example".into());
        r.web.block.push("*.noisy.example".into());
        let (f, _d) = family(r.clone(), &[("adult", &["bad.example"])]);
        assert_eq!(f.check("https://bad.example/", 0), Decision::Allow, "allowed by the parent");
        assert_ne!(f.check("https://a.noisy.example/", 0), Decision::Allow);

        let mut small = Rules::new_child("2020-05", "IT", "under-9");
        small.web.allow = vec!["school.example".into()];
        small.exceptions.push(rules::Exception { kind: "site".into(), value: "museum.example".into(), until: None, at: 1 });
        let (f, _d) = family(small, &[]);
        assert_eq!(f.check("https://www.school.example/", 0), Decision::Allow);
        assert_eq!(f.check("https://museum.example/", 0), Decision::Allow, "an exception");
        assert!(matches!(f.check("https://other.example/", 0), Decision::Redirect(u) if u.ends_with("why=allowlist")));
    }

    #[test]
    fn searches_are_made_strict() {
        let r = Rules::new_child("2016-05", "IT", "9-12");
        let (f, _d) = family(r, &[]);
        assert_eq!(
            f.check("https://www.google.it/search?q=cats&safe=off", 0),
            Decision::Redirect("https://www.google.it/search?q=cats&safe=active".into())
        );
        assert_eq!(f.check("https://www.google.com/search?q=cats&safe=active", 0), Decision::Allow, "no loop");
        assert_eq!(
            f.check("https://www.bing.com/search?q=cats", 0),
            Decision::Redirect("https://www.bing.com/search?q=cats&adlt=strict".into())
        );
        assert_eq!(
            f.check("https://duckduckgo.com/?q=cats", 0),
            Decision::Redirect("https://duckduckgo.com/?q=cats&kp=1".into())
        );
        assert_eq!(f.check("https://duckduckgo.com/?q=cats&kp=1", 0), Decision::Allow);
        assert_eq!(f.check("https://www.google.com/maps", 0), Decision::Allow);
        assert_eq!(f.check("https://www.google.com/search?q=x", 5), Decision::Allow, "only pages, not resources");
        assert!(!is_google("google.evil.example.com"));
    }

    /// With real lists: `LITEAURA_FAMILY_TEST_LISTS=<root> cargo test -p liteaura real_lists`
    /// after `SHINY_USERS_ROOT=<root> shiny-users-helper --refresh-lists --force`.
    #[test]
    fn real_lists() {
        let Ok(root) = std::env::var("LITEAURA_FAMILY_TEST_LISTS") else { return };
        let (f, _d) = family(Rules::new_child("2016-05", "IT", "9-12"), &[]);
        let f = Family { root: PathBuf::from(root), ..f };
        f.reload();
        assert!(f.state.read().sets.len() >= 9, "lists loaded");
        for (url, blocked) in [
            ("https://www.pornhub.com/", true),
            ("https://www.bet365.com/", true),
            ("https://www.tinder.com/", true),
            ("https://nordvpn.com/", true),
            ("https://www.wikipedia.org/", false),
            ("https://www.bbc.co.uk/", false),
        ] {
            assert_eq!(f.check(url, 0) != Decision::Allow, blocked, "{url}");
        }
    }

    #[test]
    fn hosts_and_suffixes() {
        assert_eq!(suffixes("a.b.example.com").collect::<Vec<_>>(), ["a.b.example.com", "b.example.com", "example.com"]);
        assert_eq!(split_url("https://u:p@Host.example:8443/p?q").unwrap().host, "Host.example");
        assert_eq!(split_url("http://[::1]:80/").unwrap().host, "[::1]");
    }
}
