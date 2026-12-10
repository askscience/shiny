//! Agent tools: what the printers are doing, the print queue, printing a
//! file (after the user confirms on screen) and scanning a document.
//!
//! `print_file` does not print: it checks the file and the printer and
//! answers `{pending: true, …}`; the window side (`web/hud.js`) asks the
//! user and only a "yes" sends it to the core's `POST /api/print`, which also
//! follows the job and notifies when it is printed. Paper and ink are not
//! the assistant's to spend unasked.

use std::path::{Path, PathBuf};

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest, UiText};
use shiny_print::{Cups, Printer, PrinterState};

use crate::pages::Format;
use crate::sane::{ModeKind, SourceKind};
use crate::scan_routes;

/// The CUPS user the tools act as: the server's own account.
fn cups_user() -> String {
    std::env::var("USER").unwrap_or_else(|_| "liteaura".into())
}

fn home(req: &ToolRequest<'_>) -> PathBuf {
    req.os_home
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn state_word(p: &Printer) -> &'static str {
    match p.state {
        PrinterState::Idle => "ready",
        PrinterState::Printing => "printing",
        PrinterState::Stopped => "paused",
    }
}

fn printer_json(p: &Printer) -> Value {
    let problems: Vec<&String> = p
        .reasons
        .iter()
        .filter(|r| !matches!(r.as_str(), "none" | "paused" | "cups-waiting-for-job-completed"))
        .collect();
    json!({
        "name": p.name,
        "label": if p.info.is_empty() { &p.name } else { &p.info },
        "state": state_word(p),
        "default": p.is_default,
        "location": p.location,
        "problems": problems,
        "color": p.color,
        "two_sided": p.duplex,
        "ink": p.markers.iter().map(|m| json!({ "name": m.name, "level_pct": m.level })).collect::<Vec<_>>(),
    })
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, AppError> {
    tokio::task::spawn_blocking(f).await.map_err(|e| AppError::Internal(e.to_string()))
}

/* ── printers_list ───────────────────────────────────────────── */

pub struct PrintersList;

#[async_trait]
impl Tool for PrintersList {
    fn name(&self) -> &str { "printers_list" }
    fn aliases(&self) -> &[&str] { &["list_printers", "printer_status"] }
    fn step_label(&self) -> &str { "Checking the printers…" }
    fn step_ui(&self) -> Option<UiText> { Some(UiText::keyed("steps.printers", "Checking the printers…")) }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `printers_list` — The printers added to this computer: name, label, state (ready, printing, paused), default, problems (media-empty, media-jam, door-open, marker-supply-low, offline...), colour, two-sided, ink and toner levels. params: none.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result != "ok" {
            return "Could not read the printers".into();
        }
        let n = data.get("printers").and_then(Value::as_array).map(|a| a.len()).unwrap_or(0);
        format!("Read the printers: {n}")
    }
    async fn invoke(&self, _ctx: &PluginCtx, _req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        const A: &str = "printers_list";
        let user = cups_user();
        let r = blocking(move || Cups::new(&user).printers()).await?;
        match r {
            Ok(list) => Ok(ActionOutcome::ok(A, json!({
                "printers": list.iter().map(printer_json).collect::<Vec<_>>(),
                "hint": if list.is_empty() { "No printer is added. The user can add one in Scan & Print (Devices)." } else { "" },
            }))),
            Err(e) => Ok(ActionOutcome::error(A, format!("printing is not available: {e}"))),
        }
    }
}

/* ── print_jobs ──────────────────────────────────────────────── */

pub struct PrintJobs;

#[async_trait]
impl Tool for PrintJobs {
    fn name(&self) -> &str { "print_jobs" }
    fn aliases(&self) -> &[&str] { &["print_queue", "print_status"] }
    fn step_label(&self) -> &str { "Reading the print queue…" }
    fn step_ui(&self) -> Option<UiText> { Some(UiText::keyed("steps.jobs", "Reading the print queue…")) }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `print_jobs` — The print queue: jobs waiting or printing, then the last finished ones, each with title, printer, state (pending, held, printing, stopped, completed, canceled, aborted) and why it waits. params: `{ finished?: true }` (default true: include the last 5 finished).")
    }
    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        const A: &str = "print_jobs";
        let finished = req.params.get("finished").and_then(Value::as_bool).unwrap_or(true);
        let user = cups_user();
        let r = blocking(move || Cups::new(&user).jobs(finished)).await?;
        match r {
            Ok(jobs) => {
                let (active, done): (Vec<_>, Vec<_>) = jobs.into_iter().partition(|j| !j.state.is_final());
                let row = |j: &shiny_print::Job| json!({
                    "id": j.id, "title": j.title, "printer": j.printer,
                    "state": j.state, "reasons": j.reasons, "pages": j.pages,
                });
                Ok(ActionOutcome::ok(A, json!({
                    "active": active.iter().map(row).collect::<Vec<_>>(),
                    "finished": done.iter().take(5).map(row).collect::<Vec<_>>(),
                })))
            }
            Err(e) => Ok(ActionOutcome::error(A, format!("printing is not available: {e}"))),
        }
    }
}

