//! Recorder agent tools: everything the window does, for the assistant.
//! Each tool is a thin wrapper over [`crate::store`] and [`crate::ops`],
//! the same code the routes use. Text returned to the model stays English.
//!
//! Recording itself is never started by the assistant: `recorder_record`
//! only opens the window ready to record, and the user presses the button.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use chrono::{Duration as Days, Local, NaiveDate};
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest, UiText};

use crate::store::{self, ListQuery, Recording};
use crate::{files, ops, transcribe, transcript};

/// The longest transcript handed to the model in one answer (characters).
const MAX_TRANSCRIPT: usize = 30_000;
/// How long `recorder_transcribe` waits for the result before answering.
const WAIT: Duration = Duration::from_secs(150);

/// Every tool, in registration order.
pub fn all() -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(RecorderList),
        Arc::new(RecorderSearch),
        Arc::new(RecorderGet),
        Arc::new(RecorderTranscribe),
        Arc::new(RecorderRename),
        Arc::new(RecorderDelete),
        Arc::new(RecorderTrim),
        Arc::new(RecorderExport),
        Arc::new(RecorderRecord),
        Arc::new(RecorderSettings),
    ]
}

/* ── Helpers ────────────────────────────────────────────────── */

fn home(req: &ToolRequest<'_>) -> PathBuf {
    files::home(req.os_home)
}

fn first_str(p: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| p.param_str(k)).filter(|s| !s.trim().is_empty())
}

/// A day from "today", "yesterday", "oggi", "ieri", "N days ago" or
/// "YYYY-MM-DD" (local time).
pub fn parse_day(s: &str) -> Option<NaiveDate> {
    let s = s.trim().to_lowercase();
    let today = Local::now().date_naive();
    match s.as_str() {
        "today" | "oggi" => return Some(today),
        "yesterday" | "ieri" => return Some(today - Days::days(1)),
        _ => {}
    }
    if let Some(n) = s.strip_suffix(" days ago").and_then(|n| n.trim().parse::<i64>().ok()) {
        return Some(today - Days::days(n));
    }
    NaiveDate::parse_from_str(&s, "%Y-%m-%d").ok()
}

/// The recording named by the call: `id` (an id, "latest", or a title).
fn target(ctx: &PluginCtx, req: &ToolRequest<'_>) -> Result<Recording, AppError> {
    let key = first_str(req.params, &["id", "recording_id", "recording", "title", "name"])
        .ok_or_else(|| AppError::BadRequest("id required (an id from recorder_list, \"latest\", or the exact title)".into()))?;
    store::resolve(ctx.db(), req.user_id, &key)
}

/// What the model needs to refer to a recording again.
fn brief(r: &Recording) -> Value {
    json!({
        "id": r.id,
        "title": r.title,
        "recorded_at": r.created_at,
        "duration": transcript::clock(r.duration),
        "duration_seconds": (r.duration * 10.0).round() / 10.0,
        "tags": r.tags,
        "state": r.state,
        "transcript": match r.transcript_state.as_str() {
            "done" => "available",
            "running" => "in progress",
            "failed" => "failed",
            _ => if r.transcript.is_empty() { "none" } else { "available" },
        },
        "file": r.file_name(),
    })
}

fn with_transcript(r: &Recording, home: &std::path::Path) -> Value {
    let mut v = brief(r);
    let words = r.word_list();
    let mut text = transcript::timed_text(&words);
    if text.chars().count() > MAX_TRANSCRIPT {
        text = text.chars().take(MAX_TRANSCRIPT).collect::<String>() + "\n[transcript cut here: it is longer]";
    }
    v["transcript_text"] = json!(text);
    v["transcript_language"] = json!(r.transcript_lang);
    if r.transcript_state == "failed" {
        v["transcript_error"] = json!(r.transcript_error);
    }
    v["path"] = json!(files::rel_to_home(home, std::path::Path::new(&r.path)).unwrap_or_else(|| r.path.clone()));
    v
}

fn ui(key: &str, text: &str) -> Option<UiText> {
    Some(UiText::keyed(key, text))
}

fn title_of(d: &Value) -> String {
    d.get("title").and_then(Value::as_str).unwrap_or("recording").to_string()
}

