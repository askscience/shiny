//! The index tables (`migrations/015_local_search.sql`): writes and the query.

use std::collections::HashMap;

use serde::Serialize;
use sqlx::SqlitePool;

use crate::errors::AppError;

/// The longest body kept for one item.
pub const BODY_LIMIT: usize = 32 * 1024;

/// One row to write.
#[derive(Debug, Clone, Default)]
pub struct Row {
    pub key: String,
    pub kind: String,
    pub title: String,
    pub subtitle: String,
    pub body: String,
    /// JSON.
    pub open: String,
    pub stamp: i64,
}

/// One search result.
#[derive(Debug, Clone, Serialize)]
pub struct Hit {
    pub source: String,
    pub key: String,
    pub kind: String,
    pub title: String,
    pub subtitle: String,
    /// A passage of the body around the match, the matched words between
    /// `\u{2}` and `\u{3}`; empty when the match is not in the body.
    pub snippet: String,
    pub open: serde_json::Value,
    pub stamp: i64,
}

fn clip(text: &str) -> &str {
    shiny_plugin_protocol::clip(text, BODY_LIMIT)
}

/// Add or replace rows of one source.
pub async fn upsert(
    pool: &SqlitePool,
    user: &str,
    source: &str,
    rows: &[Row],
) -> Result<(), AppError> {
    for chunk in rows.chunks(400) {
        let mut tx = pool.begin().await?;
        for row in chunk {
            sqlx::query(
                "INSERT INTO search_items (user_id, source, item_key, kind, title, subtitle, body, open, stamp)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (user_id, source, item_key) DO UPDATE SET
                   kind = excluded.kind, title = excluded.title, subtitle = excluded.subtitle,
                   body = excluded.body, open = excluded.open, stamp = excluded.stamp",
            )
            .bind(user)
            .bind(source)
            .bind(&row.key)
            .bind(&row.kind)
            .bind(&row.title)
            .bind(&row.subtitle)
            .bind(clip(&row.body))
            .bind(&row.open)
            .bind(row.stamp)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
    }
    Ok(())
}

/// Remove rows of one source by key.
pub async fn remove(
    pool: &SqlitePool,
    user: &str,
    source: &str,
    keys: &[String],
) -> Result<(), AppError> {
    for chunk in keys.chunks(400) {
        let mut tx = pool.begin().await?;
        for key in chunk {
            sqlx::query(
                "DELETE FROM search_items WHERE user_id = ? AND source = ? AND item_key = ?",
            )
            .bind(user)
            .bind(source)
            .bind(key)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
    }
    Ok(())
}

/// Forget one source of a user, and what it was indexed with.
pub async fn clear_source(pool: &SqlitePool, user: &str, source: &str) -> Result<(), AppError> {
    sqlx::query("DELETE FROM search_items WHERE user_id = ? AND source = ?")
        .bind(user)
        .bind(source)
        .execute(pool)
        .await?;
    sqlx::query("DELETE FROM search_sources WHERE user_id = ? AND source = ?")
        .bind(user)
        .bind(source)
        .execute(pool)
        .await?;
    Ok(())
}

/// Forget everything about a user.
pub async fn clear_user(pool: &SqlitePool, user: &str) -> Result<(), AppError> {
    sqlx::query("DELETE FROM search_items WHERE user_id = ?")
        .bind(user)
        .execute(pool)
        .await?;
    sqlx::query("DELETE FROM search_sources WHERE user_id = ?")
        .bind(user)
        .execute(pool)
        .await?;
    Ok(())
}

/// Replace every row of one source at once (a plugin's full list).
pub async fn replace_source(
    pool: &SqlitePool,
    user: &str,
    source: &str,
    rows: &[Row],
) -> Result<(), AppError> {
    sqlx::query("DELETE FROM search_items WHERE user_id = ? AND source = ?")
        .bind(user)
        .bind(source)
        .execute(pool)
        .await?;
    upsert(pool, user, source, rows).await
}

/// Drop the bodies of one source (its level went down to titles).
pub async fn strip_bodies(pool: &SqlitePool, user: &str, source: &str) -> Result<(), AppError> {
    sqlx::query(
        "UPDATE search_items SET body = '' WHERE user_id = ? AND source = ? AND body != ''",
    )
    .bind(user)
    .bind(source)
    .execute(pool)
    .await?;
    Ok(())
}

/// Every key of one source with its stamp (incremental file scans).
pub async fn stamps(
    pool: &SqlitePool,
    user: &str,
    source: &str,
) -> Result<HashMap<String, i64>, AppError> {
    let rows: Vec<(String, i64)> =
        sqlx::query_as("SELECT item_key, stamp FROM search_items WHERE user_id = ? AND source = ?")
            .bind(user)
            .bind(source)
            .fetch_all(pool)
            .await?;
    Ok(rows.into_iter().collect())
}

pub async fn fingerprints(
    pool: &SqlitePool,
    user: &str,
) -> Result<HashMap<String, String>, AppError> {
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT source, fingerprint FROM search_sources WHERE user_id = ?")
            .bind(user)
            .fetch_all(pool)
            .await?;
    Ok(rows.into_iter().collect())
}

pub async fn set_fingerprint(
    pool: &SqlitePool,
    user: &str,
    source: &str,
    fingerprint: &str,
) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO search_sources (user_id, source, fingerprint, indexed_at)
         VALUES (?, ?, ?, strftime('%s','now'))
         ON CONFLICT (user_id, source) DO UPDATE SET
           fingerprint = excluded.fingerprint, indexed_at = excluded.indexed_at",
    )
    .bind(user)
    .bind(source)
    .bind(fingerprint)
    .execute(pool)
    .await?;
    Ok(())
}

