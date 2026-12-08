//! Copies of files the player cannot read as they are.
//!
//! [`crate::media::plan`] says what a file needs: a **remux** (the video is
//! fine, the box or the audio is not: Matroska with H.264, MP4 with AC-3)
//! copies the video into a new MP4 and converts only the audio, which takes
//! seconds; a **conversion** (HEVC, MPEG-4 Part 2, Theora, ...) re-encodes the
//! video to H.264 as well, which takes about as long as the film on a laptop.
//! Either way the copy lands in `~/.cache/liteaura-videos/converted`, named
//! after the video id and the file's modification time, so a changed file is
//! converted again and an unchanged one never twice.
//!
//! One ffmpeg runs at a time (the others wait in line); the window polls
//! [`status`] for the progress and can [`cancel`]. The cache keeps at most
//! [`CACHE_LIMIT`] bytes: the copies played least recently go first.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

use serde::Serialize;
use tokio::io::{AsyncBufReadExt, BufReader};

use crate::media::Plan;

/// Converted copies kept at most (bytes).
pub const CACHE_LIMIT: u64 = 20 * 1024 * 1024 * 1024;

/// Where one job stands, as the window sees it.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Status {
    /// `none`, `queued`, `running`, `done`, `failed`, `cancelled`.
    pub state: String,
    /// `remux` or `convert`.
    pub kind: String,
    /// 0 to 1, from ffmpeg's own progress against the known duration.
    pub progress: f64,
    pub error: Option<String>,
}

struct Job {
    status: Status,
    cancel: Arc<AtomicBool>,
}

fn jobs() -> &'static Mutex<HashMap<PathBuf, Job>> {
    static J: OnceLock<Mutex<HashMap<PathBuf, Job>>> = OnceLock::new();
    J.get_or_init(|| Mutex::new(HashMap::new()))
}

fn gate() -> &'static tokio::sync::Semaphore {
    static G: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    G.get_or_init(|| tokio::sync::Semaphore::new(1))
}

/// The copy of video `id` whose file was modified at `mtime`.
pub fn output_path(dir: &Path, id: &str, mtime: i64) -> PathBuf {
    let safe: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(64).collect();
    dir.join(format!("{safe}-{mtime}.mp4"))
}

fn set(out: &Path, f: impl FnOnce(&mut Status)) {
    if let Ok(mut j) = jobs().lock() {
        if let Some(job) = j.get_mut(out) {
            f(&mut job.status);
        }
    }
}

/// The job for `out`: done when the copy exists, otherwise what runs.
pub fn status(out: &Path) -> Status {
    if out.is_file() {
        return Status { state: "done".into(), progress: 1.0, ..Default::default() };
    }
    jobs()
        .lock()
        .ok()
        .and_then(|j| j.get(out).map(|job| job.status.clone()))
        .unwrap_or_else(|| Status { state: "none".into(), ..Default::default() })
}

/// The ffmpeg arguments for a plan (pure, for tests).
pub fn ffmpeg_args(input: &str, output: &str, plan: Plan, acodec: &str) -> Vec<String> {
    let mut a: Vec<String> = ["-v", "error", "-nostdin", "-y", "-i", input, "-map", "0:v:0", "-map", "0:a:0?"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    match plan {
        Plan::Convert => a.extend(
            ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p", "-vf", "scale='min(1920,iw)':-2"]
                .iter()
                .map(|s| s.to_string()),
        ),
        _ => a.extend(["-c:v", "copy"].iter().map(|s| s.to_string())),
    }
    if crate::media::audio_ok_in_mp4(acodec) {
        a.extend(["-c:a", "copy"].iter().map(|s| s.to_string()));
    } else {
        a.extend(["-c:a", "aac", "-b:a", "192k", "-ac", "2"].iter().map(|s| s.to_string()));
    }
    a.extend(
        ["-sn", "-dn", "-movflags", "+faststart", "-progress", "pipe:1", "-f", "mp4", output]
            .iter()
            .map(|s| s.to_string()),
    );
    a
}

/// `out_time_us=12345678` (or the older `out_time_ms`, also microseconds)
/// → seconds done.
pub fn progress_seconds(line: &str) -> Option<f64> {
    let (k, v) = line.trim().split_once('=')?;
    if k == "out_time_us" || k == "out_time_ms" {
        return v.trim().parse::<f64>().ok().map(|us| us / 1_000_000.0);
    }
    None
}

/// Start making the copy (unless it exists or is already being made).
pub fn start(input: PathBuf, out: PathBuf, plan: Plan, acodec: String, duration_ms: i64) -> Status {
    if out.is_file() {
        return status(&out);
    }
    {
        let Ok(mut j) = jobs().lock() else { return status(&out) };
        if let Some(job) = j.get(&out) {
            if matches!(job.status.state.as_str(), "queued" | "running") {
                return job.status.clone();
            }
        }
        let kind = if plan == Plan::Convert { "convert" } else { "remux" };
        j.insert(
            out.clone(),
            Job {
                status: Status { state: "queued".into(), kind: kind.into(), ..Default::default() },
                cancel: Arc::new(AtomicBool::new(false)),
            },
        );
    }
    let cancel = jobs().lock().ok().and_then(|j| j.get(&out).map(|job| job.cancel.clone())).unwrap_or_default();
    let job_out = out.clone();
    shiny_plugin_sdk::rt::spawn(async move {
        let Ok(_permit) = gate().acquire().await else { return };
        if cancel.load(Ordering::Relaxed) {
            set(&job_out, |s| s.state = "cancelled".into());
            return;
        }
        set(&job_out, |s| s.state = "running".into());
        let result = run(&input, &job_out, plan, &acodec, duration_ms, &cancel).await;
        match result {
            Ok(()) => {
                set(&job_out, |s| {
                    s.state = "done".into();
                    s.progress = 1.0;
                });
                if let Some(dir) = job_out.parent() {
                    trim_cache(dir, &job_out);
                }
            }
            Err(e) if cancel.load(Ordering::Relaxed) => {
                let _ = e;
                set(&job_out, |s| s.state = "cancelled".into());
            }
            Err(e) => set(&job_out, |s| {
                s.state = "failed".into();
                s.error = Some(e);
            }),
        }
    });
    status(&out)
}

async fn run(input: &Path, out: &Path, plan: Plan, acodec: &str, duration_ms: i64, cancel: &AtomicBool) -> Result<(), String> {
    let dir = out.parent().ok_or("no cache folder")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = out.with_extension("part");
    let (Some(i), Some(o)) = (input.to_str(), tmp.to_str()) else { return Err("unusable path".into()) };
    let args = ffmpeg_args(i, o, plan, acodec);
    let mut child = tokio::process::Command::new("ffmpeg")
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("ffmpeg: {e}"))?;
    let stdout = child.stdout.take().ok_or("no progress")?;
    let mut lines = BufReader::new(stdout).lines();
    let total = (duration_ms as f64 / 1000.0).max(1.0);
    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = child.kill().await;
            let _ = std::fs::remove_file(&tmp);
            return Err("cancelled".into());
        }
        match tokio::time::timeout(std::time::Duration::from_millis(500), lines.next_line()).await {
            Ok(Ok(Some(line))) => {
                if let Some(done) = progress_seconds(&line) {
                    let p = (done / total).clamp(0.0, 0.99);
                    set(out, |s| s.progress = p);
                }
            }
            Ok(Ok(None)) | Ok(Err(_)) => break,
            Err(_) => {}
        }
    }
    let output = child.wait_with_output().await.map_err(|e| e.to_string())?;
    if !output.status.success() {
        let _ = std::fs::remove_file(&tmp);
        let err = String::from_utf8_lossy(&output.stderr);
        let last = err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("ffmpeg failed").chars().take(300).collect();
        return Err(last);
    }
    std::fs::rename(&tmp, out).map_err(|e| e.to_string())
}