macro_rules! tool {
    ($ty:ident, $name:literal, [$($alias:literal),*], $step_key:literal, $label:literal, $doc:literal, |$ctx:ident, $req:ident| $body:block, |$d:ident| $human:expr) => {
        pub struct $ty;
        #[async_trait]
        impl Tool for $ty {
            fn name(&self) -> &str { $name }
            fn aliases(&self) -> &[&str] { &[$($alias),*] }
            fn step_label(&self) -> &str { $label }
            fn step_ui(&self) -> Option<UiText> { ui($step_key, $label) }
            fn doc_fragment(&self) -> Option<&str> { Some($doc) }
            fn humanize(&self, r: &str, $d: &Value) -> String {
                if r == "error" { format!("{} failed", $name) } else { $human }
            }
            async fn invoke(&self, $ctx: &PluginCtx, $req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> $body
        }
    };
}

fn list_rows(hits: &[store::Hit]) -> Vec<Value> {
    hits.iter()
        .map(|h| {
            let mut v = brief(&h.rec);
            if let Some(t) = &h.match_text {
                v["match"] = json!(t);
                v["match_at"] = json!(transcript::clock(h.match_at.unwrap_or(0.0)));
            }
            v
        })
        .collect()
}

/* ── Tools ──────────────────────────────────────────────────── */

tool!(RecorderList, "recorder_list", ["list_recordings", "recordings", "voice_memos"], "steps.list", "Looking at your recordings…",
    "- `recorder_list` — List voice recordings, newest first. params: `{ day?: \"today\"|\"yesterday\"|\"YYYY-MM-DD\", tag?: string, limit?: number (default 20) }`. Returns ids, titles, times, durations and whether a transcript exists.",
    |ctx, req| {
        let p = req.params;
        let day = match p.param_str("day").or_else(|| p.param_str("date")) {
            Some(d) => Some(parse_day(&d).ok_or_else(|| AppError::BadRequest(format!("unknown day \"{d}\": use today, yesterday or YYYY-MM-DD")))?),
            None => None,
        };
        let limit = p.param_u32("limit").map(|n| n.clamp(1, 200) as usize).unwrap_or(20);
        let hits = store::list(ctx.db(), req.user_id, &ListQuery { q: None, tag: p.param_str("tag"), day, limit: Some(limit) })?;
        Ok(ActionOutcome::ok("recorder_list", json!({ "recordings": list_rows(&hits), "count": hits.len() })))
    },
    |d| format!("Listed {} recording(s)", d["count"].as_u64().unwrap_or(0)));

tool!(RecorderSearch, "recorder_search", ["search_recordings", "find_recording"], "steps.search", "Searching your recordings…",
    "- `recorder_search` — Find recordings whose title, tags or transcript contain words. params: `{ query: string, day?: \"today\"|\"yesterday\"|\"YYYY-MM-DD\", limit?: number }`. Each hit carries the matching transcript line and its time.",
    |ctx, req| {
        let p = req.params;
        let q = first_str(p, &["query", "q", "text"]).ok_or_else(|| AppError::BadRequest("query required".into()))?;
        let day = p.param_str("day").as_deref().and_then(parse_day);
        let limit = p.param_u32("limit").map(|n| n.clamp(1, 100) as usize).unwrap_or(20);
        let hits = store::list(ctx.db(), req.user_id, &ListQuery { q: Some(q.clone()), tag: None, day, limit: Some(limit) })?;
        Ok(ActionOutcome::ok("recorder_search", json!({ "query": q, "recordings": list_rows(&hits), "count": hits.len() })))
    },
    |d| format!("Found {} recording(s)", d["count"].as_u64().unwrap_or(0)));

tool!(RecorderGet, "recorder_get", ["recorder_read", "get_recording", "read_recording"], "steps.get", "Reading the recording…",
    "- `recorder_get` — One recording's details and its transcript with `[m:ss]` times. params: `{ id: string (an id, \"latest\", or the title) }`. If there is no transcript yet, call recorder_transcribe.",
    |ctx, req| {
        let r = target(ctx, &req)?;
        Ok(ActionOutcome::ok("recorder_get", with_transcript(&r, &home(&req))))
    },
    |d| format!("Read recording \"{}\"", title_of(d)));

tool!(RecorderTranscribe, "recorder_transcribe", ["transcribe_recording", "recorder_transcript"], "steps.transcribe", "Transcribing the recording…",
    "- `recorder_transcribe` — Transcribe a recording with the local speech recognition and return the text with times. Waits up to about two minutes. params: `{ id: string (an id, \"latest\", or the title), lang?: string (e.g. \"it\", \"en\"; default: the user's language), force?: boolean (redo an existing transcript) }`",
    |ctx, req| {
        let r = target(ctx, &req)?;
        let h = home(&req);
        let force = req.params.param_bool("force").unwrap_or(false);
        if r.transcript_state == "done" && !force && transcribe::progress(&r.id).is_none() {
            return Ok(ActionOutcome::ok("recorder_transcribe", with_transcript(&r, &h)));
        }
        let lang = transcribe::lang_code(req.params.param_str("lang").as_deref().or(Some(req.ctx.lang.as_str())));
        if let Err(e) = transcribe::start(Arc::new(ctx.clone()), req.user_id, &r, lang, None) {
            return Ok(ActionOutcome::error("recorder_transcribe", e.to_string()));
        }
        let t0 = std::time::Instant::now();
        while transcribe::progress(&r.id).is_some() && t0.elapsed() < WAIT {
            tokio::time::sleep(Duration::from_millis(800)).await;
        }
        let r = store::must_get(ctx.db(), req.user_id, &r.id)?;
        match r.transcript_state.as_str() {
            "done" => Ok(ActionOutcome::ok("recorder_transcribe", with_transcript(&r, &h))),
            "failed" => Ok(ActionOutcome::error("recorder_transcribe", format!("transcription failed: {}", r.transcript_error))),
            _ => {
                let mut v = brief(&r);
                v["note"] = json!(format!(
                    "Still transcribing ({}% done). Tell the user it is in progress; call recorder_get later for the text.",
                    (transcribe::progress(&r.id).unwrap_or(0.0) * 100.0).round()
                ));
                Ok(ActionOutcome::ok("recorder_transcribe", v))
            }
        }
    },
    |d| format!("Transcribed \"{}\"", title_of(d)));

tool!(RecorderRename, "recorder_rename", ["rename_recording", "recorder_tag", "recorder_update"], "steps.rename", "Renaming the recording…",
    "- `recorder_rename` — Rename a recording (the file is renamed too) and/or set its tags. params: `{ id: string, title?: string, tags?: string[] (replaces the tags) }`",
    |ctx, req| {
        let r = target(ctx, &req)?;
        let p = req.params;
        let title = first_str(p, &["title", "new_title", "new_name"]);
        if title.is_none() && p.get("tags").is_none() {
            return Err(AppError::BadRequest("title or tags required".into()));
        }
        let db = ctx.db();
        if let Some(t) = title {
            ops::rename(db, req.user_id, &r.id, &t)?;
        }
        if p.get("tags").is_some() {
            store::set_tags(db, req.user_id, &r.id, &transcript::tags_from_value(p.get("tags")))?;
        }
        let r = store::must_get(db, req.user_id, &r.id)?;
        Ok(ActionOutcome::ok("recorder_rename", brief(&r)))
    },
    |d| format!("Updated recording \"{}\"", title_of(d)));

tool!(RecorderDelete, "recorder_delete", ["delete_recording", "remove_recording"], "steps.delete", "Deleting the recording…",
    "- `recorder_delete` — Delete a recording: its file goes to the Files trash (restorable there), its transcript is removed. Only when the user asked to delete it. params: `{ id: string }`",
    |ctx, req| {
        let r = target(ctx, &req)?;
        Ok(ActionOutcome::ok("recorder_delete", ops::delete(ctx.db(), &home(&req), req.user_id, &r.id)?))
    },
    |d| format!("Deleted recording \"{}\"", title_of(d)));

tool!(RecorderTrim, "recorder_trim", ["trim_recording", "cut_recording"], "steps.trim", "Trimming the recording…",
    "- `recorder_trim` — Keep only part of a recording (seconds from its start); the original file goes to the Files trash. Needs ffmpeg. params: `{ id: string, start?: number (default 0), end?: number (default: the end) }`",
    |ctx, req| {
        let r = target(ctx, &req)?;
        let p = req.params;
        let r = ops::trim(ctx.db(), &home(&req), req.user_id, &r.id, p.param_f64("start").unwrap_or(0.0), p.param_f64("end").unwrap_or(0.0)).await?;
        Ok(ActionOutcome::ok("recorder_trim", brief(&r)))
    },
    |d| format!("Trimmed \"{}\" to {}", title_of(d), d["duration"].as_str().unwrap_or("")));

tool!(RecorderExport, "recorder_export", ["export_recording", "convert_recording", "share_recording"], "steps.export", "Exporting the recording…",
    "- `recorder_export` — Copy a recording to a folder in the user's home, converted if asked (mp3, wav, m4a, ogg need ffmpeg; webm is the original). params: `{ id: string, format?: \"webm\"|\"mp3\"|\"wav\"|\"m4a\"|\"ogg\", folder?: string (home-relative, default the export folder from settings, normally Music) }`. Returns the new file's path.",
    |ctx, req| {
        let r = target(ctx, &req)?;
        let p = req.params;
        let v = ops::export(ctx.db(), &home(&req), req.user_id, &r.id, p.param_str("format").as_deref(), p.param_str("folder").as_deref()).await?;
        Ok(ActionOutcome::ok("recorder_export", v))
    },
    |d| format!("Exported to {}", d["path"].as_str().unwrap_or("a file")));

tool!(RecorderRecord, "recorder_record", ["recorder_record_start", "record_voice", "start_recording", "voice_memo"], "steps.record", "Getting the recorder ready…",
    "- `recorder_record` — Open the Recorder ready to record a voice memo. It does NOT record: the user presses the record button themselves (privacy). params: `{ title?: string }`",
    |ctx, req| {
        let _ = ctx;
        let title = first_str(req.params, &["title", "name"]);
        Ok(ActionOutcome::ok("recorder_record", json!({
            "pending": true,
            "title": title,
            "note": "Nothing is being recorded. The Recorder window is open and ready: tell the user, in one short sentence, to press the record button when they want to start.",
        })))
    },
    |d| { let _ = d; "Opened the recorder, ready to record".to_string() });

tool!(RecorderSettings, "recorder_settings", ["recorder_config"], "steps.settings", "Checking the recorder settings…",
    "- `recorder_settings` — Read or change where recordings are saved and exported, and whether new ones are transcribed automatically. params: `{ folder?: string (home-relative, e.g. \"Recordings\"), export_folder?: string, auto_transcribe?: boolean }` (no params = read)",
    |ctx, req| {
        let p = req.params;
        let db = ctx.db();
        let mut s = store::settings(db, req.user_id)?;
        let mut changed = false;
        if let Some(f) = p.param_str("folder") {
            s.folder = files::clean_folder(&f, files::DEFAULT_FOLDER)?;
            changed = true;
        }
        if let Some(f) = p.param_str("export_folder") {
            s.export_folder = files::clean_folder(&f, files::DEFAULT_EXPORT_FOLDER)?;
            changed = true;
        }
        if let Some(a) = p.param_bool("auto_transcribe") {
            s.auto_transcribe = a;
            changed = true;
        }
        if changed {
            store::save_settings(db, req.user_id, &s)?;
        }
        Ok(ActionOutcome::ok("recorder_settings", json!({
            "folder": s.folder,
            "export_folder": s.export_folder,
            "auto_transcribe": s.auto_transcribe,
            "changed": changed,
        })))
    },
    |d| if d["changed"].as_bool().unwrap_or(false) { "Updated the recorder settings".into() } else { "Read the recorder settings".into() });

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_are_understood() {
        let today = Local::now().date_naive();
        assert_eq!(parse_day("today"), Some(today));
        assert_eq!(parse_day("Ieri"), Some(today - Days::days(1)));
        assert_eq!(parse_day("3 days ago"), Some(today - Days::days(3)));
        assert_eq!(parse_day("2026-12-01"), NaiveDate::from_ymd_opt(2026, 12, 1));
        assert_eq!(parse_day("someday"), None);
    }

    #[test]
    fn every_tool_is_documented_and_unique() {
        let tools = all();
        let mut names = std::collections::HashSet::new();
        for t in &tools {
            assert!(names.insert(t.name().to_string()), "duplicate {}", t.name());
            let doc = t.doc_fragment().expect("documented");
            assert!(doc.contains(t.name()));
        }
        for required in ["recorder_list", "recorder_search", "recorder_get", "recorder_transcribe", "recorder_rename", "recorder_delete", "recorder_record"] {
            assert!(names.contains(required), "missing {required}");
        }
    }
}
