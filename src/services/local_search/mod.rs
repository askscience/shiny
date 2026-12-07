//! The desktop search: one full-text index per user over the home's files
//! and what the plugins offer, searched by the launcher as the user types.
//!
//! - `settings`: what the user lets in (Settings > Launcher), light by
//!   default: file names and the titles plugins offer, no contents, no mail.
//! - `store`: the tables (`migrations/015_local_search.sql`) and the query.
//! - `files`: the home's scan; `extract`: the text inside files.
//!
//! Nothing runs for a user who never searches: the first search (or a visit
//! to the settings page) starts a refresh in the background, and later ones
//! refresh the files when the last scan is ten minutes old. Plugins are asked
//! for their full list only when the index lacks it for their current
//! version and the user's level for them (`search_sources.fingerprint`);
//! while they run they send their changes (`POST /api/search/items`).
//!
//! The user's choice is enforced here, before anything is stored: a source
//! that is off is never written and is emptied at once when turned off, and
//! bodies are dropped below the "contents" level.

pub mod extract;
pub mod files;
pub mod settings;
pub mod store;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use shiny_plugin_protocol as proto;

use crate::api::AppState;
use crate::errors::AppError;
use settings::{Level, SearchSettings};

/// The files source in the index.
pub const FILES: &str = "files";
/// A refresh rescans the home when the last scan is older than this.
const FILES_TTL: Duration = Duration::from_secs(10 * 60);
/// The most results of one source a search returns.
const PER_SOURCE: usize = 6;

#[derive(Default)]
struct Run {
    /// A refresh task exists (one at a time per user).
    running: bool,
    /// It is doing real work: scanning the home or asking a plugin. The
    /// quick check that finds nothing to do does not count as indexing.
    busy: bool,
    /// The last refresh check, so a burst of searches checks once.
    checked_at: Option<Instant>,
    /// The settings changed while a refresh ran: run once more after it.
    again: bool,
    files_at: Option<Instant>,
}

/// Searches closer together than this share one refresh check.
const CHECK_TTL: Duration = Duration::from_secs(30);

fn set_busy(user: &str, busy: bool) {
    if let Some(run) = runs().lock().get_mut(user) {
        run.busy = busy;
    }
}

fn runs() -> &'static Mutex<HashMap<String, Run>> {
    static RUNS: OnceLock<Mutex<HashMap<String, Run>>> = OnceLock::new();
    RUNS.get_or_init(Default::default)
}

/// Is a refresh running for this user?
pub fn is_indexing(user_id: &str) -> bool {
    runs()
        .lock()
        .get(user_id)
        .is_some_and(|r| r.running && r.busy)
}

/// The home the Files plugin shows this user.
pub fn home_for(state: &AppState, traveler: &crate::models::Traveler) -> PathBuf {
    let os_home = state.os_identity_for(traveler).map(|u| u.home);
    crate::services::media::files_home(&traveler.id, os_home.as_deref())
}

/// Something outside a plugin changed that plugin's data (the core's own
/// trip and diary routes write Traveler's tables): its items are fetched
/// again at the next refresh. Errors are only logged.
pub async fn invalidate(state: &AppState, user_id: &str, source: &str) {
    if let Err(e) = store::forget_fingerprint(&state.pool, user_id, source).await {
        tracing::debug!("local search: invalidate {source} failed: {e}");
    }
}

/// Is a refresh task running for this user (busy or only checking)?
pub fn is_refreshing(user_id: &str) -> bool {
    runs().lock().get(user_id).is_some_and(|r| r.running)
}

/// Bring the user's index up to date in the background. `force` rescans
/// the home even when the last scan is recent; otherwise searches close
/// together share one check.
pub fn refresh(state: &AppState, user_id: &str, home: PathBuf, force: bool) {
    start(state, user_id, home, force, false);
}

/// The settings changed: check now, and again after a refresh that is
/// already running (it read the old settings).
fn refresh_for_settings(state: &AppState, user_id: &str, home: PathBuf) {
    start(state, user_id, home, false, true);
}

