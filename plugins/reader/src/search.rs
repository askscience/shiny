//! What Reader offers to the desktop search (`shiny_plugin_sdk::search`): one
//! item per book in the library (not removed, file still there). The title
//! (or the file name) is the title, the authors the subtitle, and the body is
//! what only the reader knows: the user's highlights and notes, the labels of
//! their bookmarks and the book's description. The host keeps the body only
//! when the user allows contents for Reader. The book file itself is already
//! in the files index, so it is not offered again.
//!
//! The store calls [`changed`] and [`gone`] after each write (scans, imports,
//! downloads, highlights, bookmarks, removals); [`all`] is the full list for a
//! rebuild. Changes are gathered for a moment and sent together, so a library
//! scan of hundreds of books is a handful of calls, not one per book.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::json;
use shiny_plugin_sdk::db::{Db, Value};
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::as_text;

use crate::store::BookRow;

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Markup out of a description (EPUB descriptions are often HTML).
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_tag = false;
    for c in text.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => {
                in_tag = false;
                out.push(' ');
            }
            c if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Highlights (quote and note) and bookmark labels of one book, as text.
fn notes_text(db: &Db, uid: &str, book_id: &str) -> Result<String, AppError> {
    let mut parts = Vec::new();
    let rows = db.query(
        "SELECT quote, note FROM reader_highlights WHERE user_id = ?1 AND book_id = ?2 ORDER BY chapter, start_offset",
        &[Value::text(uid), Value::text(book_id)],
    )?;
    for r in &rows {
        for text in [as_text(&r[0]), as_text(&r[1])] {
            if !text.trim().is_empty() {
                parts.push(text.trim().to_string());
            }
        }
    }
    let rows = db.query(
        "SELECT label FROM reader_bookmarks WHERE user_id = ?1 AND book_id = ?2 AND label != '' ORDER BY chapter, offset",
        &[Value::text(uid), Value::text(book_id)],
    )?;
    parts.extend(rows.iter().map(|r| as_text(&r[0])));
    Ok(parts.join("\n"))
}

/// One book as an item; `notes` is its highlights and bookmarks text.
pub fn item(book: &BookRow, notes: &str, updated: i64) -> SearchItem {
    let title = if book.title.trim().is_empty() {
        book.file_name()
    } else {
        book.title.clone()
    };
    let mut body = notes.to_string();
    let description = plain(&book.description);
    if !description.is_empty() {
        if !body.is_empty() {
            body.push_str("\n\n");
        }
        body.push_str(&description);
    }
    SearchItem::new(&book.id, "book", title)
        .subtitle(book.authors.join(", "))
        .body(body)
        .open(json!({ "book": book.id }))
        .updated(updated)
}

/// A book in the library (shown), as opposed to removed or gone from disk.
fn listed(book: &BookRow) -> bool {
    !book.hidden && !book.missing
}

/* ── Sending changes, gathered for a moment ──────────────────── */

/// Per user: key → the item to put, or `None` to remove it.
type Pending = HashMap<String, HashMap<String, Option<SearchItem>>>;

static PENDING: Mutex<Option<Pending>> = Mutex::new(None);

fn queue(uid: &str, key: String, item: Option<SearchItem>) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        // No runtime (a plain thread): send nothing, the next rebuild catches up.
        return;
    };
    let first = {
        let mut guard = PENDING.lock().unwrap_or_else(|e| e.into_inner());
        let pending = guard.get_or_insert_with(HashMap::new);
        let first = pending.is_empty();
        pending
            .entry(uid.to_string())
            .or_default()
            .insert(key, item);
        first
    };
    if first {
        handle.spawn(async {
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            flush();
        });
    }
}

fn flush() {
    let pending = PENDING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
        .unwrap_or_default();
    for (uid, changes) in pending {
        let mut put = Vec::new();
        let mut remove = Vec::new();
        for (key, item) in changes {
            match item {
                Some(item) => put.push(item),
                None => remove.push(key),
            }
        }
        put_soon(&uid, put);
        remove_soon(&uid, remove);
    }
}

/// A book (or its highlights or bookmarks) was written: in the index, or out
/// of it when it was removed from the library or its file went away.
pub fn changed(db: &Db, uid: &str, book_id: &str) {
    if !shiny_plugin_sdk::host::available() {
        return;
    }
    let item = match crate::store::get(db, uid, book_id) {
        Ok(Some(book)) if listed(&book) => match notes_text(db, uid, book_id) {
            Ok(notes) => Some(item(&book, &notes, now_secs())),
            Err(_) => return,
        },
        Ok(_) => None,
        Err(_) => return,
    };
    queue(uid, book_id.to_string(), item);
}

/// A book deleted for good.
pub fn gone(uid: &str, book_id: &str) {
    if shiny_plugin_sdk::host::available() {
        queue(uid, book_id.to_string(), None);
    }
}

/// Every book in one user's library.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let db = ctx.db();
    let stamps: HashMap<String, i64> = db
        .query(
            "SELECT id, CAST(strftime('%s', COALESCE(opened_at, added_at)) AS INTEGER) FROM reader_books WHERE user_id = ?1",
            &[Value::text(&uid)],
        )?
        .iter()
        .map(|r| (as_text(&r[0]), match r[1] {
            Value::Int(n) => n,
            _ => 0,
        }))
        .collect();
    let mut items = Vec::new();
    for book in crate::store::all_rows(db, &uid)?.into_iter().filter(listed) {
        let notes = notes_text(db, &uid, &book.id)?;
        let updated = stamps.get(&book.id).copied().unwrap_or(0);
        items.push(item(&book, &notes, updated));
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::book::Meta;
    use crate::store::{add_bookmark, add_highlight, upsert, NewHighlight, Scanned};

    #[test]
    fn a_book_becomes_an_item_with_its_highlights() {
        let db = crate::store::tests::test_db();
        let meta = Meta {
            title: "Dune".into(),
            authors: vec!["Frank Herbert".into(), "Someone Else".into()],
            description: "<p>A desert <b>planet</b>.</p>".into(),
            ..Default::default()
        };
        let book = upsert(
            &db,
            "u",
            &Scanned {
                path: "/b/dune.epub",
                format: "epub",
                meta: &meta,
                chapters: 3,
                has_cover: false,
                size: 1,
                mtime: 1,
                error: "",
            },
            false,
        )
        .unwrap();
        add_highlight(
            &db,
            "u",
            &book.id,
            &NewHighlight {
                chapter: 1,
                start: 0,
                end: 4,
                quote: "Fear is the mind-killer",
                note: "litany",
                color: "yellow",
            },
        )
        .unwrap();
        add_bookmark(&db, "u", &book.id, 2, 0, 0.5, "Arrakis", "").unwrap();
        let notes = notes_text(&db, "u", &book.id).unwrap();
        let it = item(&book, &notes, 7);
        assert_eq!(it.kind, "book");
        assert_eq!(it.key, book.id);
        assert_eq!(it.title, "Dune");
        assert_eq!(it.subtitle, "Frank Herbert, Someone Else");
        assert!(
            it.body.contains("mind-killer")
                && it.body.contains("litany")
                && it.body.contains("Arrakis"),
            "{}",
            it.body
        );
        assert!(it.body.contains("A desert planet ."), "{}", it.body);
        assert_eq!(it.open, json!({ "book": book.id }));
        assert_eq!(it.updated, 7);
        // A book removed from the library is not listed.
        crate::store::remove(&db, "u", &book.id, false).unwrap();
        assert!(!listed(
            &crate::store::get(&db, "u", &book.id).unwrap().unwrap()
        ));
    }
}
