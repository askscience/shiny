//! REST routes for the browser window.
//!
//! The window is a client of the plugin, not a peer of it: every action the
//! user takes (go, back, reload, search) round-trips through one of these so
//! the session and the history log stay consistent. The page itself is rendered
//! by a native child webview (`crates/liteaura`'s `browse` module), so no proxied
//! view URL has to be handed back.

use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::util::{sanitize_user};
use shiny_plugin_sdk::routes::{bridged_route, RouteHandler, ok, user_id};
use shiny_plugin_sdk::services::PluginCtx;

use crate::sessions;
use crate::{bookmarks, downloads, filter, import, settings, vault, zoom};

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    match tag {
        "browser_state" => Some(state(ctx)),
        "browser_sessions" => Some(sessions_route(ctx)),
        "browser_session_create" => Some(session_create(ctx)),
        "browser_session_close" => Some(session_close(ctx)),
        "browser_navigate" => Some(navigate(ctx)),
        "browser_history" => Some(history_route(ctx.clone())),
        "browser_history_clear" => Some(history_clear(ctx.clone())),
        "browser_history_record" => Some(history_record(ctx.clone())),
        "browser_bookmarks" => Some(bookmarks_route(ctx.clone())),
        "browser_suggest" => Some(suggest_route(ctx.clone())),
        "browser_bookmark_add" => Some(bookmark_add(ctx.clone())),
        "browser_bookmark_remove" => Some(bookmark_remove(ctx.clone())),
        "browser_news" => Some(news_route(ctx.clone())),
        "browser_news_click" => Some(news_click(ctx)),
        "browser_preview" => Some(preview_route(ctx)),
        "browser_settings" => Some(settings_route(ctx)),
        "browser_settings_set" => Some(settings_set(ctx)),
        "browser_downloads" => Some(downloads_route(ctx)),
        "browser_download_event" => Some(download_event(ctx)),
        "browser_download_remove" => Some(download_remove(ctx)),
        "browser_downloads_clear" => Some(downloads_clear(ctx)),
        "browser_filter" => Some(filter_route(ctx)),
        "browser_filter_refresh" => Some(filter_refresh(ctx)),
        "browser_vault" => Some(vault_state(ctx)),
        "browser_vault_unlock" => Some(vault_unlock(ctx)),
        "browser_vault_lock" => Some(vault_lock()),
        "browser_vault_reset" => Some(vault_reset(ctx)),
        "browser_passwords" => Some(passwords_route(ctx)),
        "browser_password_check" => Some(password_check(ctx)),
        "browser_password_reveal" => Some(password_reveal(ctx)),
        "browser_password_save" => Some(password_save(ctx)),
        "browser_password_remove" => Some(password_remove(ctx)),
        "browser_import_sources" => Some(import_sources()),
        "browser_import_profile" => Some(import_profile(ctx)),
        "browser_import_file" => Some(import_file(ctx)),
        "browser_zoom" => Some(zoom_route(ctx)),
        "browser_zoom_set" => Some(zoom_set(ctx)),
        _ => None,
    }
}
/// Decode a JSON request body.
///
/// `Json` implements `FromRequest`, not `FromRequestParts`, so it has to
/// consume the whole request — which is fine here: every route that takes a
/// JSON body uses nothing else from it.
async fn take_json<T: DeserializeOwned>(
    req: axum::extract::Request,
) -> Result<T, AppError> {
    let (_parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 1024 * 1024)
        .await
        .map_err(|e| AppError::BadRequest(format!("could not read body: {e}")))?;
    serde_json::from_slice(&bytes)
        .map_err(|e| AppError::BadRequest(format!("invalid body: {e}")))
}