fn start(state: &AppState, user_id: &str, home: PathBuf, force: bool, settings_changed: bool) {
    {
        let mut runs = runs().lock();
        let run = runs.entry(user_id.to_string()).or_default();
        if run.running {
            run.again |= settings_changed;
            return;
        }
        if !force && !settings_changed && run.checked_at.is_some_and(|at| at.elapsed() < CHECK_TTL)
        {
            return;
        }
        run.running = true;
        run.busy = false;
        run.checked_at = Some(Instant::now());
    }
    let state = state.clone();
    let user = user_id.to_string();
    tokio::spawn(async move {
        loop {
            if let Err(error) = run_refresh(&state, &user, home.clone(), force).await {
                tracing::warn!("desktop search refresh: {error}");
            }
            let mut runs = runs().lock();
            let Some(run) = runs.get_mut(&user) else {
                break;
            };
            if run.again {
                run.again = false;
                continue;
            }
            run.running = false;
            run.busy = false;
            break;
        }
    });
}

async fn run_refresh(
    state: &AppState,
    user: &str,
    home: PathBuf,
    force: bool,
) -> Result<(), AppError> {
    let pool = &state.pool;
    let settings = settings::load(pool, user).await;
    let fingerprints = store::fingerprints(pool, user).await?;

    // The home's files.
    let level = settings.files_level();
    if level == Level::Off {
        if fingerprints.contains_key(FILES) {
            store::clear_source(pool, user, FILES).await?;
        }
    } else {
        let fingerprint = settings.files_fingerprint();
        let changed = fingerprints.get(FILES) != Some(&fingerprint);
        if changed {
            store::clear_source(pool, user, FILES).await?;
        }
        let stale = runs()
            .lock()
            .get(user)
            .and_then(|r| r.files_at)
            .is_none_or(|at| at.elapsed() > FILES_TTL);
        if changed || stale || force {
            set_busy(user, true);
            let known = store::stamps(pool, user, FILES).await?;
            let scan_settings = settings.clone();
            let changes = tokio::task::spawn_blocking(move || {
                let entries = files::walk(&home, &scan_settings);
                files::diff(&home, &entries, &known, level)
            })
            .await
            .map_err(|e| AppError::Internal(e.to_string()))?;
            store::upsert(pool, user, FILES, &changes.put).await?;
            store::remove(pool, user, FILES, &changes.gone).await?;
            store::set_fingerprint(pool, user, FILES, &fingerprint).await?;
            if let Some(run) = runs().lock().get_mut(user) {
                run.files_at = Some(Instant::now());
            }
        }
    }

    tracing::debug!(user, "desktop search: files done");
    // What the plugins offer.
    let searchable = state.plugins.searchable();
    tracing::debug!(user, count = searchable.len(), "desktop search: plugins");
    for (name, version, declared) in &searchable {
        let level = settings.plugin_level(name, declared);
        if level == Level::Off {
            if fingerprints.contains_key(name) {
                store::clear_source(pool, user, name).await?;
            }
            continue;
        }
        let fingerprint = format!("{version}:{}", level.as_str());
        if fingerprints.get(name) == Some(&fingerprint) {
            continue;
        }
        let Some(supervisor) = state.plugins.loader().supervisor_for(name) else {
            continue;
        };
        set_busy(user, true);
        tracing::debug!(user, plugin = %name, "desktop search: asking for the full list");
        let asked = supervisor.search_items(user).await;
        tracing::debug!(user, plugin = %name, ok = asked.is_ok(), "desktop search: list answered");
        match asked {
            Ok(reply) if reply.error.is_none() => {
                let rows = rows_of(reply.items, level);
                store::replace_source(pool, user, name, &rows).await?;
                store::set_fingerprint(pool, user, name, &fingerprint).await?;
            }
            Ok(reply) => tracing::warn!(
                "search items of '{name}': {}",
                reply.error.unwrap_or_default()
            ),
            // An older build of the plugin (404): nothing to index, ask again
            // after its next update.
            Err(error) => {
                tracing::debug!("search items of '{name}': {error}");
                store::set_fingerprint(pool, user, name, &fingerprint).await?;
            }
        }
    }
    // Plugins that left (uninstalled, or no longer searchable).
    for source in fingerprints.keys() {
        if source != FILES && !searchable.iter().any(|(name, _, _)| name == source) {
            store::clear_source(pool, user, source).await?;
        }
    }
    Ok(())
}

