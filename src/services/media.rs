//! Shared helpers for the local media generators (`image_gen`, `song_gen`):
//! the Files-sandbox home, filename slugs, byte formatting, and the RADV
//! workaround probe. Both services write into the same per-user home and run
//! next to the same TTS sidecar, so these live in one place.

use std::path::PathBuf;

/// The Files-sandbox home for a user — kept in lockstep with the Files plugin
/// (`plugins/files/src/fs_util.rs`): the real OS home when bound, otherwise the
/// virtual `~/.shiny/home/<id>`.
pub fn files_home(user_id: &str, os_home: Option<&str>) -> PathBuf {
    if let Some(home) = os_home.map(str::trim).filter(|h| !h.is_empty()) {
        return PathBuf::from(home);
    }
    let cleaned: String = user_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(64)
        .collect();
    let name = if cleaned.is_empty() { "default".to_string() } else { cleaned };
    let os = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    os.join(".shiny").join("home").join(name)
}

/// Lowercase ASCII slug for a file name: `"A red, fox! Sleeping"` →
/// `"a-red-fox-sleeping"` (at most `max` chars, `fallback` when nothing survives).
pub fn slug(text: &str, fallback: &str, max: usize) -> String {
    let mut out = String::new();
    for c in text.chars() {
        let c = c.to_ascii_lowercase();
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= max {
            break;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() { fallback.to_string() } else { trimmed.to_string() }
}

/// A collision-free file name for a generated asset:
/// `"<YYYYmmdd-HHMMSS>-<slug>.<ext>"` (same shape the image generator always
/// used, so nothing that parses those names changes).
pub fn stamped_name(base: &str, fallback: &str, ext: &str) -> String {
    format!(
        "{}-{}.{ext}",
        chrono::Local::now().format("%Y%m%d-%H%M%S"),
        slug(base, fallback, 40)
    )
}

pub fn human_bytes(bytes: u64) -> String {
    if bytes >= 1_000_000_000 {
        format!("{:.1} GB", bytes as f64 / 1e9)
    } else {
        format!("{} MB", bytes / 1_000_000)
    }
}

/// Remove the generated image/song markdown from an assistant reply.
///
/// The picture/track is rendered from the tool outcome as its own chat element,
/// and persisted as a `media` row, so keeping the markdown in the reply would
/// render it twice (and reopen the chat with a duplicate). Only generated media
/// URLs are removed; an image or link the user pasted stays.
pub fn strip_generated_media(text: &str) -> String {
    let mut out = text.to_string();
    for prefix in ["/api/imagegen/images/", "/api/songgen/tracks/"] {
        let mut cursor = 0;
        while let Some(found) = out[cursor..].find(prefix) {
            let pos = cursor + found;
            let Some(close) = out[pos..].find(')').map(|i| pos + i) else { break };
            let before = &out[..pos];
            let start = before
                .rfind("![")
                .filter(|start| before[*start..].contains("]("))
                .or_else(|| {
                    before
                        .rfind('[')
                        .filter(|start| before[*start..].contains("]("))
                });
            match start {
                Some(start) => {
                    out.replace_range(start..=close, "");
                    cursor = start;
                }
                None => {
                    cursor = pos + prefix.len();
                }
            }
        }
    }
    // Removing a media line on its own leaves a run of blank lines behind;
    // markdown collapses them anyway, so keep the stored reply tidy.
    while out.contains("\n\n\n") {
        out = out.replace("\n\n\n", "\n\n");
    }
    out.trim().to_string()
}

/// True when an AMD GPU is present (vendor 0x1002 in DRM sysfs). The
/// integer-dot workaround only matters for RADV, but the flag is harmless.
pub fn amd_gpu_present() -> bool {
    let Ok(entries) = std::fs::read_dir("/sys/class/drm") else { return false };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with("card") && !name.contains('-') {
            if let Ok(vendor) = std::fs::read_to_string(entry.path().join("device/vendor")) {
                if vendor.trim() == "0x1002" {
                    return true;
                }
            }
        }
    }
    false
}

/// The AMD card's sysfs device directory and PCI address, when one is present.
fn amd_card() -> Option<(std::path::PathBuf, String)> {
    let entries = std::fs::read_dir("/sys/class/drm").ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("card") || name.contains('-') {
            continue;
        }
        let device = entry.path().join("device");
        let vendor = std::fs::read_to_string(device.join("vendor")).unwrap_or_default();
        if vendor.trim() != "0x1002" || !device.join("mem_info_vram_total").exists() {
            continue;
        }
        let pci = std::fs::canonicalize(&device)
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
            .unwrap_or_default();
        return Some((device, pci));
    }
    None
}

fn read_bytes(path: &std::path::Path) -> Option<u64> {
    std::fs::read_to_string(path).ok()?.trim().parse().ok()
}