/// Normalize whatever the address bar gave us into an absolute http(s) URL.
///
/// A bare word is a search, not a hostname: that is the behaviour every
/// address bar has, and guessing a TLD would be worse than searching.
pub fn normalize_input(raw: &str) -> Target {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Target::Search(String::new());
    }

    if let Ok(url) = url::Url::parse(trimmed) {
        if matches!(url.scheme(), "http" | "https") {
            return Target::Url(trimmed.to_string());
        }
    }

    // Note: `127.0.0.1:8080/x` parses "successfully" with scheme `127.0.0.1`
    // — `Url::parse` validates scheme *syntax*, not that the scheme is one a
    // browser can load. Nothing to do here: the http(s) case returned above,
    // so control falls through to the host heuristic below, which is exactly
    // what an IPv4 address with a port needs.

    // Looks like a host: single token, with a dot (a domain) or a port, or the
    // literal `localhost`. Everything else is a search phrase.
    let single_token = !trimmed.contains(char::is_whitespace);
    let looks_like_host = single_token
        && (trimmed.starts_with("localhost")
            || trimmed.contains('.')
            || trimmed.contains(':'));

    if looks_like_host {
        // `https://` for the open web. Defaulting to `http://` is not merely
        // outdated: most of the web now answers a plain-HTTP request with a
        // CDN error page (speedtest.net returns a Fastly "unknown domain"),
        // so the user would see an error for a site that works fine.
        //
        // Loopback is the exception — a local server has no certificate, so
        // `https://localhost:8080` would simply fail to connect.
        let host = trimmed.split(['/', ':']).next().unwrap_or(trimmed);
        let scheme = if is_loopback(host) { "http" } else { "https" };
        Target::Url(format!("{scheme}://{trimmed}"))
    } else {
        Target::Search(trimmed.to_string())
    }
}

/// True for addresses that are this machine.
fn is_loopback(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost")
        || host == "127.0.0.1"
        || host == "[::1]"
        || host == "::1"
        || host.ends_with(".localhost")
}

#[derive(Debug, PartialEq, Eq)]
pub enum Target {
    Url(String),
    Search(String),
}

impl Target {
    /// Turn a parsed target into the URL the webview should load.
    ///
    /// `searxng` is the `SEARXNG_URL` override: a self-hosted instance wins
    /// over any named engine, because it keeps the query off a third party.
    /// `engine` is the user's setting (see [`settings::SEARCH_ENGINES`]).
    pub fn into_url(self, searxng: Option<&str>, engine: &str) -> String {
        match self {
            Target::Url(url) => url,
            Target::Search(query) => match searxng {
                Some(base) if !base.trim().is_empty() => {
                    let encoded =
                        url::form_urlencoded::byte_serialize(query.as_bytes()).collect::<String>();
                    let base = base.trim_end_matches('/');
                    format!("{base}/search?q={encoded}")
                }
                // The user's chosen keyless engine, DuckDuckGo by default.
                _ => settings::search_url(engine, &query),
            },
        }
    }
}

/// GET /api/browser/state — what the window needs to render itself.
fn state(_ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        let uid = user_id(&req)?;
        let sessions = sessions::list_sessions(&uid).await;
        Ok(ok(json!({
            "ready": true,
            "sessions": sessions,
            "home": "about:home",
        })))
    })
}

/// GET /api/browser/sessions
fn sessions_route(_ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        let uid = user_id(&req)?;
        Ok(ok(json!({ "sessions": sessions::list_sessions(&uid).await })))
    })
}

#[derive(Deserialize)]
struct NavigateBody {
    /// The session to move. Optional: a missing session means "the one the
    /// window is showing", which is how a first navigation arrives.
    session_id: Option<String>,
    /// Raw address-bar or AI input: a URL, or a search phrase.
    input: String,
    /// `page` (default) returns the URL to load; `text` returns the filtered
    /// document's text, which is what the AI tool wants.
    format: Option<String>,
    /// An incognito tab is not recorded for the recommender's interest profile.
    #[serde(default)]
    incognito: bool,
}