/// Forget what a source was indexed with, so the next refresh asks for its
/// full list again.
pub async fn forget_fingerprint(pool: &SqlitePool, user: &str, source: &str) -> Result<(), AppError> {
    sqlx::query("DELETE FROM search_sources WHERE user_id = ? AND source = ?")
        .bind(user)
        .bind(source)
        .execute(pool)
        .await?;
    Ok(())
}

/// How many items each source holds for a user.
pub async fn counts(pool: &SqlitePool, user: &str) -> Result<Vec<(String, i64)>, AppError> {
    Ok(sqlx::query_as(
        "SELECT source, count(*) FROM search_items WHERE user_id = ? GROUP BY source ORDER BY source",
    )
    .bind(user)
    .fetch_all(pool)
    .await?)
}

/// The user's words as an FTS5 query: every word must appear, the last one
/// (still being typed) as a prefix, every word quoted so nothing in it is
/// read as FTS syntax.
pub fn fts_query(text: &str) -> Option<String> {
    let words: Vec<String> = text
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .take(8)
        .map(|w| w.to_lowercase())
        .collect();
    if words.is_empty() {
        return None;
    }
    let last = words.len() - 1;
    Some(
        words
            .iter()
            .enumerate()
            .map(|(i, w)| {
                // A one-letter word is a prefix too short to index: match it whole
                // unless it is the word being typed.
                if i == last || w.chars().count() > 1 {
                    format!("\"{w}\"*")
                } else {
                    format!("\"{w}\"")
                }
            })
            .collect::<Vec<_>>()
            .join(" "),
    )
}

/// The best matches of `text` among the sources `allowed` lets through, at
/// most `per_source` of each.
pub async fn query(
    pool: &SqlitePool,
    user: &str,
    text: &str,
    allowed: &(dyn Fn(&str) -> bool + Sync),
    per_source: usize,
) -> Result<Vec<Hit>, AppError> {
    let Some(fts) = fts_query(text) else {
        return Ok(Vec::new());
    };
    type R = (String, String, String, String, String, String, String, i64);
    let rows: Vec<R> = sqlx::query_as(
        "SELECT i.source, i.item_key, i.kind, i.title, i.subtitle,
                snippet(search_fts, 2, char(2), char(3), '…', 12), i.open, i.stamp
         FROM search_fts JOIN search_items i ON i.id = search_fts.rowid
         WHERE search_fts MATCH ? AND i.user_id = ?
         ORDER BY bm25(search_fts, 10.0, 4.0, 1.0), i.stamp DESC
         LIMIT 400",
    )
    .bind(&fts)
    .bind(user)
    .fetch_all(pool)
    .await?;
    let mut taken: HashMap<String, usize> = HashMap::new();
    let mut hits = Vec::new();
    for (source, key, kind, title, subtitle, snippet, open, stamp) in rows {
        if !allowed(&source) {
            continue;
        }
        let n = taken.entry(source.clone()).or_default();
        if *n >= per_source {
            continue;
        }
        *n += 1;
        hits.push(Hit {
            source,
            key,
            kind,
            title,
            subtitle,
            snippet: if snippet.contains('\u{2}') {
                snippet
            } else {
                String::new()
            },
            open: serde_json::from_str(&open).unwrap_or(serde_json::Value::Null),
            stamp,
        });
    }
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_become_a_safe_prefix_query() {
        assert_eq!(fts_query("  ").as_deref(), None);
        assert_eq!(
            fts_query("Fattura gen").as_deref(),
            Some("\"fattura\"* \"gen\"*")
        );
        assert_eq!(
            fts_query("a\" OR x").as_deref(),
            Some("\"a\" \"or\"* \"x\"*")
        );
    }
}