/// Video memory each process holds on the card at `pci` (MB), largest first,
/// read from the DRM fdinfo every amdgpu client exposes. Processes of other
/// users are not readable and stay out.
fn vram_holders(pci: &str) -> Vec<(String, u64)> {
    use std::collections::{HashMap, HashSet};
    let mut by_name: HashMap<String, u64> = HashMap::new();
    let Ok(procs) = std::fs::read_dir("/proc") else { return Vec::new() };
    for proc_entry in procs.flatten() {
        let pid = proc_entry.file_name().to_string_lossy().to_string();
        if !pid.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        let Ok(fds) = std::fs::read_dir(proc_entry.path().join("fdinfo")) else { continue };
        // One DRM client can sit behind several descriptors: count it once.
        let mut seen: HashSet<String> = HashSet::new();
        let mut kib = 0u64;
        for fd in fds.flatten() {
            let Ok(info) = std::fs::read_to_string(fd.path()) else { continue };
            if !info.lines().any(|l| l.starts_with("drm-driver:") && l.trim_end().ends_with("amdgpu")) {
                continue;
            }
            let field = |key: &str| {
                info.lines()
                    .find_map(|l| l.strip_prefix(key).map(|v| v.trim().to_string()))
            };
            if !pci.is_empty() && field("drm-pdev:").is_some_and(|d| d != pci) {
                continue;
            }
            let client = field("drm-client-id:").unwrap_or_else(|| fd.file_name().to_string_lossy().to_string());
            if !seen.insert(client) {
                continue;
            }
            kib += field("drm-memory-vram:")
                .and_then(|v| v.split_whitespace().next().and_then(|n| n.parse::<u64>().ok()))
                .unwrap_or(0);
        }
        if kib >= 1024 {
            let name = std::fs::read_to_string(proc_entry.path().join("comm"))
                .map(|c| c.trim().to_string())
                .unwrap_or(pid);
            *by_name.entry(name).or_default() += kib / 1024;
        }
    }
    let mut list: Vec<(String, u64)> = by_name.into_iter().collect();
    list.sort_by_key(|h| std::cmp::Reverse(h.1));
    list
}

/// Before a local model starts on the AMD GPU: is there `need_mb` of video
/// memory free? When not, the error names the programs that hold it, so the
/// user (and the assistant) can see why instead of a bare engine failure.
/// No AMD card, or no readable counters: nothing to check.
pub fn check_amd_vram(need_mb: u64) -> Result<(), String> {
    let Some((device, pci)) = amd_card() else { return Ok(()) };
    let (Some(total), Some(used)) = (
        read_bytes(&device.join("mem_info_vram_total")),
        read_bytes(&device.join("mem_info_vram_used")),
    ) else {
        return Ok(());
    };
    let free_mb = total.saturating_sub(used) / 1_048_576;
    if free_mb >= need_mb {
        return Ok(());
    }
    Err(gpu_busy_message(free_mb, total / 1_048_576, need_mb, &vram_holders(&pci)))
}

fn gpu_busy_message(free_mb: u64, total_mb: u64, need_mb: u64, holders: &[(String, u64)]) -> String {
    let mut msg = format!(
        "gpu-busy: the AMD GPU has {free_mb} MB of video memory free out of {total_mb} MB, and this needs at least {need_mb} MB"
    );
    let named: Vec<String> = holders
        .iter()
        .take(3)
        .map(|(name, mb)| format!("{name} ({mb} MB)"))
        .collect();
    if named.is_empty() {
        msg.push_str(". Another program holds it; try again once it is free, since retrying before that fails the same way.");
    } else {
        msg.push_str(&format!(
            ". In use by: {}. Close or stop those programs and try again; retrying before that fails the same way.",
            named.join(", ")
        ));
    }
    msg
}

#[cfg(test)]
mod tests {
    use super::{gpu_busy_message, strip_generated_media};

    #[test]
    fn gpu_busy_names_the_holders() {
        let msg = gpu_busy_message(133, 8176, 1024, &[("llama-server".into(), 8031), ("Xorg".into(), 12)]);
        assert!(msg.starts_with("gpu-busy: "));
        assert!(msg.contains("133 MB") && msg.contains("1024 MB"));
        assert!(msg.contains("llama-server (8031 MB), Xorg (12 MB)"));
        assert!(gpu_busy_message(0, 8176, 1024, &[]).contains("Another program holds it"));
    }

    #[test]
    fn removes_only_generated_media_markdown() {
        let reply = "Here it is:\n\n![red fox](/api/imagegen/images/20260101-fox.png)\n\nEnjoy.";
        assert_eq!(strip_generated_media(reply), "Here it is:\n\nEnjoy.");

        let song = "Made this: [Night drive](/api/songgen/tracks/night.wav)";
        assert_eq!(strip_generated_media(song), "Made this:");

        let user_media = "![photo](/home/me/photo.png) and [site](https://example.com)";
        assert_eq!(strip_generated_media(user_media), user_media);
    }
}