/// POST /api/browser/navigate — the single entry point for going somewhere.
fn navigate(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = take_json::<NavigateBody>(req).await?;

            let raw = body.input.trim().to_string();
            let target = normalize_input(&raw);
            // A typed phrase is a search, and a search is the strongest
            // interest signal the home surface's recommender gets — keep the
            // words the user actually typed, not the engine URL they became.
            let query: Option<String> = match &target {
                Target::Search(q) if !q.trim().is_empty() => Some(q.trim().to_string()),
                _ => None,
            };
            let searxng = std::env::var("SEARXNG_URL").ok();
            let engine = settings::get(&ctx, &uid).search_engine;
            let url = target.into_url(searxng.as_deref(), &engine);

            // Keep the session (or create one) pointing at the new URL. A
            // stale id from a reloaded page falls back to a fresh session
            // rather than failing the navigation.
            let session = match body.session_id.as_deref() {
                Some(id) => match sessions::update_session(&uid, id, Some(url.clone()), None).await {
                    Some(session) => session,
                    None => sessions::create_session(&uid, url.clone()).await,
                },
                None => sessions::create_session(&uid, url.clone()).await,
            };

            // Best-effort history: browsing must work even if the shared
            // database is unavailable (see the plugin DB caveat in §15).
            // Incognito navigations are deliberately not recorded.
            if !body.incognito {
                let _ = crate::history::record(
                    &ctx,
                    &uid,
                    &url,
                    body.format.as_deref(),
                    query.as_deref(),
                )
                .await;
            }

            if body.format.as_deref() == Some("text") {
                let text = crate::fetch::text(&url).await?;
                return Ok(ok(json!({
                    "session": session,
                    "url": url,
                    "text": text,
                })));
            }

            Ok(ok(json!({
                "session": session,
                "url": url,
            })))
        }
    })
}

#[derive(Deserialize)]
struct SessionBody {
    id: String,
}

/// POST /api/browser/session — open a new session.
fn session_create(_ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        let uid = user_id(&req)?;
        let session = sessions::create_session(&uid, String::new()).await;
        Ok(ok(json!({ "session": session })))
    })
}

/// POST /api/browser/session/close
fn session_close(_ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        let uid = user_id(&req)?;
        let body = take_json::<SessionBody>(req).await?;
        let closed = sessions::close_session(&uid, &body.id).await;
        Ok(ok(json!({ "closed": closed })))
    })
}

/// GET /api/browser/history — recent navigations, newest first.
///
/// Exposed for two reasons: the home surface's "because you searched for …"
/// chips are built from the same rows the recommender ranks, and a user can
/// see what the algorithm has learned about them. A recommender the user
/// cannot inspect is indistinguishable from one that is broken.
fn history_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let limit = query_limit(&req).unwrap_or(20);
            let rows = crate::history::recent_rows(&ctx, &uid, limit).unwrap_or_default();
            Ok(ok(json!({ "history": rows })))
        }
    })
}

/// POST /api/browser/history/clear — forget the user's recent history.
///
/// Best-effort like the rest of [`crate::history`]: a failed delete still
/// reports success so the window's button is not blocked by an unreachable
/// database.
fn history_clear(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let _ = crate::history::clear(&ctx, &uid).await;
            Ok(ok(json!({ "cleared": true })))
        }
    })
}

/// Body of `POST /api/browser/history/record`.
///
/// The window sends the link the shell just navigated to *inside* a page. A
/// `title` key may be present; serde ignores unknown fields, and there is
/// deliberately no title column in `liteaura_history`, so it is accepted and
/// dropped rather than rejected.
#[derive(Deserialize)]
struct HistoryRecordBody {
    url: String,
    /// `visit` (a clicked link, the default) | `page` | `news_click`.
    #[serde(default)]
    mode: Option<String>,
}

/// POST /api/browser/history/record — record an in-page navigation.
///
/// The `navigate` route records address-bar visits; this is for links the user
/// clicks *inside* a page, which the native webview loads without another
/// round-trip through `navigate`. The default mode is `visit` — a plain link
/// navigation, distinct from a typed `page` and a recommended `news_click`.
fn history_record(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = take_json::<HistoryRecordBody>(req).await?;
            let mode = body.mode.as_deref().unwrap_or("visit");
            let _ = crate::history::record(&ctx, &uid, &body.url, Some(mode), None).await;
            Ok(ok(json!({ "recorded": true })))
        }
    })
}

#[derive(Deserialize)]
struct BookmarkAddBody {
    url: String,
    #[serde(default)]
    title: Option<String>,
}

/// GET /api/browser/bookmarks — the user's saved pages, newest first.
fn bookmarks_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let limit = query_limit(&req).unwrap_or(100);
            Ok(ok(json!({ "bookmarks": bookmarks::list(&ctx, &uid, limit) })))
        }
    })
}

