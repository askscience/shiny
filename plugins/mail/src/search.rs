//! What Mail offers to the desktop search (`shiny_plugin_sdk::search`): one
//! item per cached message outside the Trash, Junk and Drafts folders, the
//! subject as the title, the sender and the date as the subtitle and the
//! plain text (quoted lines dropped) as the body. Mail is private, so its
//! default level is `off`: the user turns it on in Settings, and the host
//! keeps the body only when the user also allows contents.
//!
//! The key is the cache row id (`account:folder:uid`). The cache and the sync
//! call [`refresh`] and [`gone`] after each write, so the index follows while
//! the plugin runs; [`all`] is the full list for a rebuild.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde_json::{json, Value as Json};
use shiny_plugin_sdk::db::{Db, Value};
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::as_text;

use crate::cache;

/// The most messages the full list sends, newest first.
const MAX_ITEMS: usize = 20_000;
/// Rows read per page while building the full list.
const PAGE: usize = 500;
/// Items per update request during a sync.
const CHUNK: usize = 200;

/// Columns an item is built from; the bodies are cut in SQL so a huge
/// message never reaches memory whole.
const COLS: &str = "id, account_id, folder, uid, subject, from_json, from_addr, sent_at, \
    substr(body_text, 1, 24000), substr(body_html, 1, 64000), CAST(strftime('%s', updated_at) AS INTEGER)";

/// The search key of a cached message (the cache row id).
pub fn key(account_id: &str, folder: &str, uid: &str) -> String {
    format!("{account_id}:{}:{uid}", cache::canon_folder(folder))
}

/// Folders whose mail stays out of the index: Trash, Junk and Drafts.
fn hidden_folders(db: &Db, user_id: &str, account_id: &str) -> Result<HashSet<String>, AppError> {
    let folders = cache::folders(db, user_id, account_id)?;
    Ok(["\\Trash", "\\Junk", "\\Drafts"]
        .iter()
        .filter_map(|role| cache::folder_for_role(&folders, role))
        .map(|f| cache::canon_folder(&f))
        .collect())
}

/// True when the mail of `folder` belongs in the index.
pub fn indexed_folder(db: &Db, user_id: &str, account_id: &str, folder: &str) -> bool {
    match hidden_folders(db, user_id, account_id) {
        Ok(hidden) => !hidden.contains(&cache::canon_folder(folder)),
        Err(_) => false,
    }
}

/// The sender's name, else the address.
fn sender(from_json: &str, from_addr: &str) -> String {
    let parsed: Json = serde_json::from_str(from_json).unwrap_or(Json::Null);
    let first = parsed.as_array().and_then(|a| a.first());
    let name = first.and_then(|o| o["name"].as_str()).unwrap_or("").trim();
    let email = first.and_then(|o| o["email"].as_str()).unwrap_or("").trim();
    if !name.is_empty() {
        name.to_string()
    } else if !email.is_empty() {
        email.to_string()
    } else {
        from_addr.split(',').next().unwrap_or("").trim().to_string()
    }
}

/// `2026-03-02T09:00:00Z` as Unix seconds.
fn sent_secs(sent_at: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(sent_at)
        .ok()
        .map(|d| d.timestamp())
}

/// The readable text of a message: quoted lines and the "... wrote:" line
/// above them dropped; the HTML stripped of tags when there is no text part.
pub fn plain_body(text: &str, html: &str) -> String {
    let source = if text.trim().is_empty() {
        strip_html(html)
    } else {
        text.replace('\r', "")
    };
    let lines: Vec<&str> = source.lines().collect();
    let mut out: Vec<&str> = Vec::with_capacity(lines.len());
    for (i, line) in lines.iter().enumerate() {
        let t = line.trim();
        if t.starts_with('>') {
            continue;
        }
        let quote_follows = lines[i + 1..]
            .iter()
            .map(|l| l.trim())
            .find(|l| !l.is_empty())
            .is_some_and(|l| l.starts_with('>'));
        if t.ends_with(':') && quote_follows {
            continue;
        }
        if t.is_empty() && out.last().is_some_and(|l: &&str| l.trim().is_empty()) {
            continue;
        }
        out.push(line.trim_end());
    }
    out.join("\n").trim().to_string()
}