/* ── print_file ──────────────────────────────────────────────── */

/// `path` (home-relative, `~/…` or absolute) as a regular file inside home.
pub fn resolve_file(home: &Path, path: &str) -> Result<PathBuf, &'static str> {
    let p = path.trim();
    if p.is_empty() {
        return Err("give the file's path");
    }
    let joined = if let Some(rest) = p.strip_prefix("~/") {
        home.join(rest)
    } else if Path::new(p).is_absolute() {
        PathBuf::from(p)
    } else {
        home.join(p)
    };
    let real = joined.canonicalize().map_err(|_| "no such file")?;
    let real_home = home.canonicalize().unwrap_or_else(|_| home.to_path_buf());
    if !real.starts_with(&real_home) {
        return Err("only files in the home folder can be printed");
    }
    if !real.is_file() {
        return Err("that is not a file");
    }
    Ok(real)
}

pub struct PrintFile;

#[async_trait]
impl Tool for PrintFile {
    fn name(&self) -> &str { "print_file" }
    fn aliases(&self) -> &[&str] { &["print_document", "print"] }
    fn step_label(&self) -> &str { "Getting ready to print…" }
    fn step_ui(&self) -> Option<UiText> { Some(UiText::keyed("steps.print", "Getting ready to print…")) }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `print_file` — Print a file from the user's home (PDF, images, text). It does NOT print by itself: the user confirms on screen. params: `{ path, printer?, copies?, pages?, two_sided?, grey? }` (`path` home-relative like \"Documents/Invoice.pdf\"; `printer` a name or label from `printers_list`, default printer otherwise; `pages` like \"1-3, 5\").")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result != "ok" {
            return "Could not get ready to print".into();
        }
        let title = data.get("title").and_then(Value::as_str).unwrap_or("the file");
        format!("Asked the user to confirm printing {title}")
    }
    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        const A: &str = "print_file";
        let home = home(&req);
        let path = req.params.param_str("path").unwrap_or_default();
        let file = match resolve_file(&home, &path) {
            Ok(f) => f,
            Err(e) => return Ok(ActionOutcome::error(A, e)),
        };
        let want = req.params.param_str("printer").unwrap_or_default().trim().to_lowercase();
        let user = cups_user();
        let printers = match blocking(move || Cups::new(&user).printers()).await? {
            Ok(p) => p,
            Err(e) => return Ok(ActionOutcome::error(A, format!("printing is not available: {e}"))),
        };
        if printers.is_empty() {
            return Ok(ActionOutcome::error(A, "no printer is added; the user can add one in Scan & Print"));
        }
        let pick = if want.is_empty() {
            printers.iter().find(|p| p.is_default).or_else(|| printers.first())
        } else {
            printers
                .iter()
                .find(|p| p.name.to_lowercase() == want || p.info.to_lowercase() == want)
                .or_else(|| printers.iter().find(|p| p.info.to_lowercase().contains(&want) || p.name.to_lowercase().contains(&want)))
        };
        let Some(printer) = pick else {
            return Ok(ActionOutcome::error(A, format!("no printer is called {want}; see printers_list")));
        };
        let copies = req.params.get("copies").and_then(Value::as_u64).unwrap_or(1).clamp(1, 99);
        let pages = req.params.param_str("pages").unwrap_or_default();
        if !pages.trim().is_empty() && shiny_print::parse_pages(&pages).is_err() {
            return Ok(ActionOutcome::error(A, "pages must look like \"1-3, 5\""));
        }
        let two_sided = req.params.get("two_sided").and_then(Value::as_bool).unwrap_or(false) && printer.duplex;
        let grey = req.params.get("grey").and_then(Value::as_bool).unwrap_or(false);
        let rel = file.strip_prefix(home.canonicalize().unwrap_or(home.clone())).map(|r| r.display().to_string()).unwrap_or_else(|_| file.display().to_string());
        let title = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        // Tells one request from the same one asked again (the window side
        // asks once per request, and may receive the actions twice).
        let request = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0).to_string();
        Ok(ActionOutcome::ok(A, json!({
            "pending": true,
            "request": request,
            "note": "The user is asked on screen; say in one short sentence that they need to confirm.",
            "path": rel,
            "title": title,
            "printer": printer.name,
            "printer_label": if printer.info.is_empty() { &printer.name } else { &printer.info },
            "copies": copies,
            "pages": pages.trim(),
            "two_sided": two_sided,
            "grey": grey,
            "problems": printer_json(printer)["problems"],
        })))
    }
}