/// GET /api/browser/suggest?q=<typed>&limit=<n> — the address bar's inline
/// completion and the rows under it (see [`crate::suggest`]).
fn suggest_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let typed = query_param(&req, "q").unwrap_or_default();
            let limit = query_limit(&req).unwrap_or(crate::suggest::DEFAULT_LIMIT);
            let suggestions = crate::suggest::suggest(&ctx, &uid, &typed, limit);
            Ok(ok(json!(suggestions)))
        }
    })
}

/// POST /api/browser/bookmarks/add — save a page; re-adding a URL updates it.
///
/// Returns the resulting bookmark (or `null` when the URL was empty or the
/// database could not be written).
fn bookmark_add(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = take_json::<BookmarkAddBody>(req).await?;
            let bookmark = bookmarks::add(&ctx, &uid, &body.url, body.title.as_deref());
            Ok(ok(json!({ "bookmark": bookmark })))
        }
    })
}

/// POST /api/browser/bookmarks/remove — drop one bookmark by id.
fn bookmark_remove(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = take_json::<SessionBody>(req).await?;
            let removed = bookmarks::remove(&ctx, &uid, &body.id);
            Ok(ok(json!({ "removed": removed })))
        }
    })
}

/// GET /api/browser/news — the related-news cards for the home surface.
///
/// `?refresh=1` bypasses the per-topic cache (the home surface's refresh
/// button), `?limit=` caps the shelf.
fn news_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let refresh = query_flag(&req, "refresh");
            let limit = query_limit(&req).unwrap_or(12).clamp(1, 30);
            let news = crate::news::home_news(&ctx, &uid, limit, refresh).await?;
            Ok(ok(serde_json::to_value(news).unwrap_or(Value::Null)))
        }
    })
}

#[derive(Deserialize)]
struct NewsClickBody {
    /// The card's URL.
    url: String,
    /// The interest the card was recommended for; re-recording it is what
    /// makes a click a *stronger* signal than a passive visit.
    #[serde(default)]
    topic: Option<String>,
}

/// POST /api/browser/news/click — record a click on a recommended card.
///
/// The home surface sends this before navigating. It is the recommender's only
/// explicit feedback channel: a card the user opened is worth more than one
/// they scrolled past, and it costs one row in the same history table.
fn news_click(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = take_json::<NewsClickBody>(req).await?;
            let _ = crate::history::record(
                &ctx,
                &uid,
                &body.url,
                Some("news_click"),
                body.topic.as_deref(),
            )
            .await;
            Ok(ok(json!({ "recorded": true })))
        }
    })
}

#[derive(Deserialize)]
struct PreviewBody {
    /// The link the pointer is resting on.
    url: String,
}

/// POST /api/browser/preview — title/description/image for a hovered link.
///
/// The window fetches this on hover (debounced) to show a preview card. It is
/// SSRF-guarded inside [`crate::preview::fetch`], which also caches the result
/// so a pointer sweeping a page never turns into a request storm.
fn preview_route(_ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        user_id(&req)?;
        let body = take_json::<PreviewBody>(req).await?;
        let preview = crate::preview::fetch(&body.url).await?;
        Ok(ok(serde_json::to_value(preview).unwrap_or(Value::Null)))
    })
}

/* ── settings / filter / downloads ──────────────────────────── */

#[derive(Deserialize)]
struct SettingsBody {
    adblock: Option<bool>,
    incognito: Option<bool>,
    /// A name from [`settings::SEARCH_ENGINES`]; unknown names are ignored by
    /// [`settings::set`].
    #[serde(default)]
    search_engine: Option<String>,
    /// Related news on/off (the browser menu's "News" switch).
    #[serde(default)]
    news: Option<bool>,
    /// Protected content (Widevine) on/off. Machine-wide for this OS user: the
    /// shell reads it at start.
    #[serde(default)]
    drm: Option<bool>,
}

