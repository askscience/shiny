//! Follow a print job sent from LiteAura and tell the user how it went.
//!
//! `POST /api/print` and `/api/print/document` start one watcher per job.
//! It polls CUPS (fast at first, then slower) until the job ends, and sends a
//! notification when it is printed, when it fails, and once per problem
//! that holds it up (paper out, jam, offline, a door open, ink out). The
//! notice belongs to the Scan & Print plugin and opens its queue on that job,
//! so it is only sent while that plugin is installed; without it the print
//! dialog's "Sent to…" toast is all the user gets, as before.

use std::collections::HashSet;
use std::time::Duration;

use serde_json::{json, Value};
use shiny_print::{Cups, Job, JobState};

use crate::plugins::PluginManager;

/// The plugin whose window shows the queue.
pub const PLUGIN: &str = "scanprint";

/// Poll every 3 s for the first five minutes, then every 15 s.
const FAST: Duration = Duration::from_secs(3);
const SLOW: Duration = Duration::from_secs(15);
const FAST_FOR: Duration = Duration::from_secs(300);
/// A job still not done after this is left alone.
const GIVE_UP: Duration = Duration::from_secs(12 * 3600);

/// Problems worth a notification, by printer-state reason (most specific
/// first), and the notice's title key.
const PROBLEMS: &[(&str, &str, &str)] = &[
    ("media-jam", "print.notify.jam", "Paper jam on {printer}"),
    ("media-empty", "print.notify.noPaper", "Out of paper on {printer}"),
    ("media-needed", "print.notify.noPaper", "Out of paper on {printer}"),
    ("door-open", "print.notify.door", "A door is open on {printer}"),
    ("cover-open", "print.notify.door", "A door is open on {printer}"),
    ("toner-empty", "print.notify.noInk", "Out of ink on {printer}"),
    ("marker-supply-empty", "print.notify.noInk", "Out of ink on {printer}"),
    ("offline", "print.notify.offline", "{printer} is offline"),
];

/// What a watcher has already said about its job.
#[derive(Debug, Default)]
pub struct Told {
    problems: HashSet<&'static str>,
    done: bool,
}

/// Something to tell the user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    Printed,
    Failed,
    /// A title key from [`PROBLEMS`] and its English.
    Problem(&'static str, &'static str),
}

/// The next thing to say about `job`, given its printer's state reasons.
/// Each problem is told once per job; the end once.
pub fn next_event(job: &Job, printer_reasons: &[String], told: &mut Told) -> Option<Event> {
    if told.done {
        return None;
    }
    match job.state {
        JobState::Completed => {
            told.done = true;
            return Some(Event::Printed);
        }
        JobState::Aborted => {
            told.done = true;
            return Some(Event::Failed);
        }
        JobState::Canceled => {
            told.done = true;
            return None;
        }
        _ => {}
    }
    // A held job waits on the user, not the printer.
    if job.state == JobState::Held {
        return None;
    }
    let reasons = printer_reasons.iter().chain(job.reasons.iter());
    let active: Vec<&str> = reasons.map(String::as_str).collect();
    for (reason, key, english) in PROBLEMS {
        if active.contains(reason) && told.problems.insert(key) {
            return Some(Event::Problem(key, english));
        }
    }
    None
}

/// The notification for `event` (the shape `api::notify` relays).
pub fn notice(event: &Event, job_id: i32, title: &str, printer: &str) -> Value {
    let (title_key, english, body_key, body, kind) = match event {
        Event::Printed => ("print.notify.done", "Printed", "print.notify.jobOn", "{title} on {printer}", "info"),
        Event::Failed => ("print.notify.failed", "Could not print", "print.notify.jobOn", "{title} on {printer}", "info"),
        Event::Problem(key, english) => (*key, *english, "print.notify.waiting", "{title} is waiting", "reminder"),
    };
    let fill = |s: &str| s.replace("{title}", title).replace("{printer}", printer);
    let tag = match event {
        Event::Printed => "done".to_string(),
        Event::Failed => "failed".to_string(),
        Event::Problem(key, _) => key.trim_start_matches("print.notify.").to_string(),
    };
    json!({
        "id": uuid::Uuid::new_v4().to_string(),
        "plugin": PLUGIN,
        "kind": kind,
        "title": fill(english),
        "body": fill(body),
        "title_key": title_key,
        "body_key": body_key,
        "params": { "title": title, "printer": printer },
        "action": { "args": { "section": "queue", "job": job_id } },
        "dedupe_key": format!("print-{job_id}-{tag}"),
        "at": chrono::Utc::now().timestamp_millis(),
    })
}

