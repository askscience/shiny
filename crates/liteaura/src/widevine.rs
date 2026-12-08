//! Protected content (DRM): hand QtWebEngine the Widevine module the Browser
//! plugin downloads (`plugins/browser/src/widevine.rs`).
//!
//! The module lives in `$XDG_DATA_HOME/shiny/widevine/<version>/` in Chrome's
//! layout; a version directory counts only once it has its `.complete`
//! marker. An `off` file there means the user turned protected content off.
//! Chromium reads its switches once, so this runs before Qt starts and a
//! freshly downloaded module works from the next start of the shell.

use std::path::{Path, PathBuf};

const LIBRARY: &str = "_platform_specific/linux_x64/libwidevinecdm.so";

/// Where the plugin keeps the module (the same rule as the plugin; both run
/// as the same user). `WIDEVINE_DIR` overrides it.
fn base_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("WIDEVINE_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    if let Some(data) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(data).join("shiny").join("widevine"));
    }
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(|home| PathBuf::from(home).join(".local/share/shiny/widevine"))
}

fn version(name: &str) -> Option<Vec<u64>> {
    name.split('.').map(|p| p.parse().ok()).collect::<Option<Vec<u64>>>().filter(|v| !v.is_empty())
}

/// The library of the newest complete version, unless protected content is off.
pub fn library(base: &Path) -> Option<PathBuf> {
    if base.join("off").exists() {
        return None;
    }
    let mut best: Option<(Vec<u64>, PathBuf)> = None;
    for entry in std::fs::read_dir(base).ok()?.flatten() {
        let Some(v) = version(&entry.file_name().to_string_lossy()) else { continue };
        let dir = entry.path();
        let lib = dir.join(LIBRARY);
        if !dir.join(".complete").is_file() || !lib.is_file() {
            continue;
        }
        if best.as_ref().map_or(true, |(b, _)| v > *b) {
            best = Some((v, lib));
        }
    }
    best.map(|(_, lib)| lib)
}

/// Add `--widevine-path` to `QTWEBENGINE_CHROMIUM_FLAGS` when the module is
/// installed and on. Leaves a path the user already gave alone.
pub fn apply() {
    let flags = std::env::var("QTWEBENGINE_CHROMIUM_FLAGS").unwrap_or_default();
    if flags.contains("--widevine-path") {
        return;
    }
    let Some(lib) = base_dir().and_then(|base| library(&base)) else { return };
    // Chromium splits the variable on spaces: a path with one cannot be passed.
    let path = lib.to_string_lossy();
    if path.contains(char::is_whitespace) {
        eprintln!("liteaura: Widevine path has a space, protected content stays off: {path}");
        return;
    }
    let joined = if flags.trim().is_empty() {
        format!("--widevine-path={path}")
    } else {
        format!("{flags} --widevine-path={path}")
    };
    std::env::set_var("QTWEBENGINE_CHROMIUM_FLAGS", joined);
    // stderr: the session script keeps only that stream in its log.
    eprintln!("liteaura: protected content on ({path})");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake(base: &Path, v: &str, complete: bool) {
        let dir = base.join(v);
        std::fs::create_dir_all(dir.join("_platform_specific/linux_x64")).unwrap();
        std::fs::write(dir.join(LIBRARY), b"elf").unwrap();
        if complete {
            std::fs::write(dir.join(".complete"), v).unwrap();
        }
    }

    #[test]
    fn the_newest_complete_version_is_used_unless_off() {
        let base = std::env::temp_dir().join(format!("liteaura-wv-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        assert!(library(&base).is_none());
        fake(&base, "4.10.2830.0", true);
        fake(&base, "4.10.3112.0", true);
        fake(&base, "4.10.9999.0", false);
        std::fs::create_dir_all(base.join(".4.10.5.0.partial")).unwrap();
        assert_eq!(library(&base), Some(base.join("4.10.3112.0").join(LIBRARY)));
        std::fs::write(base.join("off"), b"").unwrap();
        assert!(library(&base).is_none());
        let _ = std::fs::remove_dir_all(&base);
    }
}