/// The directory downloads should land in.
///
/// Mirrors the Files plugin's home resolution (`fs_util::home_for`): the real OS
/// home when the account is bound to a Linux user, otherwise the account's
/// virtual `~/.shiny/home/<id>`. Resolved generically from the request headers
/// and `$HOME` so it works for any user, not a fixed one. (A shared SDK helper
/// would remove the small duplication here.)
fn downloads_dir(user_id: &str, os_home: Option<&str>) -> std::path::PathBuf {
    let home = match os_home.map(str::trim).filter(|h| !h.is_empty()) {
        Some(h) => std::path::PathBuf::from(h),
        None => {
            let base = std::env::var_os("HOME")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| std::path::PathBuf::from("."));
            base.join(".shiny").join("home").join(sanitize_user(user_id))
        }
    };
    home.join("Downloads")
}
/// GET /api/browser/settings — the shield toggle + where downloads land.
fn settings_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let os_home = shiny_plugin_sdk::os_home_from_request(&req);
            let current = settings::get(&ctx, &uid);
            let dir = downloads_dir(&uid, os_home.as_deref());
            let _ = tokio::fs::create_dir_all(&dir).await;
            Ok(ok(json!({
                "adblock": current.adblock,
                "incognito": current.incognito,
                "search_engine": current.search_engine,
                "news": current.news,
                "drm": crate::widevine::enabled(&crate::widevine::base_dir()),
                "downloads_dir": dir.to_string_lossy(),
                "rules": filter::rules(),
            })))
        }
    })
}

/// POST /api/browser/settings — update the shield toggle / incognito / engine.
fn settings_set(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = take_json::<SettingsBody>(req).await?;
            let next = settings::set(
                &ctx,
                &uid,
                body.adblock,
                body.incognito,
                body.search_engine.as_deref(),
                body.news,
            );
            let drm_dir = crate::widevine::base_dir();
            if let Some(on) = body.drm {
                crate::widevine::set_enabled(&drm_dir, on);
            }
            Ok(ok(json!({
                "adblock": next.adblock,
                "incognito": next.incognito,
                "search_engine": next.search_engine,
                "news": next.news,
                "drm": crate::widevine::enabled(&drm_dir),
            })))
        }
    })
}

/// GET /api/browser/downloads — persisted download history.
fn downloads_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let limit = query_limit(&req).unwrap_or(50);
            Ok(ok(json!({ "downloads": downloads::list(&ctx, &uid, limit) })))
        }
    })
}

/// POST /api/browser/downloads/event — record one shell download event.
fn download_event(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let item = take_json::<Value>(req).await?;
            downloads::upsert(&ctx, &uid, &item);
            Ok(ok(json!({ "recorded": true })))
        }
    })
}

/// POST /api/browser/downloads/remove — drop one row.
fn download_remove(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = take_json::<SessionBody>(req).await?;
            downloads::remove(&ctx, &uid, &body.id);
            Ok(ok(json!({ "removed": true })))
        }
    })
}

/// POST /api/browser/downloads/clear — drop completed/cancelled rows.
fn downloads_clear(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            downloads::clear_finished(&ctx, &uid);
            Ok(ok(json!({ "cleared": true })))
        }
    })
}

/// GET /api/browser/filter — filter status for the window's shield.
fn filter_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let current = settings::get(&ctx, &uid);
            Ok(ok(json!({ "enabled": current.adblock, "rules": filter::rules() })))
        }
    })
}

/// POST /api/browser/filter/refresh — re-download + recompile the lists.
fn filter_refresh(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            user_id(&req)?;
            let rules = filter::reload(&ctx).await;
            Ok(ok(json!({ "rules": rules })))
        }
    })
}

/// Read an integer query parameter without a `Query<T>` extractor.
///
/// The bridged routes hand the handler a whole `Request`, and pulling one
/// value out of the query string is cheaper than reconstructing the parts for
/// an extractor that would then consume the body these routes do not use.
fn query_param(req: &axum::extract::Request, key: &str) -> Option<String> {
    let query = req.uri().query()?;
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

fn query_limit(req: &axum::extract::Request) -> Option<usize> {
    query_param(req, "limit")
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|n| *n > 0)
}

fn query_flag(req: &axum::extract::Request, key: &str) -> bool {
    matches!(
        query_param(req, key).as_deref(),
        Some("1") | Some("true") | Some("yes")
    )
}


