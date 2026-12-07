//! The desktop search: what a plugin offers to the launcher's search.
//!
//! The host keeps one search index per user (notes, mails, documents, files)
//! and the launcher searches it as the user types. A plugin takes part in two
//! ways:
//!
//! - a **provider** registered with [`crate::RegistryBuilder::search`]: the
//!   full list of one user's items, asked when the index is rebuilt (the
//!   first time, after an update of the plugin, when the user changes what
//!   may be searched);
//! - **updates** while it runs ([`put`], [`remove`], or [`put_soon`] and
//!   [`remove_soon`] to not wait for them): an item created, edited or
//!   deleted, so the index follows without a rebuild.
//!
//! The plugin always sends titles and bodies; the user decides in Settings
//! what the host keeps (nothing, titles only, or the contents too), and the
//! host drops the rest before storing anything. A plugin opts in with
//! `search = "titles"` in its `plugin.toml` (the default level; `"off"` for
//! private data such as mail, which the user turns on).
//!
//! An item's `open` value is handed to the plugin's window when the user
//! picks it (`takePendingFocus` / `plugin:focus` in the web side), so a
//! window opens on the right note or message.

use std::future::Future;
use std::sync::Arc;

use futures::future::BoxFuture;
use shiny_plugin_protocol as proto;

pub use shiny_plugin_protocol::SearchItem;

use crate::errors::AppError;
use crate::services::PluginCtx;

/// The longest body worth sending; the host trims again to its own limit.
pub const BODY_LIMIT: usize = proto::SEARCH_BODY_LIMIT;

/// Every item of one user, for a full rebuild of the plugin's part.
pub type SearchProvider = Arc<
    dyn Fn(Arc<PluginCtx>, String) -> BoxFuture<'static, Result<Vec<SearchItem>, AppError>>
        + Send
        + Sync,
>;

/// Wrap an async function as a [`SearchProvider`].
pub fn provider<F, Fut>(f: F) -> SearchProvider
where
    F: Fn(Arc<PluginCtx>, String) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<Vec<SearchItem>, AppError>> + Send + 'static,
{
    Arc::new(move |ctx, user| Box::pin(f(ctx, user)))
}

pub use shiny_plugin_protocol::clip;

async fn send(update: &proto::SearchUpdate) -> Result<(), AppError> {
    let Some((url, token)) = crate::host::host_call_target() else {
        // A library plugin, a test or an older host: nothing to tell.
        return Ok(());
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .no_proxy()
        .build()
        .map_err(|e| AppError::Internal(e.to_string()))?;
    let response = client
        .post(format!("{url}/api/search/items"))
        .header(proto::HOST_TOKEN_HEADER, token)
        .json(update)
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("host unreachable: {e}")))?;
    let status = response.status();
    // 404: a host without the desktop search. Nothing to do.
    if status.is_success() || status == reqwest::StatusCode::NOT_FOUND {
        return Ok(());
    }
    Err(AppError::Internal(format!(
        "search update refused: {status}"
    )))
}

/// Add or replace items of one user in the search index.
pub async fn put(user_id: &str, items: Vec<SearchItem>) -> Result<(), AppError> {
    if items.is_empty() {
        return Ok(());
    }
    send(&proto::SearchUpdate {
        user_id: user_id.to_string(),
        put: items,
        ..Default::default()
    })
    .await
}

/// Remove items of one user from the search index, by key.
pub async fn remove(user_id: &str, keys: Vec<String>) -> Result<(), AppError> {
    if keys.is_empty() {
        return Ok(());
    }
    send(&proto::SearchUpdate {
        user_id: user_id.to_string(),
        remove: keys,
        ..Default::default()
    })
    .await
}

/// [`put`] in the background: the caller's reply does not wait for it, and a
/// failure is only logged (the next rebuild catches up).
pub fn put_soon(user_id: &str, items: Vec<SearchItem>) {
    if items.is_empty() || crate::host::host_call_target().is_none() {
        return;
    }
    let user = user_id.to_string();
    tokio::spawn(async move {
        if let Err(error) = put(&user, items).await {
            tracing::debug!("search update: {error}");
        }
    });
}

/// [`remove`] in the background, like [`put_soon`].
pub fn remove_soon(user_id: &str, keys: Vec<String>) {
    if keys.is_empty() || crate::host::host_call_target().is_none() {
        return;
    }
    let user = user_id.to_string();
    tokio::spawn(async move {
        if let Err(error) = remove(&user, keys).await {
            tracing::debug!("search update: {error}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bodies_are_cut_on_a_character_boundary() {
        let text = "è".repeat(BODY_LIMIT);
        let item = SearchItem::new("k", "note", "t").body(&text);
        assert!(item.body.len() <= BODY_LIMIT);
        assert!(item.body.chars().all(|c| c == 'è'));
    }
}
