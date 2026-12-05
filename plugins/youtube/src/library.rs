//! The user's YouTube library: watch history, the play queue and local
//! playlists, all in the plugin's own tables (migration `001`).
//!
//! Best-effort like the other plugins' stores: a database error reads as an
//! empty list and a write that fails is reported as "nothing changed", never
//! as an error page, so the player keeps working without a library.
//!
//! A video is stored with what the window needs to show it again without a
//! network call: id, title, channel, duration and thumbnail.

use serde::{Deserialize, Serialize};
use shiny_plugin_sdk::db::Value;
use shiny_plugin_sdk::services::PluginCtx;

/// Most history rows kept per user; older ones are trimmed on insert.
pub const HISTORY_KEEP: i64 = 500;
/// Longest queue and playlist.
pub const QUEUE_MAX: i64 = 200;
pub const PLAYLIST_MAX_ITEMS: i64 = 500;
pub const PLAYLISTS_MAX: i64 = 100;
/// Longest playlist name, in characters.
pub const NAME_MAX: usize = 80;

/// A video as the library stores it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Video {
    pub video_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub channel: String,
    #[serde(default)]
    pub duration: String,
    #[serde(default)]
    pub thumbnail: String,
}

impl Video {
    /// Trimmed and bounded, or None without a plausible video id.
    pub fn clean(self) -> Option<Self> {
        let id = self.video_id.trim().to_string();
        if !valid_video_id(&id) {
            return None;
        }
        let cut = |s: String, n: usize| s.trim().chars().take(n).collect::<String>();
        let thumbnail = cut(self.thumbnail, 500);
        Some(Self {
            video_id: id,
            title: cut(self.title, 300),
            channel: cut(self.channel, 200),
            duration: cut(self.duration, 20),
            // Only http(s) thumbnails; anything else is dropped.
            thumbnail: if thumbnail.starts_with("https://") || thumbnail.starts_with("http://") {
                thumbnail
            } else {
                String::new()
            },
        })
    }
}

impl From<&crate::youtube_client::VideoResult> for Video {
    fn from(v: &crate::youtube_client::VideoResult) -> Self {
        Self {
            video_id: v.video_id.clone(),
            title: v.title.clone(),
            channel: v.channel.clone(),
            duration: v.duration.clone(),
            thumbnail: v.thumbnail.clone().unwrap_or_default(),
        }
    }
}

/// YouTube ids are 11 characters of `[A-Za-z0-9_-]`; allow a little slack.
pub fn valid_video_id(id: &str) -> bool {
    (6..=20).contains(&id.len()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// One history row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HistoryEntry {
    pub id: String,
    #[serde(flatten)]
    pub video: Video,
    pub watched_at: String,
}

/// One queue or playlist row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Item {
    pub id: String,
    pub position: i64,
    #[serde(flatten)]
    pub video: Video,
}

/// A playlist with its size.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Playlist {
    pub id: String,
    pub name: String,
    pub count: i64,
    pub created_at: String,
    /// The first item's thumbnail, for the playlist's card.
    pub thumbnail: String,
}

pub fn ensure_schema(ctx: &PluginCtx) {
    let db = ctx.db();
    for sql in [
        "CREATE TABLE IF NOT EXISTS youtube_history (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, video_id TEXT NOT NULL, \
         title TEXT NOT NULL DEFAULT '', channel TEXT NOT NULL DEFAULT '', duration TEXT NOT NULL DEFAULT '', \
         thumbnail TEXT NOT NULL DEFAULT '', watched_at TEXT NOT NULL DEFAULT (datetime('now')))",
        "CREATE INDEX IF NOT EXISTS idx_youtube_history_user ON youtube_history (user_id, watched_at DESC)",
        "CREATE TABLE IF NOT EXISTS youtube_queue (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, position INTEGER NOT NULL, \
         video_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', channel TEXT NOT NULL DEFAULT '', \
         duration TEXT NOT NULL DEFAULT '', thumbnail TEXT NOT NULL DEFAULT '')",
        "CREATE INDEX IF NOT EXISTS idx_youtube_queue_user ON youtube_queue (user_id, position)",
        "CREATE TABLE IF NOT EXISTS youtube_playlists (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, \
         created_at TEXT NOT NULL DEFAULT (datetime('now')))",
        "CREATE TABLE IF NOT EXISTS youtube_playlist_items (id TEXT PRIMARY KEY, playlist_id TEXT NOT NULL, \
         position INTEGER NOT NULL, video_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', \
         channel TEXT NOT NULL DEFAULT '', duration TEXT NOT NULL DEFAULT '', thumbnail TEXT NOT NULL DEFAULT '', \
         added_at TEXT NOT NULL DEFAULT (datetime('now')))",
        "CREATE INDEX IF NOT EXISTS idx_youtube_playlist_items ON youtube_playlist_items (playlist_id, position)",
    ] {
        let _ = db.execute(sql, &[]);
    }
}