/* ── Password vault ─────────────────────────────────────────────── */

/// Like [`take_json`], keeping the request headers: the vault forwards the
/// caller's credentials to core to confirm a login password.
async fn take_json_with_headers<T: DeserializeOwned>(
    req: axum::extract::Request,
) -> Result<(axum::http::HeaderMap, T), AppError> {
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 64 * 1024)
        .await
        .map_err(|e| AppError::BadRequest(format!("could not read body: {e}")))?;
    let value = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::BadRequest(format!("invalid body: {e}")))?;
    Ok((parts.headers, value))
}

/// Ask core whether `password` is the caller's login password
/// (`POST /api/auth/verify-password`, PAM-aware), as the caller: their cookie
/// or bearer token is forwarded over loopback and nothing else is.
async fn confirm_login_password(
    ctx: &PluginCtx,
    headers: &axum::http::HeaderMap,
    password: String,
) -> Result<bool, AppError> {
    let host = match ctx.config.server_host.as_str() {
        "" | "0.0.0.0" | "::" | "[::]" => "127.0.0.1",
        other => other,
    };
    let url = format!("http://{host}:{}/api/auth/verify-password", ctx.config.server_port);
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| AppError::Internal(format!("http client: {e}")))?;
    let mut request = client.post(url).json(&json!({ "password": password }));
    for name in [axum::http::header::COOKIE, axum::http::header::AUTHORIZATION] {
        if let Some(value) = headers.get(&name).and_then(|v| v.to_str().ok()) {
            request = request.header(name.as_str(), value);
        }
    }
    let response = request
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("could not reach core: {e}")))?;
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(AppError::BadRequest("too_many_attempts".into()));
    }
    let body: Value = response
        .json()
        .await
        .map_err(|e| AppError::Internal(format!("core answered oddly: {e}")))?;
    Ok(body.pointer("/data/valid").and_then(Value::as_bool).unwrap_or(false))
}

/// GET /api/browser/vault — whether the vault exists and is open.
fn vault_state(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            Ok(ok(json!({
                "exists": vault::exists(&ctx, &uid)?,
                "unlocked": vault::is_unlocked(&uid),
                "idle_lock_secs": vault::IDLE_LOCK.as_secs(),
            })))
        }
    })
}

#[derive(Deserialize)]
struct UnlockBody {
    password: String,
    /// The earlier login password, after a `password_changed` answer.
    #[serde(default)]
    previous_password: Option<String>,
}

/// POST /api/browser/vault/unlock — open (or create) the vault with the
/// login password. Answers `{ status }`; a wrong password is a 200, never a
/// 401 (which the app reads as an expired session).
fn vault_unlock(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (headers, body) = take_json_with_headers::<UnlockBody>(req).await?;
            let status = vault::unlock(
                &ctx,
                &uid,
                &body.password,
                body.previous_password.as_deref(),
                |password| {
                    let ctx = ctx.clone();
                    let headers = headers.clone();
                    async move { confirm_login_password(&ctx, &headers, password).await }
                },
            )
            .await?;
            Ok(ok(json!({ "status": status, "unlocked": status == vault::Unlock::Unlocked })))
        }
    })
}

/// POST /api/browser/vault/lock — forget the key now.
fn vault_lock() -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        let uid = user_id(&req)?;
        vault::lock(&uid);
        Ok(ok(json!({ "unlocked": false })))
    })
}

#[derive(Deserialize)]
struct PasswordBody {
    password: String,
}

/// POST /api/browser/vault/reset — delete the vault and every saved login,
/// for a user who no longer knows the password it was sealed with. Needs the
/// current login password.
fn vault_reset(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (headers, body) = take_json_with_headers::<PasswordBody>(req).await?;
            if !confirm_login_password(&ctx, &headers, body.password.clone()).await? {
                return Ok(ok(json!({ "reset": false, "status": "wrong_password" })));
            }
            vault::reset(&ctx, &uid)?;
            Ok(ok(json!({ "reset": true })))
        }
    })
}