/// Items as rows at `level`: bodies only at "contents".
fn rows_of(items: Vec<proto::SearchItem>, level: Level) -> Vec<store::Row> {
    items
        .into_iter()
        .filter(|item| !item.key.trim().is_empty() && !item.title.trim().is_empty())
        .take(50_000)
        .map(|item| store::Row {
            key: item.key,
            kind: proto::clip(&item.kind, 40).to_string(),
            title: proto::clip(item.title.trim(), 400).to_string(),
            subtitle: proto::clip(item.subtitle.trim(), 400).to_string(),
            body: if level == Level::Contents {
                item.body
            } else {
                String::new()
            },
            open: if item.open.is_null() {
                "{}".into()
            } else {
                item.open.to_string()
            },
            stamp: item.updated,
        })
        .collect()
}

/// A plugin's changes (`POST /api/search/items`), at the user's level for it.
pub async fn apply_update(
    state: &AppState,
    plugin: &str,
    update: proto::SearchUpdate,
) -> Result<(), AppError> {
    let Some(declared) = state.plugins.search_for(plugin) else {
        return Ok(()); // the plugin does not take part in the search
    };
    let user = update.user_id.trim();
    if user.is_empty() {
        return Err(AppError::BadRequest("user_id is required".into()));
    }
    let settings = settings::load(&state.pool, user).await;
    let level = settings.plugin_level(plugin, &declared);
    if level == Level::Off {
        return Ok(());
    }
    if update.clear {
        sqlx::query("DELETE FROM search_items WHERE user_id = ? AND source = ?")
            .bind(user)
            .bind(plugin)
            .execute(&state.pool)
            .await?;
    }
    store::upsert(&state.pool, user, plugin, &rows_of(update.put, level)).await?;
    store::remove(&state.pool, user, plugin, &update.remove).await?;
    Ok(())
}

/// The user changed what may be searched: what is no longer allowed leaves
/// the index now, then a refresh adds what is newly allowed.
pub async fn apply_settings(state: &AppState, user: &str, home: PathBuf) -> Result<(), AppError> {
    let pool = &state.pool;
    let settings = settings::load(pool, user).await;
    if !settings.enabled {
        store::clear_user(pool, user).await?;
        return Ok(());
    }
    match settings.files_level() {
        Level::Off => store::clear_source(pool, user, FILES).await?,
        Level::Titles => store::strip_bodies(pool, user, FILES).await?,
        Level::Contents => {}
    }
    for (name, _, declared) in state.plugins.searchable() {
        match settings.plugin_level(&name, &declared) {
            Level::Off => store::clear_source(pool, user, &name).await?,
            Level::Titles => store::strip_bodies(pool, user, &name).await?,
            Level::Contents => {}
        }
    }
    refresh_for_settings(state, user, home);
    Ok(())
}

/// The user's matches for `text`, from the sources they allow.
pub async fn search(state: &AppState, user: &str, text: &str) -> Result<Vec<store::Hit>, AppError> {
    let settings: SearchSettings = settings::load(&state.pool, user).await;
    if !settings.enabled {
        return Ok(Vec::new());
    }
    let declared: HashMap<String, String> = state
        .plugins
        .searchable()
        .into_iter()
        .map(|(name, _, level)| (name, level))
        .collect();
    let allowed = |source: &str| -> bool {
        if source == FILES {
            return settings.files_level() != Level::Off;
        }
        declared
            .get(source)
            .is_some_and(|d| settings.plugin_level(source, d) != Level::Off)
    };
    store::query(&state.pool, user, text, &allowed, PER_SOURCE).await
}
