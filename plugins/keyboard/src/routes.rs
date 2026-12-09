//! Keyboard routes: word suggestions for the virtual keyboard's strip, and
//! the words it learns from the user.
//!
//! - `GET /api/keyboard/suggest?lang=it&word=cas` → `{ items, autocorrect, known, available }`
//! - `POST /api/keyboard/learn { lang, word }` → counts one use of a word
//! - `DELETE /api/keyboard/words?lang=it` → forgets the learned words
//! - `GET /api/keyboard/dictionaries` → every language's word list and its state
//! - `POST /api/keyboard/dictionaries/:lang` → download it (in the background)
//! - `DELETE /api/keyboard/dictionaries/:lang` → remove it
//!
//! A language whose word list is not downloaded answers with an empty strip
//! and `available: false`, so the keyboard shows none.

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::FromRequest;
use serde::Deserialize;
use serde_json::json;

use shiny_plugin_sdk::db::Value;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_path, take_query, user_id, RouteHandler};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::{as_int, as_text};

use crate::languages::find;
use crate::store::{start_download, store};

/// Learned words read per request: the ones sharing the typed word's first
/// letter, most used first.
const USER_WORDS: i64 = 2000;
const MAX_WORD: usize = 40;

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "suggest" => suggest(ctx),
        "learn" => learn(ctx),
        "forget" => forget(ctx),
        "dictionaries" => dictionaries(),
        "dictionary_get" => dictionary_download(),
        "dictionary_delete" => dictionary_delete(),
        _ => return None,
    })
}

/// A word worth learning: letters, at most one trailing apostrophe.
fn learnable(word: &str) -> bool {
    let n = word.chars().count();
    (2..=MAX_WORD).contains(&n)
        && word.trim_end_matches('\'').chars().all(char::is_alphabetic)
        && word.chars().filter(|&c| c == '\'').count() <= 1
}

fn lang_code(lang: Option<String>) -> String {
    lang.unwrap_or_default().trim().to_lowercase()
}

fn suggest(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        lang: Option<String>,
        word: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let lang = lang_code(q.lang);
            let word: String = q.word.unwrap_or_default().chars().take(MAX_WORD).collect();
            let Some(lx) = store().lexicon(&lang) else {
                return Ok(ok(json!({ "items": [], "autocorrect": null, "known": false, "available": false })));
            };
            let lower = word.to_lowercase();
            let mut user = HashMap::new();
            if let Some(first) = lower.chars().next() {
                let rows = ctx.db().query(
                    "SELECT word, uses FROM keyboard_words \
                     WHERE user_id = ?1 AND lang = ?2 AND substr(word, 1, 1) = ?3 \
                     ORDER BY uses DESC LIMIT ?4",
                    &[Value::text(&uid), Value::text(&lang), Value::text(first.to_string()), Value::Int(USER_WORDS)],
                )?;
                for r in &rows {
                    user.insert(as_text(&r[0]), as_int(&r[1]).clamp(0, u32::MAX as i64) as u32);
                }
            }
            let mut out = json!(lx.suggest(&word, &user));
            out["available"] = json!(true);
            Ok(ok(out))
        }
    })
}

fn learn(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Body {
        lang: Option<String>,
        word: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let axum::Json(body) = axum::Json::<Body>::from_request(req, &())
                .await
                .map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))?;
            let lang = lang_code(body.lang);
            let word = body.word.unwrap_or_default().trim().to_lowercase();
            if find(&lang).is_none() || !learnable(&word) {
                return Ok(ok(json!({ "learned": false })));
            }
            ctx.db().execute(
                "INSERT INTO keyboard_words (user_id, lang, word) VALUES (?1, ?2, ?3) \
                 ON CONFLICT(user_id, lang, word) DO UPDATE SET uses = uses + 1, updated_at = datetime('now')",
                &[Value::text(&uid), Value::text(&lang), Value::text(&word)],
            )?;
            Ok(ok(json!({ "learned": true })))
        }
    })
}

fn forget(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        lang: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _req) = take_query::<Q>(req).await?;
            let lang = lang_code(q.lang);
            let removed = if lang.is_empty() {
                ctx.db().execute("DELETE FROM keyboard_words WHERE user_id = ?1", &[Value::text(&uid)])?
            } else {
                ctx.db().execute(
                    "DELETE FROM keyboard_words WHERE user_id = ?1 AND lang = ?2",
                    &[Value::text(&uid), Value::text(&lang)],
                )?
            };
            Ok(ok(json!({ "removed": removed })))
        }
    })
}

fn dictionaries() -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        user_id(&req)?;
        Ok(ok(json!({ "languages": store().all() })))
    })
}

fn language_of(req: &axum::extract::Request) -> Result<&'static crate::languages::Language, AppError> {
    let code = take_path(req)?.to_lowercase();
    find(&code).ok_or_else(|| AppError::NotFound(format!("no word list for '{code}'")))
}

fn dictionary_download() -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        user_id(&req)?;
        let lang = language_of(&req)?;
        Ok(ok(start_download(lang)))
    })
}

fn dictionary_delete() -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        user_id(&req)?;
        let lang = language_of(&req)?;
        store().remove(lang.code);
        Ok(ok(store().info(lang)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn learns_only_words() {
        assert!(learnable("liteaura"));
        assert!(learnable("dell'"));
        assert!(learnable("perché"));
        assert!(!learnable("a"));
        assert!(!learnable("abc123"));
        assert!(!learnable("http://x"));
        assert!(!learnable("l''"));
    }

}