/// GET /api/browser/passwords[?url=] — the saved logins (no passwords), only
/// those for a page when `url` is given.
fn passwords_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let page = req
                .uri()
                .query()
                .and_then(|q| url::form_urlencoded::parse(q.as_bytes()).find(|(k, _)| k == "url"))
                .map(|(_, v)| v.into_owned());
            let entries = vault::list(&ctx, &uid, page.as_deref())?;
            // With a page, each entry says whether it is the site's own login
            // (`exact`) or a parent domain's.
            let entries: Vec<serde_json::Value> = entries
                .iter()
                .map(|e| {
                    let mut v = json!(e);
                    if let (Some(page), Some(obj)) = (page.as_deref(), v.as_object_mut()) {
                        obj.insert("exact".into(), json!(vault::is_exact_origin(&e.origin, page)));
                    }
                    v
                })
                .collect();
            Ok(ok(json!({ "entries": entries })))
        }
    })
}

#[derive(serde::Deserialize, Default)]
#[serde(default)]
struct CheckBody {
    site: String,
    username: String,
    password: String,
}

/// POST /api/browser/passwords/check — is a login a page kept new, changed or
/// already saved? `{ status: "new" | "update" | "unchanged", id? }`.
fn password_check(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = take_json::<CheckBody>(req).await?;
            let (status, id) = vault::check(&ctx, &uid, &body.site, &body.username, &body.password)?;
            Ok(ok(json!({ "status": status, "id": id })))
        }
    })
}

/// POST /api/browser/passwords/reveal — one login's username and password.
fn password_reveal(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = take_json::<SessionBody>(req).await?;
            let (username, password) = vault::reveal(&ctx, &uid, &body.id)?;
            Ok(ok(json!({ "username": username, "password": password.as_str() })))
        }
    })
}

/// POST /api/browser/passwords/save — add or update a login.
fn password_save(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = take_json::<vault::SaveRequest>(req).await?;
            let entry = vault::save(&ctx, &uid, &body)?;
            Ok(ok(json!({ "entry": entry })))
        }
    })
}

/// POST /api/browser/passwords/remove — drop a login.
fn password_remove(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = take_json::<SessionBody>(req).await?;
            let removed = vault::remove(&ctx, &uid, &body.id)?;
            Ok(ok(json!({ "removed": removed })))
        }
    })
}

/* ── Import from another browser ────────────────────────────────── */

/// GET /api/browser/import/sources — the browser profiles on this machine.
fn import_sources() -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        user_id(&req)?;
        let sources = import::home().map(|h| import::detect(&h)).unwrap_or_default();
        Ok(ok(json!({ "sources": sources })))
    })
}

#[derive(Deserialize)]
struct ImportProfileBody {
    id: String,
}

/// POST /api/browser/import/profile — history and bookmarks of one profile
/// `detect` listed, by its id (never a path).
fn import_profile(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = take_json::<ImportProfileBody>(req).await?;
            let source = import::home()
                .map(|h| import::detect(&h))
                .unwrap_or_default()
                .into_iter()
                .find(|s| s.id == body.id)
                .ok_or_else(|| AppError::NotFound("no such browser profile".into()))?;
            let (visits, marks) = import::read_profile(&source)?;
            let added = import::Added {
                history: import::add_history(&ctx, &uid, &visits)?,
                bookmarks: import::add_bookmarks(&ctx, &uid, &marks),
            };
            Ok(ok(json!({ "added": added, "found": { "history": visits.len(), "bookmarks": marks.len() } })))
        }
    })
}

#[derive(Deserialize)]
struct ImportFileBody {
    text: String,
}

impl Drop for ImportFileBody {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.text.zeroize();
    }
}

