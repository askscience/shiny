//! `shiny-users-helper --refresh-lists`: the web category lists for child
//! accounts.
//!
//! Downloads open domain lists and writes one `fst` set per family category
//! to `/var/lib/liteaura/family-lists/<category>.fst` (0644, readable by the
//! child's shell, writable only by root):
//!
//!   * **UT1 Blacklists** (Université Toulouse 1 Capitole, CC BY-SA 4.0),
//!     `https://dsi.ut-capitole.fr/blacklists/download/<name>.tar.gz`;
//!   * **The Block List Project** (Unlicense),
//!     `https://blocklistproject.github.io/Lists/alt-version/<name>-nl.txt`.
//!
//! Runs only when a child account exists (the weekly timer and a new child's
//! creation start it). Downloads use `curl` and `tar` with fixed paths; a
//! category whose downloads all fail keeps its previous set.

use std::collections::BTreeSet;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::family;

pub const LISTS_DIR: &str = "var/lib/liteaura/family-lists";

const CURL: &str = "/usr/bin/curl";
const TAR: &str = "/usr/bin/tar";
const UT1: &str = "https://dsi.ut-capitole.fr/blacklists/download";
const BLP: &str = "https://blocklistproject.github.io/Lists/alt-version";

/// Family category → (UT1 lists, Block List Project lists). `bypass`
/// (proxies, VPNs) is always on for children.
pub const SOURCES: &[(&str, &[&str], &[&str])] = &[
    ("adult", &["adult"], &["porn"]),
    ("gambling", &["gambling"], &["gambling"]),
    ("dating", &["dating"], &[]),
    ("violence", &["violence"], &[]),
    ("drugs", &["drugs"], &["drugs"]),
    ("weapons", &["dangerous_material"], &[]),
    ("social", &["social_networks"], &[]),
    ("chat", &["chat"], &[]),
    ("games", &["games"], &[]),
    ("phishing", &["phishing"], &["phishing", "scam"]),
    ("bypass", &["proxy", "vpn", "residential-proxies"], &[]),
];

fn log(m: impl AsRef<str>) {
    eprintln!("[shiny-users lists] {}", m.as_ref());
}

/// A domain from a list line, normalised; `None` for comments, IPs and junk.
pub fn domain_of(line: &str) -> Option<String> {
    let line = line.split('#').next()?.trim();
    // hosts-file style: "0.0.0.0 example.com"
    let d = line.split_whitespace().last()?.trim_end_matches('.').to_ascii_lowercase();
    if d.parse::<std::net::IpAddr>().is_ok() || !family::valid_domain(&d) || d.starts_with("*.") {
        return None;
    }
    Some(d)
}

fn fetch(url: &str, to: &Path) -> Result<(), String> {
    let status = Command::new(CURL)
        .args(["--fail", "--silent", "--show-error", "--location", "--max-time", "600", "--retry", "2", "-o"])
        .arg(to)
        .arg(url)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .status()
        .map_err(|e| format!("curl: {e}"))?;
    if status.success() { Ok(()) } else { Err(format!("curl {url}: {status}")) }
}

fn ut1_domains(name: &str, tmp: &Path) -> Result<Vec<String>, String> {
    let archive = tmp.join(format!("{name}.tar.gz"));
    fetch(&format!("{UT1}/{name}.tar.gz"), &archive)?;
    let out = Command::new(TAR)
        // Some names are aliases: `violence.tar.gz` holds `agressif/`.
        .args(["--wildcards", "-xzOf"])
        .arg(&archive)
        .arg("*/domains")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .output()
        .map_err(|e| format!("tar: {e}"))?;
    let _ = std::fs::remove_file(&archive);
    if !out.status.success() {
        return Err(format!("tar {name}: {}", out.status));
    }
    Ok(String::from_utf8_lossy(&out.stdout).lines().filter_map(domain_of).collect())
}