/// Follow `job` on `printer` for `user_id` (CUPS knows them as `cups_user`).
/// `title` is the job's name in the notices; the printer is named as people
/// see it (`printer-info`).
pub fn watch(plugins: PluginManager, user_id: String, cups_user: String, job: i32, printer: String, title: String) {
    tokio::spawn(async move {
        let started = std::time::Instant::now();
        let mut told = Told::default();
        let mut printer_label = printer.clone();
        loop {
            let elapsed = started.elapsed();
            if elapsed > GIVE_UP {
                return;
            }
            tokio::time::sleep(if elapsed < FAST_FOR { FAST } else { SLOW }).await;
            let cups = Cups::new(&cups_user);
            let name = printer.clone();
            let read = tokio::task::spawn_blocking(move || {
                let job = cups.job(job)?;
                let queue = cups.printer(&name).ok();
                Ok::<_, shiny_print::Error>((job, queue))
            })
            .await;
            let (state, queue) = match read {
                Ok(Ok(pair)) => pair,
                // Gone (purged) or CUPS away: stop quietly.
                Ok(Err(shiny_print::Error::NotFound)) | Err(_) => return,
                Ok(Err(_)) => continue,
            };
            let reasons = match queue {
                Some(q) => {
                    if !q.info.trim().is_empty() {
                        printer_label = q.info;
                    }
                    q.reasons
                }
                None => Vec::new(),
            };
            if let Some(event) = next_event(&state, &reasons, &mut told) {
                if plugins.is_installed(PLUGIN) {
                    crate::api::notify::deliver(&user_id, notice(&event, job, &title, &printer_label));
                }
            }
            if told.done || state.state.is_final() {
                return;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(state: JobState, reasons: &[&str]) -> Job {
        Job {
            id: 7,
            printer: "Office".into(),
            title: "Report".into(),
            state,
            reasons: reasons.iter().map(|r| r.to_string()).collect(),
            user: "anna".into(),
            created: None,
            completed: None,
            pages: None,
        }
    }

    #[test]
    fn problems_are_told_once_then_the_end() {
        let mut told = Told::default();
        let paper = vec!["media-empty".to_string()];
        assert_eq!(next_event(&job(JobState::Printing, &[]), &[], &mut told), None);
        assert_eq!(
            next_event(&job(JobState::Stopped, &[]), &paper, &mut told),
            Some(Event::Problem("print.notify.noPaper", "Out of paper on {printer}"))
        );
        assert_eq!(next_event(&job(JobState::Stopped, &[]), &paper, &mut told), None);
        assert_eq!(next_event(&job(JobState::Completed, &[]), &[], &mut told), Some(Event::Printed));
        assert_eq!(next_event(&job(JobState::Completed, &[]), &[], &mut told), None);
    }

    #[test]
    fn cancelled_and_held_jobs_say_nothing() {
        let mut told = Told::default();
        assert_eq!(next_event(&job(JobState::Held, &[]), &["offline".to_string()], &mut told), None);
        assert_eq!(next_event(&job(JobState::Canceled, &[]), &[], &mut told), None);
        assert!(told.done);
        let mut told = Told::default();
        assert_eq!(next_event(&job(JobState::Aborted, &[]), &[], &mut told), Some(Event::Failed));
    }

    #[test]
    fn the_notice_opens_the_job() {
        let n = notice(&Event::Problem("print.notify.offline", "{printer} is offline"), 7, "Report", "Office");
        assert_eq!(n["title"], "Office is offline");
        assert_eq!(n["plugin"], PLUGIN);
        assert_eq!(n["action"]["args"]["job"], 7);
        assert_eq!(n["dedupe_key"], "print-7-offline");
    }
}
