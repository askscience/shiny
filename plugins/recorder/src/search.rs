//! What Recorder offers to the desktop search (`shiny_plugin_sdk::search`):
//! one item per finished voice memo. The title is the memo's title, the
//! subtitle its local date, length and tags, and the body the transcript
//! (kept only when the user allows contents for Recorder). The audio file is
//! already in the files index; what only the recorder knows is the title, the
//! tags and the transcript.
//!
//! The store calls [`changed`] and [`gone`] after each write (a recording
//! finished or imported, renamed, tagged, trimmed, transcribed, deleted);
//! [`all`] is the full list for a rebuild.

use std::sync::Arc;

use chrono::{DateTime, Local};
use serde_json::json;
use shiny_plugin_sdk::db::Db;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem};
use shiny_plugin_sdk::services::PluginCtx;

use crate::store::Recording;

fn secs(iso: &str) -> i64 {
    DateTime::parse_from_rfc3339(iso)
        .map(|d| d.timestamp())
        .unwrap_or(0)
}

/// "2026-12-05 14:03 · 3:12 · #idea #work"
fn subtitle(rec: &Recording) -> String {
    let mut parts = Vec::new();
    if let Ok(d) = DateTime::parse_from_rfc3339(&rec.created_at) {
        parts.push(d.with_timezone(&Local).format("%Y-%m-%d %H:%M").to_string());
    }
    let total = rec.duration.max(0.0).round() as i64;
    if total > 0 {
        parts.push(if total >= 3600 {
            format!("{}:{:02}:{:02}", total / 3600, total / 60 % 60, total % 60)
        } else {
            format!("{}:{:02}", total / 60, total % 60)
        });
    }
    if !rec.tags.is_empty() {
        parts.push(
            rec.tags
                .iter()
                .map(|t| format!("#{t}"))
                .collect::<Vec<_>>()
                .join(" "),
        );
    }
    parts.join(" · ")
}

/// Only finished memos are offered (not one being recorded).
fn listed(rec: &Recording) -> bool {
    rec.state == "ready"
}

pub fn item(rec: &Recording) -> SearchItem {
    let title = if rec.title.trim().is_empty() {
        rec.file_name()
    } else {
        rec.title.clone()
    };
    SearchItem::new(&rec.id, "memo", title)
        .subtitle(subtitle(rec))
        .body(&rec.transcript)
        .open(json!({ "memo": rec.id }))
        .updated(secs(&rec.updated_at))
}

/// A memo was written: in the index once it is finished.
pub fn changed(db: &Db, uid: &str, id: &str) {
    if !shiny_plugin_sdk::host::available() {
        return;
    }
    if let Ok(Some(rec)) = crate::store::get(db, uid, id) {
        if listed(&rec) {
            put_soon(uid, vec![item(&rec)]);
        }
    }
}

/// A memo deleted.
pub fn gone(uid: &str, id: &str) {
    remove_soon(uid, vec![id.to_string()]);
}

/// Every finished memo of one user.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    Ok(crate::store::all(ctx.db(), &uid)?
        .iter()
        .filter(|r| listed(r))
        .map(item)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memo() -> Recording {
        Recording {
            id: "r1".into(),
            title: "Idea for the garden".into(),
            path: "/home/u/Recordings/idea.webm".into(),
            mime: "audio/webm".into(),
            size: 10,
            duration: 192.4,
            state: "ready".into(),
            chunks: 3,
            tags: vec!["idea".into(), "home".into()],
            transcript: "plant the tomatoes near the wall".into(),
            words: String::new(),
            transcript_lang: "en".into(),
            transcript_state: "done".into(),
            transcript_error: String::new(),
            peaks: String::new(),
            created_at: "2026-12-05T10:04:12.345Z".into(),
            updated_at: "2026-12-05T10:10:00.000Z".into(),
        }
    }

    #[test]
    fn a_memo_becomes_an_item_that_opens_it() {
        let rec = memo();
        let it = item(&rec);
        assert_eq!(it.key, "r1");
        assert_eq!(it.kind, "memo");
        assert_eq!(it.title, "Idea for the garden");
        assert!(it.subtitle.contains("2026-12-0"), "{}", it.subtitle);
        assert!(
            it.subtitle.contains("3:12") && it.subtitle.ends_with("#idea #home"),
            "{}",
            it.subtitle
        );
        assert_eq!(it.body, "plant the tomatoes near the wall");
        assert_eq!(it.open, json!({ "memo": "r1" }));
        assert_eq!(it.updated, 1_796_465_400);
        // A memo still being recorded is not offered; an untitled one shows its file.
        assert!(!listed(&Recording {
            state: "recording".into(),
            ..memo()
        }));
        assert_eq!(
            item(&Recording {
                title: " ".into(),
                ..memo()
            })
            .title,
            "idea.webm"
        );
    }
}