fn blp_domains(name: &str, tmp: &Path) -> Result<Vec<String>, String> {
    let file = tmp.join(format!("{name}-nl.txt"));
    fetch(&format!("{BLP}/{name}-nl.txt"), &file)?;
    let text = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&file);
    Ok(text.lines().filter_map(domain_of).collect())
}

/// Write a sorted set of domains as an `fst` set, atomically, 0644.
pub fn write_set(path: &Path, domains: &BTreeSet<String>) -> Result<(), String> {
    let mut builder = fst::SetBuilder::memory();
    for d in domains {
        builder.insert(d).map_err(|e| e.to_string())?;
    }
    let bytes = builder.into_inner().map_err(|e| e.to_string())?;
    let tmp = path.with_extension("fst.tmp");
    let mut f = std::fs::File::create(&tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
    f.write_all(&bytes).and_then(|_| f.sync_all()).map_err(|e| e.to_string())?;
    let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644));
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Whether the lists are there and less than a week old.
pub fn fresh(root: &Path) -> bool {
    std::fs::metadata(root.join(LISTS_DIR).join("adult.fst"))
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age.as_secs() < 7 * 86_400)
}

/// Whether any account has family rules.
fn any_child(root: &Path) -> bool {
    std::fs::read_dir(root.join(family::RULES_DIR))
        .map(|dir| dir.flatten().any(|e| e.path().extension().is_some_and(|x| x == "json")))
        .unwrap_or(false)
}

/// Refresh every category. Returns how many sets were written.
pub fn refresh(root: &Path, force: bool) -> usize {
    if !force && !any_child(root) {
        log("no child account: nothing to do");
        return 0;
    }
    let dir: PathBuf = root.join(LISTS_DIR);
    if let Err(e) = std::fs::create_dir_all(&dir) {
        log(format!("cannot create {}: {e}", dir.display()));
        return 0;
    }
    let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755));
    let tmp = std::env::temp_dir().join(format!("shiny-family-lists-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&tmp);
    let mut written = 0;
    for (category, ut1, blp) in SOURCES {
        let mut set = BTreeSet::new();
        let mut ok = 0;
        for name in ut1.iter() {
            match ut1_domains(name, &tmp) {
                Ok(d) => {
                    ok += 1;
                    set.extend(d);
                }
                Err(e) => log(format!("UT1 {name}: {e}")),
            }
        }
        for name in blp.iter() {
            match blp_domains(name, &tmp) {
                Ok(d) => {
                    ok += 1;
                    set.extend(d);
                }
                Err(e) => log(format!("Block List Project {name}: {e}")),
            }
        }
        if ok == 0 || set.is_empty() {
            log(format!("{category}: no list could be read, the previous set stays"));
            continue;
        }
        match write_set(&dir.join(format!("{category}.fst")), &set) {
            Ok(()) => {
                written += 1;
                log(format!("{category}: {} domains", set.len()));
            }
            Err(e) => log(format!("{category}: {e}")),
        }
    }
    let _ = std::fs::remove_dir_all(&tmp);
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_lines_become_domains() {
        assert_eq!(domain_of("Example.COM"), Some("example.com".into()));
        assert_eq!(domain_of("0.0.0.0 ads.example.org # tracker"), Some("ads.example.org".into()));
        assert_eq!(domain_of("# comment"), None);
        assert_eq!(domain_of("192.168.1.1"), None);
        assert_eq!(domain_of("localhost"), None);
        assert_eq!(domain_of(""), None);
    }

    #[test]
    fn sets_are_written_and_read_back() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("adult.fst");
        let set: BTreeSet<String> = ["b.example", "a.example"].iter().map(|s| s.to_string()).collect();
        write_set(&path, &set).unwrap();
        let fst = fst::Set::new(std::fs::read(&path).unwrap()).unwrap();
        assert!(fst.contains("a.example") && !fst.contains("c.example"));
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o644);
    }
}
