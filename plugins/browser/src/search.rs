//! What the Browser offers to the desktop search (`shiny_plugin_sdk::search`):
//! bookmarks only, one item each, with the page title (or the address) as
//! the title, the host as the subtitle and the full address as the body.
//!
//! History, downloads, the password vault and passwords are never offered:
//! nothing in this module reads their tables.
//!
//! [`crate::bookmarks`] calls [`changed`] and [`gone`] after each write (the
//! toolbar's heart, the start page, an import), so the index follows while
//! the plugin runs; [`all`] is the full list for a rebuild.

use std::sync::Arc;

use serde_json::json;
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::AppError;

use crate::bookmarks::Bookmark;

/// The most bookmarks offered in one rebuild.
const LIMIT: usize = 20_000;

/// The host of an address without a leading `www.`, or "" when it has none.
fn host(url: &str) -> String {
    url::Url::parse(url)
        .ok()
        .and_then(|u| {
            u.host_str()
                .map(|h| h.trim_start_matches("www.").to_string())
        })
        .unwrap_or_default()
}

/// Unix seconds of SQLite's `YYYY-MM-DD HH:MM:SS` (UTC).
fn secs(ts: &str) -> i64 {
    chrono::NaiveDateTime::parse_from_str(ts.trim(), "%Y-%m-%d %H:%M:%S")
        .map(|d| d.and_utc().timestamp())
        .unwrap_or(0)
}

pub fn item(bookmark: &Bookmark) -> SearchItem {
    let title = bookmark
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(&bookmark.url);
    SearchItem::new(&bookmark.id, "bookmark", title)
        .subtitle(host(&bookmark.url))
        .body(&bookmark.url)
        .open(json!({ "url": bookmark.url }))
        .updated(secs(&bookmark.created_at))
}

/// Bookmarks saved (added, or their title refreshed).
pub fn changed(uid: &str, bookmarks: &[Bookmark]) {
    put_soon(uid, bookmarks.iter().map(item).collect());
}

/// A bookmark removed.
pub fn gone(uid: &str, id: &str) {
    remove_soon(uid, vec![id.to_string()]);
}

/// Every bookmark of one user.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    Ok(crate::bookmarks::list_all(&ctx, &uid, LIMIT)
        .iter()
        .map(item)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bookmark_becomes_an_item_that_opens_its_page() {
        let mark = Bookmark {
            id: "b1".into(),
            url: "https://www.example.com/docs/page?x=1".into(),
            title: Some("Example docs".into()),
            created_at: "2026-12-01 10:00:00".into(),
        };
        let it = item(&mark);
        assert_eq!(it.key, "b1");
        assert_eq!(it.kind, "bookmark");
        assert_eq!(it.title, "Example docs");
        assert_eq!(it.subtitle, "example.com");
        assert_eq!(it.body, mark.url);
        assert_eq!(it.open, json!({ "url": mark.url }));
        assert_eq!(it.updated, 1_796_119_200);

        let untitled = Bookmark {
            title: None,
            ..mark
        };
        assert_eq!(item(&untitled).title, untitled.url);
    }

    #[test]
    fn the_full_list_holds_every_bookmark_and_nothing_else() {
        let path = "/tmp/browser-search-all.db";
        let _ = std::fs::remove_file(path);
        let ctx = crate::history::tests_support::ctx_for(path);
        crate::bookmarks::ensure_schema(&ctx);
        for i in 0..250 {
            crate::bookmarks::add(&ctx, "u1", &format!("https://example.com/{i}"), None);
        }
        crate::bookmarks::add(&ctx, "u2", "https://other.example/", None);
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let items = rt.block_on(all(ctx, "u1".into())).unwrap();
        assert_eq!(items.len(), 250);
        assert!(items.iter().all(|i| i.kind == "bookmark"));
    }
}