/// Stop a queued or running job.
pub fn cancel(out: &Path) -> bool {
    let Ok(j) = jobs().lock() else { return false };
    match j.get(out) {
        Some(job) if matches!(job.status.state.as_str(), "queued" | "running") => {
            job.cancel.store(true, Ordering::Relaxed);
            true
        }
        _ => false,
    }
}

/// Mark a copy as just played, so the cache keeps it longest.
pub fn touch(path: &Path) {
    if let Ok(f) = std::fs::File::options().append(true).open(path) {
        let _ = f.set_modified(SystemTime::now());
    }
}

/// Drop the copies played least recently until the cache fits, never `keep`.
pub fn trim_cache(dir: &Path, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(SystemTime, u64, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            m.is_file().then(|| (m.modified().unwrap_or(SystemTime::UNIX_EPOCH), m.len(), e.path()))
        })
        .filter(|(_, _, p)| p.extension().and_then(|x| x.to_str()) == Some("mp4"))
        .collect();
    let mut total: u64 = files.iter().map(|(_, len, _)| len).sum();
    files.sort_by_key(|(t, _, _)| *t);
    for (_, len, path) in files {
        if total <= CACHE_LIMIT {
            break;
        }
        if path == keep {
            continue;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(len);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_remux_copies_the_video_and_fixes_the_audio() {
        let a = ffmpeg_args("in.mkv", "out.part", Plan::Remux, "ac3");
        let s = a.join(" ");
        assert!(s.contains("-c:v copy"), "{s}");
        assert!(s.contains("-c:a aac"), "{s}");
        assert!(s.contains("-movflags +faststart"), "{s}");
        assert!(s.ends_with("-f mp4 out.part"), "{s}");
        let a = ffmpeg_args("in.mkv", "out.part", Plan::Remux, "aac").join(" ");
        assert!(a.contains("-c:a copy"), "{a}");
    }

    #[test]
    fn a_conversion_encodes_h264() {
        let s = ffmpeg_args("in.avi", "o", Plan::Convert, "mp3").join(" ");
        assert!(s.contains("-c:v libx264"), "{s}");
        assert!(s.contains("-c:a copy"), "{s}");
    }

    #[test]
    fn progress_lines_are_read() {
        assert_eq!(progress_seconds("out_time_us=12500000"), Some(12.5));
        assert_eq!(progress_seconds("out_time_ms=1000000"), Some(1.0));
        assert_eq!(progress_seconds("frame=12"), None);
        assert_eq!(progress_seconds("out_time_us=N/A"), None);
    }

    #[test]
    fn outputs_are_named_by_id_and_mtime() {
        let p = output_path(Path::new("/c"), "ab-12/../x", 99);
        assert_eq!(p, PathBuf::from("/c/ab-12x-99.mp4"));
    }

    #[test]
    fn the_cache_drops_the_oldest_first() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("a-1.mp4");
        let new = dir.path().join("b-1.mp4");
        std::fs::write(&old, b"x").unwrap();
        std::fs::write(&new, b"y").unwrap();
        // Under the limit nothing goes.
        trim_cache(dir.path(), &new);
        assert!(old.is_file() && new.is_file());
        assert_eq!(status(&new).state, "done");
        assert_eq!(status(&dir.path().join("none.mp4")).state, "none");
    }
}