/// Tags out, the content of `<style>`, `<script>` and `<head>` dropped, a
/// few entities decoded, block ends as line breaks.
fn strip_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len() / 2);
    let mut rest = html;
    while let Some(start) = rest.find('<') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let Some(end) = after.find('>') else {
            rest = "";
            break;
        };
        let tag = after[..end].trim_start_matches('/').to_ascii_lowercase();
        let name: String = tag
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect();
        rest = &after[end + 1..];
        if !after.starts_with('/') && matches!(name.as_str(), "style" | "script" | "head") {
            let close = format!("</{name}");
            match rest.to_ascii_lowercase().find(&close) {
                Some(i) => {
                    let skip = rest[i..].find('>').map(|j| i + j + 1).unwrap_or(rest.len());
                    rest = &rest[skip..];
                }
                None => rest = "",
            }
            continue;
        }
        if matches!(
            name.as_str(),
            "br" | "p" | "div" | "tr" | "li" | "h1" | "h2" | "h3" | "h4" | "blockquote"
        ) {
            out.push('\n');
        }
    }
    out.push_str(rest);
    let out = out
        .replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&");
    out.lines()
        .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
        .collect::<Vec<_>>()
        .join("\n")
}

/// One item from a row of [`COLS`].
fn item_from_row(r: &[Value]) -> SearchItem {
    let (id, account_id, folder, uid) = (
        as_text(&r[0]),
        as_text(&r[1]),
        as_text(&r[2]),
        as_text(&r[3]),
    );
    let subject = as_text(&r[4]);
    let title = if subject.trim().is_empty() {
        "(no subject)".to_string()
    } else {
        subject.trim().to_string()
    };
    let from = sender(&as_text(&r[5]), &as_text(&r[6]));
    let sent_at = as_text(&r[7]);
    let date = sent_at.get(..10).unwrap_or("");
    let subtitle = [from.as_str(), date]
        .iter()
        .filter(|s| !s.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(" · ");
    let changed = match &r[10] {
        Value::Int(n) => *n,
        _ => 0,
    };
    SearchItem::new(&id, "mail", title)
        .subtitle(subtitle)
        .body(plain_body(&as_text(&r[8]), &as_text(&r[9])))
        .open(json!({ "account": account_id, "folder": folder, "message": uid }))
        .updated(sent_secs(&sent_at).unwrap_or(changed))
}

/// The items of some cached messages of one folder (missing ones skipped).
pub fn items_for(
    db: &Db,
    user_id: &str,
    account_id: &str,
    folder: &str,
    uids: &[String],
) -> Result<Vec<SearchItem>, AppError> {
    let mut items = Vec::with_capacity(uids.len());
    for uid in uids {
        let rows = db.query(
            &format!("SELECT {COLS} FROM mail_messages WHERE id = ?1 AND user_id = ?2"),
            &[
                Value::text(key(account_id, folder, uid)),
                Value::text(user_id),
            ],
        )?;
        if let Some(r) = rows.first() {
            items.push(item_from_row(r));
        }
    }
    Ok(items)
}

/// Messages of one folder were cached or rewritten: send them again, unless
/// the folder is one that stays out of the index.
pub fn refresh(db: &Db, user_id: &str, account_id: &str, folder: &str, uids: &[String]) {
    if uids.is_empty() || !indexed_folder(db, user_id, account_id, folder) {
        return;
    }
    match items_for(db, user_id, account_id, folder, uids) {
        Ok(items) => {
            let mut items = items.into_iter().peekable();
            while items.peek().is_some() {
                put_soon(user_id, items.by_ref().take(CHUNK).collect());
            }
        }
        Err(e) => tracing::debug!("mail search: {e}"),
    }
}

/// Messages gone from the cache (moved, deleted, expunged), by key.
pub fn gone(user_id: &str, keys: Vec<String>) {
    remove_soon(user_id, keys);
}

/// Every cached message of one user outside Trash, Junk and Drafts, newest
/// first, at most [`MAX_ITEMS`].
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let db = ctx.db();
    let mut hidden: HashMap<String, HashSet<String>> = HashMap::new();
    let mut items = Vec::new();
    let mut offset = 0usize;
    while items.len() < MAX_ITEMS {
        let rows = db.query(
            &format!("SELECT {COLS} FROM mail_messages WHERE user_id = ?1 ORDER BY sent_at DESC, id LIMIT ?2 OFFSET ?3"),
            &[Value::text(&uid), Value::Int(PAGE as i64), Value::Int(offset as i64)],
        )?;
        offset += rows.len();
        for r in &rows {
            let account_id = as_text(&r[1]);
            if !hidden.contains_key(&account_id) {
                let set = hidden_folders(db, &uid, &account_id)?;
                hidden.insert(account_id.clone(), set);
            }
            if hidden[&account_id].contains(&as_text(&r[2])) {
                continue;
            }
            items.push(item_from_row(r));
            if items.len() >= MAX_ITEMS {
                break;
            }
        }
        if rows.len() < PAGE {
            break;
        }
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str, special_use: &str) -> crate::imap::FolderInfo {
        crate::imap::FolderInfo {
            name: name.into(),
            special_use: special_use.into(),
            total: 1,
            unread: 0,
        }
    }

    #[test]
    fn a_cached_message_becomes_an_item_that_opens_it() {
        let db = cache::tests::test_db();
        let row = json!({
            "uid": "42", "subject": "Cena sabato", "message_id": "<a@x>",
            "from_json": [{"name": "Ann", "email": "ann@example.com"}], "from_addr": "Ann <ann@example.com>",
            "sent_at": "2026-03-02T09:00:00Z",
            "text": "Ci vediamo alle 8?\n\nOn Mon, Bob wrote:\n> old text\n> more",
        });
        cache::upsert(&db, "u1", "acc", "Inbox", &row).unwrap();
        let items = items_for(&db, "u1", "acc", "INBOX", &["42".into()]).unwrap();
        let it = &items[0];
        assert_eq!(it.key, "acc:INBOX:42");
        assert_eq!(it.kind, "mail");
        assert_eq!(it.title, "Cena sabato");
        assert_eq!(it.subtitle, "Ann · 2026-03-02");
        assert_eq!(it.body, "Ci vediamo alle 8?");
        assert_eq!(
            it.open,
            json!({ "account": "acc", "folder": "INBOX", "message": "42" })
        );
        assert_eq!(it.updated, 1_772_442_000);
    }

    #[test]
    fn trash_junk_and_drafts_stay_out() {
        let db = cache::tests::test_db();
        cache::replace_folders(
            &db,
            "u1",
            "acc",
            &[
                folder("INBOX", ""),
                folder("Bin", "\\Trash"),
                folder("Spam", ""),
                folder("Drafts", ""),
            ],
        )
        .unwrap();
        assert!(indexed_folder(&db, "u1", "acc", "inbox"));
        assert!(!indexed_folder(&db, "u1", "acc", "Bin"));
        assert!(!indexed_folder(&db, "u1", "acc", "Spam"));
        assert!(!indexed_folder(&db, "u1", "acc", "Drafts"));
    }

    #[test]
    fn html_only_mail_reads_as_text() {
        let body = plain_body("", "<html><head><style>p{}</style></head><body><p>Hello&nbsp;<b>world</b></p><p>Bye</p></body></html>");
        assert_eq!(body, "Hello world\n\nBye");
    }
}