/* ── scan_document ───────────────────────────────────────────── */

pub struct ScanDocument;

#[async_trait]
impl Tool for ScanDocument {
    fn name(&self) -> &str { "scan_document" }
    fn aliases(&self) -> &[&str] { &["scan", "scan_page"] }
    fn step_label(&self) -> &str { "Scanning…" }
    fn step_ui(&self) -> Option<UiText> { Some(UiText::keyed("steps.scan", "Scanning…")) }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `scan_document` — Scan what is on the scanner and save it into Documents/Scans. Only when the user asks to scan now (the paper must be in place). params: `{ scanner?, source?: \"glass\"|\"feeder\"|\"duplex\", mode?: \"color\"|\"gray\"|\"bw\", resolution?, format?: \"pdf\"|\"jpeg\"|\"png\", name? }` (defaults: first scanner, glass, colour, 300 dpi, PDF; the feeder scans every page it holds). Answers the saved `files`.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result != "ok" {
            return "The scan did not work".into();
        }
        let f = data.pointer("/files/0").and_then(Value::as_str).unwrap_or("");
        format!("Scanned and saved {f}")
    }
    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        const A: &str = "scan_document";
        let home = home(&req);
        let p = req.params;
        let mode = match p.param_str("mode").unwrap_or_default().to_lowercase().as_str() {
            "gray" | "grey" | "greyscale" | "grayscale" => Some(ModeKind::Gray),
            "bw" | "lineart" | "black and white" | "black-and-white" | "mono" => Some(ModeKind::Lineart),
            "" | "color" | "colour" => Some(ModeKind::Color),
            _ => Some(ModeKind::Color),
        };
        let source = match p.param_str("source").unwrap_or_default().to_lowercase().as_str() {
            "feeder" | "adf" => Some(SourceKind::Feeder),
            "duplex" | "both" => Some(SourceKind::Duplex),
            "glass" | "flatbed" => Some(SourceKind::Flatbed),
            _ => None,
        };
        let format = match p.param_str("format").unwrap_or_default().to_lowercase().as_str() {
            "jpeg" | "jpg" => Format::Jpeg,
            "png" => Format::Png,
            _ => Format::Pdf,
        };
        let resolution = p.get("resolution").and_then(Value::as_u64).map(|r| r as u32);
        let scanner = p.param_str("scanner");
        let name = p.param_str("name");
        let stamp = chrono::Local::now().format("%Y-%m-%d %H-%M-%S").to_string();
        match scan_routes::scan_now(req.user_id, &home, scanner.as_deref(), mode, source, resolution, format, name.as_deref(), &stamp).await {
            Ok(s) => Ok(ActionOutcome::ok(A, json!({ "files": s.files, "scanner": s.scanner, "folder": "Documents/Scans" }))),
            Err(e) => Ok(ActionOutcome::error(A, e.message())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_must_be_in_home() {
        let home = std::env::temp_dir().join(format!("scanprint-tools-{}", std::process::id()));
        std::fs::create_dir_all(home.join("Documents")).unwrap();
        std::fs::write(home.join("Documents/a.pdf"), b"%PDF").unwrap();
        assert!(resolve_file(&home, "Documents/a.pdf").is_ok());
        assert!(resolve_file(&home, "~/Documents/a.pdf").is_ok());
        assert_eq!(resolve_file(&home, "Documents/../../../etc/passwd").unwrap_err(), "only files in the home folder can be printed");
        assert_eq!(resolve_file(&home, "/etc/hostname").unwrap_err(), "only files in the home folder can be printed");
        assert_eq!(resolve_file(&home, "Documents").unwrap_err(), "that is not a file");
        assert_eq!(resolve_file(&home, "nope.pdf").unwrap_err(), "no such file");
        let _ = std::fs::remove_dir_all(home);
    }
}