fn text(v: Option<Value>) -> String {
    match v {
        Some(Value::Text(s)) => s,
        _ => String::new(),
    }
}

fn int(v: Option<Value>) -> i64 {
    match v {
        Some(Value::Int(n)) => n,
        _ => 0,
    }
}

fn t(s: &str) -> Value {
    Value::text(s.to_string())
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn video_params(v: &Video) -> [Value; 5] {
    [t(&v.video_id), t(&v.title), t(&v.channel), t(&v.duration), t(&v.thumbnail)]
}

/* ── History ─────────────────────────────────────────────────── */

/// Record a watch. Watching a video again moves it to the top (one row per
/// video), and the list is trimmed to [`HISTORY_KEEP`].
pub fn record(ctx: &PluginCtx, user: &str, video: Video) -> Option<HistoryEntry> {
    let video = video.clean()?;
    ensure_schema(ctx);
    let db = ctx.db();
    let _ = db.execute(
        "DELETE FROM youtube_history WHERE user_id = ?1 AND video_id = ?2",
        &[t(user), t(&video.video_id)],
    );
    let id = new_id();
    let [vid, title, channel, duration, thumb] = video_params(&video);
    db.execute(
        "INSERT INTO youtube_history (id, user_id, video_id, title, channel, duration, thumbnail, watched_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, strftime('%Y-%m-%d %H:%M:%f', 'now'))",
        &[t(&id), t(user), vid, title, channel, duration, thumb],
    )
    .ok()?;
    let _ = db.execute(
        "DELETE FROM youtube_history WHERE user_id = ?1 AND id NOT IN \
         (SELECT id FROM youtube_history WHERE user_id = ?1 ORDER BY watched_at DESC LIMIT ?2)",
        &[t(user), Value::Int(HISTORY_KEEP)],
    );
    history(ctx, user, 1).into_iter().next()
}

/// The user's history, most recent first.
pub fn history(ctx: &PluginCtx, user: &str, limit: i64) -> Vec<HistoryEntry> {
    ensure_schema(ctx);
    ctx.db()
        .query(
            "SELECT id, video_id, title, channel, duration, thumbnail, watched_at FROM youtube_history \
             WHERE user_id = ?1 ORDER BY watched_at DESC, rowid DESC LIMIT ?2",
            &[t(user), Value::Int(limit.clamp(1, HISTORY_KEEP))],
        )
        .unwrap_or_default()
        .into_iter()
        .map(|row| {
            let mut it = row.into_iter();
            HistoryEntry {
                id: text(it.next()),
                video: Video {
                    video_id: text(it.next()),
                    title: text(it.next()),
                    channel: text(it.next()),
                    duration: text(it.next()),
                    thumbnail: text(it.next()),
                },
                watched_at: text(it.next()),
            }
        })
        .collect()
}

/// Forget one entry (by row id or video id). Returns whether a row went.
pub fn history_remove(ctx: &PluginCtx, user: &str, id_or_video: &str) -> bool {
    ensure_schema(ctx);
    ctx.db()
        .execute(
            "DELETE FROM youtube_history WHERE user_id = ?1 AND (id = ?2 OR video_id = ?2)",
            &[t(user), t(id_or_video)],
        )
        .map(|n| n > 0)
        .unwrap_or(false)
}

/// Forget the whole history. Returns how many rows went.
pub fn history_clear(ctx: &PluginCtx, user: &str) -> u64 {
    ensure_schema(ctx);
    ctx.db()
        .execute("DELETE FROM youtube_history WHERE user_id = ?1", &[t(user)])
        .map(|n| n as u64)
        .unwrap_or(0)
}

/* ── Items (queue and playlists share the shape) ─────────────── */

fn items_from(rows: Vec<Vec<Value>>) -> Vec<Item> {
    rows.into_iter()
        .map(|row| {
            let mut it = row.into_iter();
            Item {
                id: text(it.next()),
                position: int(it.next()),
                video: Video {
                    video_id: text(it.next()),
                    title: text(it.next()),
                    channel: text(it.next()),
                    duration: text(it.next()),
                    thumbnail: text(it.next()),
                },
            }
        })
        .collect()
}

/* ── Queue ───────────────────────────────────────────────────── */

pub fn queue(ctx: &PluginCtx, user: &str) -> Vec<Item> {
    ensure_schema(ctx);
    items_from(
        ctx.db()
            .query(
                "SELECT id, position, video_id, title, channel, duration, thumbnail FROM youtube_queue \
                 WHERE user_id = ?1 ORDER BY position, rowid LIMIT ?2",
                &[t(user), Value::Int(QUEUE_MAX)],
            )
            .unwrap_or_default(),
    )
}

/// Add a video to the queue: at the end, or first (`next`, "play next").
/// Returns the queue after the change, or None when nothing was added.
pub fn queue_add(ctx: &PluginCtx, user: &str, video: Video, next: bool) -> Option<Vec<Item>> {
    let video = video.clean()?;
    let current = queue(ctx, user);
    if current.len() as i64 >= QUEUE_MAX {
        return None;
    }
    let position = if next {
        current.first().map_or(0, |i| i.position - 1)
    } else {
        current.last().map_or(0, |i| i.position + 1)
    };
    let [vid, title, channel, duration, thumb] = video_params(&video);
    ctx.db()
        .execute(
            "INSERT INTO youtube_queue (id, user_id, position, video_id, title, channel, duration, thumbnail) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            &[t(&new_id()), t(user), Value::Int(position), vid, title, channel, duration, thumb],
        )
        .ok()?;
    Some(queue(ctx, user))
}

/// Take the first video off the queue (what plays next).
pub fn queue_next(ctx: &PluginCtx, user: &str) -> Option<Item> {
    let first = queue(ctx, user).into_iter().next()?;
    let _ = ctx.db().execute(
        "DELETE FROM youtube_queue WHERE user_id = ?1 AND id = ?2",
        &[t(user), t(&first.id)],
    );
    Some(first)
}

/// Remove one queue row (by row id, or the first row holding a video id).
pub fn queue_remove(ctx: &PluginCtx, user: &str, id_or_video: &str) -> bool {
    let Some(item) = queue(ctx, user)
        .into_iter()
        .find(|i| i.id == id_or_video)
        .or_else(|| queue(ctx, user).into_iter().find(|i| i.video.video_id == id_or_video))
    else {
        return false;
    };
    ctx.db()
        .execute("DELETE FROM youtube_queue WHERE user_id = ?1 AND id = ?2", &[t(user), t(&item.id)])
        .map(|n| n > 0)
        .unwrap_or(false)
}

pub fn queue_clear(ctx: &PluginCtx, user: &str) -> u64 {
    ensure_schema(ctx);
    ctx.db()
        .execute("DELETE FROM youtube_queue WHERE user_id = ?1", &[t(user)])
        .map(|n| n as u64)
        .unwrap_or(0)
}

/// Replace the queue with `videos` (a playlist being played).
pub fn queue_replace(ctx: &PluginCtx, user: &str, videos: &[Video]) -> Vec<Item> {
    queue_clear(ctx, user);
    for (i, video) in videos.iter().take(QUEUE_MAX as usize).enumerate() {
        let Some(video) = video.clone().clean() else { continue };
        let [vid, title, channel, duration, thumb] = video_params(&video);
        let _ = ctx.db().execute(
            "INSERT INTO youtube_queue (id, user_id, position, video_id, title, channel, duration, thumbnail) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            &[t(&new_id()), t(user), Value::Int(i as i64), vid, title, channel, duration, thumb],
        );
    }
    queue(ctx, user)
}

/* ── Playlists ───────────────────────────────────────────────── */

/// A playlist name, trimmed and bounded, or None when empty.
pub fn clean_name(name: &str) -> Option<String> {
    let name: String = name.trim().chars().filter(|c| !c.is_control()).take(NAME_MAX).collect();
    let name = name.trim().to_string();
    (!name.is_empty()).then_some(name)
}

pub fn playlists(ctx: &PluginCtx, user: &str) -> Vec<Playlist> {
    ensure_schema(ctx);
    ctx.db()
        .query(
            "SELECT p.id, p.name, p.created_at, \
               (SELECT COUNT(*) FROM youtube_playlist_items i WHERE i.playlist_id = p.id), \
               COALESCE((SELECT i.thumbnail FROM youtube_playlist_items i WHERE i.playlist_id = p.id \
                         ORDER BY i.position, i.rowid LIMIT 1), '') \
             FROM youtube_playlists p WHERE p.user_id = ?1 ORDER BY p.name COLLATE NOCASE, p.created_at",
            &[t(user)],
        )
        .unwrap_or_default()
        .into_iter()
        .map(|row| {
            let mut it = row.into_iter();
            let id = text(it.next());
            let name = text(it.next());
            let created_at = text(it.next());
            let count = int(it.next());
            let thumbnail = text(it.next());
            Playlist { id, name, count, created_at, thumbnail }
        })
        .collect()
}

/// Find a playlist by id, or by name (case-insensitive) for the assistant.
pub fn find_playlist(ctx: &PluginCtx, user: &str, id_or_name: &str) -> Option<Playlist> {
    let key = id_or_name.trim();
    let all = playlists(ctx, user);
    all.iter()
        .find(|p| p.id == key)
        .or_else(|| all.iter().find(|p| p.name.eq_ignore_ascii_case(key)))
        .cloned()
}

/// Create a playlist. A name already in use returns the existing one.
pub fn playlist_create(ctx: &PluginCtx, user: &str, name: &str) -> Option<Playlist> {
    let name = clean_name(name)?;
    if let Some(existing) = find_playlist(ctx, user, &name) {
        return Some(existing);
    }
    if playlists(ctx, user).len() as i64 >= PLAYLISTS_MAX {
        return None;
    }
    let id = new_id();
    ctx.db()
        .execute(
            "INSERT INTO youtube_playlists (id, user_id, name) VALUES (?1, ?2, ?3)",
            &[t(&id), t(user), t(&name)],
        )
        .ok()?;
    find_playlist(ctx, user, &id)
}

pub fn playlist_rename(ctx: &PluginCtx, user: &str, id: &str, name: &str) -> Option<Playlist> {
    let name = clean_name(name)?;
    let list = find_playlist(ctx, user, id)?;
    let _ = ctx.db().execute(
        "UPDATE youtube_playlists SET name = ?1 WHERE id = ?2 AND user_id = ?3",
        &[t(&name), t(&list.id), t(user)],
    );
    find_playlist(ctx, user, &list.id)
}

pub fn playlist_delete(ctx: &PluginCtx, user: &str, id: &str) -> bool {
    let Some(list) = find_playlist(ctx, user, id) else { return false };
    let db = ctx.db();
    let _ = db.execute("DELETE FROM youtube_playlist_items WHERE playlist_id = ?1", &[t(&list.id)]);
    db.execute("DELETE FROM youtube_playlists WHERE id = ?1 AND user_id = ?2", &[t(&list.id), t(user)])
        .map(|n| n > 0)
        .unwrap_or(false)
}

/// A playlist's items in order. The owner is checked by the caller through
/// [`find_playlist`].
pub fn playlist_items(ctx: &PluginCtx, playlist_id: &str) -> Vec<Item> {
    ensure_schema(ctx);
    items_from(
        ctx.db()
            .query(
                "SELECT id, position, video_id, title, channel, duration, thumbnail FROM youtube_playlist_items \
                 WHERE playlist_id = ?1 ORDER BY position, rowid LIMIT ?2",
                &[t(playlist_id), Value::Int(PLAYLIST_MAX_ITEMS)],
            )
            .unwrap_or_default(),
    )
}

/// Append a video to a playlist (a video already in it is not added twice).
pub fn playlist_add(ctx: &PluginCtx, playlist_id: &str, video: Video) -> Option<Vec<Item>> {
    let video = video.clean()?;
    let items = playlist_items(ctx, playlist_id);
    if items.iter().any(|i| i.video.video_id == video.video_id) {
        return Some(items);
    }
    if items.len() as i64 >= PLAYLIST_MAX_ITEMS {
        return None;
    }
    let position = items.last().map_or(0, |i| i.position + 1);
    let [vid, title, channel, duration, thumb] = video_params(&video);
    ctx.db()
        .execute(
            "INSERT INTO youtube_playlist_items (id, playlist_id, position, video_id, title, channel, duration, thumbnail) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            &[t(&new_id()), t(playlist_id), Value::Int(position), vid, title, channel, duration, thumb],
        )
        .ok()?;
    Some(playlist_items(ctx, playlist_id))
}

/// Remove an item (by row id or video id) from a playlist.
pub fn playlist_remove(ctx: &PluginCtx, playlist_id: &str, id_or_video: &str) -> bool {
    ctx.db()
        .execute(
            "DELETE FROM youtube_playlist_items WHERE playlist_id = ?1 AND (id = ?2 OR video_id = ?2)",
            &[t(playlist_id), t(id_or_video)],
        )
        .map(|n| n > 0)
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_ids_are_checked() {
        assert!(valid_video_id("dQw4w9WgXcQ"));
        assert!(!valid_video_id(""));
        assert!(!valid_video_id("../../etc"));
        assert!(!valid_video_id("a b c d e f"));
    }

    #[test]
    fn videos_are_cleaned() {
        let v = Video {
            video_id: " dQw4w9WgXcQ ".into(),
            title: "  Title ".into(),
            thumbnail: "javascript:alert(1)".into(),
            ..Video::default()
        }
        .clean()
        .unwrap();
        assert_eq!(v.video_id, "dQw4w9WgXcQ");
        assert_eq!(v.title, "Title");
        assert_eq!(v.thumbnail, "");
        assert!(Video { video_id: "bad id!".into(), ..Video::default() }.clean().is_none());
    }

    #[test]
    fn names_are_cleaned() {
        assert_eq!(clean_name("  Chill  ").as_deref(), Some("Chill"));
        assert_eq!(clean_name("   "), None);
        assert_eq!(clean_name(&"x".repeat(200)).map(|n| n.chars().count()), Some(NAME_MAX));
    }
}