/// POST /api/browser/import/file — an exported file's text: a password CSV
/// (needs the vault open) or a bookmarks HTML.
fn import_file(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (_parts, body) = req.into_parts();
            let bytes = axum::body::to_bytes(body, 32 * 1024 * 1024)
                .await
                .map_err(|e| AppError::BadRequest(format!("could not read body: {e}")))?;
            let body: ImportFileBody = serde_json::from_slice(&bytes)
                .map_err(|e| AppError::BadRequest(format!("invalid body: {e}")))?;
            drop(bytes);
            if import::looks_like_bookmarks_html(&body.text) {
                let marks = import::parse_bookmarks_html(&body.text);
                let added = import::add_bookmarks(&ctx, &uid, &marks);
                return Ok(ok(json!({ "kind": "bookmarks", "found": marks.len(), "added": added })));
            }
            let logins = import::parse_passwords_csv(&body.text)
                .ok_or_else(|| AppError::BadRequest("not_an_import_file".into()))?;
            let counts = vault::save_many(&ctx, &uid, &logins)?;
            Ok(ok(json!({ "kind": "passwords", "found": logins.len(), "counts": counts })))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bare_word_becomes_a_search() {
        assert_eq!(
            normalize_input("rust webview"),
            Target::Search("rust webview".into())
        );
    }

    #[test]
    fn hostname_defaults_to_https() {
        assert_eq!(
            normalize_input("example.com"),
            Target::Url("https://example.com".into())
        );
        assert_eq!(
            normalize_input("example.com:8080/x"),
            Target::Url("https://example.com:8080/x".into())
        );
    }

    #[test]
    fn localhost_defaults_to_http() {
        // A local dev server has no certificate; https would simply fail.
        assert_eq!(
            normalize_input("localhost:8080"),
            Target::Url("http://localhost:8080".into())
        );
        assert_eq!(
            normalize_input("127.0.0.1:8080/x"),
            Target::Url("http://127.0.0.1:8080/x".into())
        );
    }

    #[test]
    fn explicit_scheme_wins_over_the_default() {
        assert_eq!(
            normalize_input("http://example.com/a"),
            Target::Url("http://example.com/a".into())
        );
    }

    #[test]
    fn explicit_scheme_is_respected() {
        assert_eq!(
            normalize_input("https://example.com/a?b=1"),
            Target::Url("https://example.com/a?b=1".into())
        );
    }

    #[test]
    fn search_url_is_encoded() {
        // A self-hosted SearXNG instance still wins over the named engine.
        let url = Target::Search("a b&c".into()).into_url(Some("http://searx.local/"), "google");
        assert_eq!(url, "http://searx.local/search?q=a+b%26c");
    }

    #[test]
    fn each_engine_builds_its_search_url() {
        for (engine, expected) in [
            ("duckduckgo", "https://duckduckgo.com/?q=rust+webview"),
            ("brave", "https://search.brave.com/search?q=rust+webview"),
            ("google", "https://www.google.com/search?q=rust+webview"),
            ("bing", "https://www.bing.com/search?q=rust+webview"),
        ] {
            assert_eq!(
                Target::Search("rust webview".into()).into_url(None, engine),
                expected,
                "engine {engine}"
            );
        }
    }

    #[test]
    fn search_falls_back_to_duckduckgo() {
        // DuckDuckGo is the default engine now that the user can choose; the
        // address bar passes whatever settings::get returned.
        let url = Target::Search("rust".into()).into_url(None, settings::DEFAULT_SEARCH_ENGINE);
        assert_eq!(url, "https://duckduckgo.com/?q=rust");
    }
}

#[derive(Deserialize)]
struct ZoomBody {
    /// A page URL or a bare host; stored under its host without `www.`.
    host: String,
    /// Whole percent (100 = normal). Missing means "back to 100%".
    #[serde(default)]
    zoom: Option<i64>,
}

/// GET /api/browser/zoom — every host the user zoomed: `{ zoom: {host: percent} }`.
fn zoom_route(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            Ok(ok(json!({
                "zoom": zoom::list(&ctx, &uid),
                "levels": zoom::LEVELS,
                "default": zoom::DEFAULT,
            })))
        }
    })
}

/// POST /api/browser/zoom — remember one host's level (`{host, zoom}`; 100 forgets it).
fn zoom_set(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let body = take_json::<ZoomBody>(req).await?;
            let host = zoom::host_key(&body.host)
                .ok_or_else(|| AppError::BadRequest("host required".into()))?;
            let level = zoom::set(&ctx, &uid, &host, body.zoom.unwrap_or(zoom::DEFAULT));
            Ok(ok(json!({ "host": host, "zoom": level })))
        }
    })
}
