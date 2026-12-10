//! Plugin manager — holds the registry, persona/skills fragments, and exposes
//! the per-user activation lookup (`user_plugin_states` table). All owner-level
//! state lives in the SQLite pool; the only thing kept in memory is the
//! per-plugin contributions + a manager reference for the dispatcher.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;
use parking_lot::RwLock;

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::manifest::Manifest;
use shiny_plugin_sdk::routes::{RouteHandler, RouteSpec};
use shiny_plugin_sdk::services::PluginCtx;

use crate::plugins::loader::{Loader, PluginKind};
use crate::plugins::registry::ToolRegistry;

/// Per-plugin contributions persisted after `register()`.
pub struct PluginContrib {
    pub manifest: Manifest,
    pub skills_md: String,
    pub persona: String,
    pub context_lines: Vec<String>,
    pub routes: Vec<(RouteSpec, RouteHandler)>,
}

/// Top-level plugin state, cloned cheaply (everything is `Arc`).
pub struct PluginManagerInner {
    pub tools: ToolRegistry,
    pub loader: Loader,
    pub contribs: RwLock<Vec<PluginContrib>>,
    /// Writable per-user plugin directory: uploads land here and override the
    /// system baseline by plugin name.
    pub plugins_dir: PathBuf,
    /// Read-only system plugin baseline, if this deployment has one.
    pub system_plugins_dir: Option<PathBuf>,
    /// Shared SQLite pool used for the per-user activation state.
    pub pool: sqlx::SqlitePool,
    /// One rescan at a time: two overlapping reloads of the same plugin would
    /// race on its routes and tools.
    pub rescan_lock: tokio::sync::Mutex<()>,
    /// Live digests served to the page, kept for a moment (`live_digest`).
    pub digest_cache: parking_lot::Mutex<std::collections::HashMap<String, (std::time::Instant, crate::plugins::digest::PluginDigest)>>,
}

/// What one plugin directory on disk looks like to the rescan.
#[derive(Debug, Clone)]
pub struct DiskPlugin {
    pub dir: PathBuf,
    pub digest: crate::plugins::digest::PluginDigest,
    /// A user copy shadows a system plugin of the same name.
    pub overrides_system: bool,
}

/// Outcome of a rescan: what was reloaded, what appeared, what failed.
#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct RescanReport {
    /// Plugins whose code changed on disk and were loaded again.
    pub updated: Vec<String>,
    /// Plugins that were not loaded before.
    pub added: Vec<String>,
    /// Plugins whose reload failed, with the reason; the previous load stays.
    pub failed: Vec<(String, String)>,
    /// Plugins a user copy shadows: a system update does not reach them.
    pub overridden: Vec<String>,
}

impl RescanReport {
    pub fn changed(&self) -> bool {
        !self.updated.is_empty() || !self.added.is_empty()
    }
}

#[derive(Clone)]
pub struct PluginManager {
    pub inner: Arc<PluginManagerInner>,
}

impl PluginManager {
    pub fn new(plugins_dir: PathBuf, pool: sqlx::SqlitePool) -> Self {
        Self::with_system_dir(plugins_dir, None, pool)
    }

    pub fn with_system_dir(
        plugins_dir: PathBuf,
        system_plugins_dir: Option<PathBuf>,
        pool: sqlx::SqlitePool,
    ) -> Self {
        Self {
            inner: Arc::new(PluginManagerInner {
                tools: ToolRegistry::new(),
                loader: Loader::new(),
                contribs: RwLock::new(Vec::new()),
                plugins_dir,
                system_plugins_dir,
                pool,
                rescan_lock: tokio::sync::Mutex::new(()),
                digest_cache: parking_lot::Mutex::new(std::collections::HashMap::new()),
            }),
        }
    }

    pub fn tools(&self) -> ToolRegistry { self.inner.tools.clone() }
    pub fn loader(&self) -> &Loader { &self.inner.loader }

    /// Check whether `user_id` has `plugin_name` enabled. A plugin is enabled
    /// by default (no row = enabled).
    pub async fn is_enabled_for(&self, user_id: &str, plugin_name: &str) -> bool {
        let result = sqlx::query_scalar::<_, i64>(
            "SELECT enabled FROM user_plugin_states WHERE user_id = ?1 AND plugin_name = ?2",
        ).bind(user_id).bind(plugin_name).fetch_optional(&self.inner.pool).await;
        match result {
            Ok(enabled) => enabled.map(|value| value == 1).unwrap_or(true),
            Err(error) => {
                tracing::error!(plugin = plugin_name, "Plugin activation lookup failed: {error}");
                false
            }
        }
    }

    pub async fn set_enabled_for(&self, user_id: &str, plugin_name: &str, enabled: bool) -> Result<(), AppError> {
        sqlx::query(
            "INSERT INTO user_plugin_states (user_id, plugin_name, enabled, updated_at) \
             VALUES (?1, ?2, ?3, datetime('now')) \
             ON CONFLICT(user_id, plugin_name) DO UPDATE SET \
               enabled = excluded.enabled, updated_at = datetime('now')",
        )
        .bind(user_id)
        .bind(plugin_name)
        .bind(if enabled { 1 } else { 0 })
        .execute(&self.inner.pool)
        .await?;
        Ok(())
    }

    /// Deactivate a plugin the way the current session mode remembers it.
    /// With `session.remember` on this writes the persistent `enabled = 0`
    /// row (the user's explicit "off"). In fresh mode there is nothing to
    /// remember across sign-ins, so it drops the session activation instead —
    /// a fresh-session choice must not turn into a persistent disable later.
    pub async fn deactivate_for(&self, user_id: &str, plugin_name: &str) -> Result<(), AppError> {
        if self.session_remember(user_id).await {
            return self.set_enabled_for(user_id, plugin_name, false).await;
        }
        sqlx::query(
            "DELETE FROM user_plugin_states WHERE user_id = ?1 AND plugin_name = ?2",
        )
        .bind(user_id)
        .bind(plugin_name)
        .execute(&self.inner.pool)
        .await?;
        Ok(())
    }

    /// Start a clean session: drop every explicit activation a previous fresh
    /// session left behind. `enabled = 0` rows are remember-mode choices and are
    /// left alone — fresh mode never reads them.
    pub async fn reset_session_activations(&self, user_id: &str) -> Result<(), AppError> {
        sqlx::query("DELETE FROM user_plugin_states WHERE user_id = ?1 AND enabled = 1")
            .bind(user_id)
            .execute(&self.inner.pool)
            .await?;
        Ok(())
    }

    /// Read the user's `session.remember` preference (default false). This one
    /// switch decides whether a sign-in resumes the saved workspace (plugins,
    /// windows, layout) or starts fresh (core assistant only, empty desktop).
    pub async fn session_remember(&self, user_id: &str) -> bool {
        let value: Option<String> = sqlx::query_scalar(
            "SELECT value FROM user_preferences WHERE user_id = ?1 AND key = 'session.remember'",
        )
        .bind(user_id)
        .fetch_optional(&self.inner.pool)
        .await
        .ok()
        .flatten();
        matches!(value.as_deref(), Some("true") | Some("1"))
    }

    /// Plugins the user has EXPLICITLY enabled (a persisted `enabled = 1`
    /// row). Used as the active set in a fresh session, where plugins are
    /// opt-in: nothing is auto-restored, but anything the user turns on (or
    /// already turned on) stays active.
    pub async fn explicitly_enabled_for(&self, user_id: &str) -> BTreeSet<String> {
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT plugin_name FROM user_plugin_states WHERE user_id = ?1 AND enabled = 1",
        )
        .bind(user_id)
        .fetch_all(&self.inner.pool)
        .await
        .unwrap_or_default();
        rows.into_iter().collect()
    }

    /// Plugins active for `user_id` THIS session. `session.remember` only
    /// decides what gets RESTORED at sign-in; plugin activation itself is
    /// always possible and always respected:
    /// - remember on:  installed minus explicitly-disabled (the old default).
    /// - remember off: only the explicitly-enabled ones (opt-in, starts empty
    ///   and grows as the user/AI activate plugins).
    pub async fn session_active_set(&self, user_id: &str) -> BTreeSet<String> {
        match self.try_session_active_set(user_id).await {
            Ok(active) => active,
            Err(error) => {
                tracing::error!("Plugin session lookup failed: {error}");
                BTreeSet::new()
            }
        }
    }

    /// HTTP callers can report storage failures instead of presenting an
    /// empty or fully enabled plugin list as if the lookup succeeded.
    pub async fn try_session_active_set(&self, user_id: &str) -> Result<BTreeSet<String>, AppError> {
        let remember: Option<String> = sqlx::query_scalar(
            "SELECT value FROM user_preferences WHERE user_id = ? AND key = 'session.remember'"
        ).bind(user_id).fetch_optional(&self.inner.pool).await?;
        let remember = matches!(remember.as_deref(), Some("true") | Some("1"));
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT plugin_name FROM user_plugin_states WHERE user_id = ? AND enabled = ?"
        ).bind(user_id).bind(if remember { 0 } else { 1 }).fetch_all(&self.inner.pool).await?;
        let names: BTreeSet<_> = rows.into_iter().collect();
        let active: BTreeSet<String> = if remember {
            self.list().into_iter().map(|manifest| manifest.name).filter(|name| !names.contains(name)).collect()
        } else { names };
        // A child's family rules hide some plugins: their tools, skills and
        // windows go with them.
        Ok(active.into_iter().filter(|name| !self.family_blocked(name)).collect())
    }

    /// Whether the family rules of this account keep `name` away (always
    /// false for adults).
    pub fn family_blocked(&self, name: &str) -> bool {
        self.family_block_reason(name).is_some()
    }

    /// Why the family rules keep `name` away: `system`, `parent`, `unrated`,
    /// `age` or `law`; `None` when it may run (and always for adults).
    pub fn family_block_reason(&self, name: &str) -> Option<&'static str> {
        let family = crate::services::family::global();
        if !family.is_child() {
            return None;
        }
        family.plugin_block(name, self.plugin_dir_for(name).as_deref())
    }

    /// Whether `plugin_name` is usable for `user_id` this session.
    pub async fn session_active_plugin_enabled(&self, user_id: &str, plugin_name: &str) -> bool {
        if self.family_blocked(plugin_name) {
            return false;
        }
        if !self.session_remember(user_id).await {
            return self.explicitly_enabled_for(user_id).await.contains(plugin_name);
        }
        self.is_enabled_for(user_id, plugin_name).await
    }

    pub fn persona_concat_for(&self, active: &BTreeSet<String>) -> String {
        self.inner.contribs.read().iter()
            .filter(|c| active.contains(&c.manifest.name))
            .map(|c| c.persona.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    }

    pub fn skills_markdown_for(&self, active: &BTreeSet<String>) -> String {
        let mut out = String::new();
        for contrib in self.inner.contribs.read().iter() {
            if !active.contains(&contrib.manifest.name) {
                continue;
            }
            if !contrib.skills_md.trim().is_empty() {
                out.push_str(&contrib.skills_md);
                out.push_str("\n\n---\n\n");
            }
        }
        out.push_str(&self.inner.tools.skills_markdown_for(active));
        out
    }

    /// One plugin's skills markdown (or empty). Used to inject a freshly
    /// activated plugin's tool docs into the running conversation.
    pub fn skills_for(&self, name: &str) -> String {
        self.inner.contribs.read().iter()
            .find(|c| c.manifest.name == name)
            .map(|c| c.skills_md.clone())
            .unwrap_or_default()
    }

    pub fn context_lines_for(&self, active: &BTreeSet<String>) -> Vec<String> {
        self.inner.contribs.read().iter()
            .filter(|c| active.contains(&c.manifest.name))
            .flat_map(|c| c.context_lines.clone())
            .collect()
    }

    /// List installed plugin manifests.
    pub fn list(&self) -> Vec<Manifest> {
        self.inner.loader.snapshot()
    }

    /// The default desktop-search level one plugin declares (`search` in its
    /// `plugin.toml`), when it offers anything.
    pub fn search_for(&self, name: &str) -> Option<String> {
        self.inner.loader.search_for(name)
    }

    /// Plugins that offer items to the desktop search: name, version, default
    /// level.
    pub fn searchable(&self) -> Vec<(String, String, String)> {
        self.inner.loader.searchable()
    }

    /// Category for one installed plugin (declared in its `plugin.toml`).
    pub fn category_for(&self, name: &str) -> Option<String> {
        self.inner.loader.category_for(name)
    }

    /// The plugins one installed plugin replaces (`replaces` in its
    /// `plugin.toml`), read from the copy on disk.
    pub fn replaces_for(&self, name: &str) -> Vec<String> {
        self.plugin_dir_for(name)
            .and_then(|dir| std::fs::read_to_string(dir.join("plugin.toml")).ok())
            .map(|text| crate::plugins::loader::parse_replaces(&text))
            .unwrap_or_default()
    }

    /// Capabilities for one installed plugin (declared in its `plugin.toml`).
    pub fn capabilities_for(&self, name: &str) -> Vec<String> {
        self.inner.loader.capabilities_for(name)
    }

    /// What one installed plugin is made of (native cdylib or web app).
    pub fn kind_for(&self, name: &str) -> PluginKind {
        self.inner.loader.kind_for(name)
    }

    /// All installed plugins' routes: `(plugin_name, spec, handler)`.
    pub fn routes(&self) -> Vec<(String, RouteSpec, RouteHandler)> {
        let mut out = Vec::new();
        for contrib in self.inner.contribs.read().iter() {
            for (spec, handler) in &contrib.routes {
                out.push((contrib.manifest.name.clone(), spec.clone(), handler.clone()));
            }
        }
        out
    }

    /// Scan the plugin directories and install every directory containing
    /// `plugin.toml`. The read-only **system baseline** loads first; the
    /// writable **per-user directory** loads second, so a user plugin with the
    /// same name replaces the system one for that user's server. Backup dirs
    /// (`<name>.bak`), hidden dirs, and leftover install staging dirs
    /// (`_staging-*`, e.g. after a crash mid-install) are skipped — they are
    /// not live plugins.
    pub async fn discover_and_install(&self, base_ctx: Arc<PluginCtx>) -> Vec<String> {
        let mut installed: Vec<String> = Vec::new();
        let user = plugin_dirs(&self.inner.plugins_dir);
        let system = match &self.inner.system_plugins_dir {
            Some(system) if system != &self.inner.plugins_dir => plugin_dirs(system),
            _ => Vec::new(),
        };
        let dir_name = |path: &PathBuf| path.file_name().map(|n| n.to_string_lossy().to_lowercase());
        let user_names: std::collections::BTreeSet<String> = user.iter().filter_map(dir_name).collect();
        // A system plugin the user directory overrides is not loaded at all:
        // loading it first and replacing it a moment later ran its `on_load`
        // twice, and for a process plugin started (and killed) a process.
        for path in system.iter().filter(|p| dir_name(p).is_some_and(|n| !user_names.contains(&n))) {
            self.install_one(path, base_ctx.clone(), &mut installed).await;
        }
        for path in &user {
            if self.install_one(path, base_ctx.clone(), &mut installed).await {
                continue;
            }
            // The user's copy does not load: fall back to the system one.
            if let Some(fallback) = system.iter().find(|p| dir_name(p) == dir_name(path)) {
                self.install_one(fallback, base_ctx.clone(), &mut installed).await;
            }
        }
        installed
    }

    /// Load one plugin directory; false (logged) when it does not load.
    async fn install_one(
        &self,
        path: &std::path::Path,
        base_ctx: Arc<PluginCtx>,
        installed: &mut Vec<String>,
    ) -> bool {
        match self.install_dir_static(path, base_ctx).await {
            Ok(n) => {
                if !installed.contains(&n) {
                    installed.push(n);
                }
                true
            }
            Err(e) => {
                tracing::warn!("Plugin discovery failed for {}: {}", path.display(), e);
                false
            }
        }
    }

    /// Every plugin directory on disk, by name, the user directory winning over
    /// the system baseline exactly as `discover_and_install` resolves it.
    pub fn disk_plugins(&self) -> BTreeMap<String, DiskPlugin> {
        let mut out: BTreeMap<String, DiskPlugin> = BTreeMap::new();
        let mut roots: Vec<(PathBuf, bool)> = Vec::new();
        if let Some(system) = &self.inner.system_plugins_dir {
            if system != &self.inner.plugins_dir {
                roots.push((system.clone(), true));
            }
        }
        roots.push((self.inner.plugins_dir.clone(), false));
        for (root, is_system) in roots {
            let Ok(entries) = std::fs::read_dir(&root) else { continue };
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_dir() {
                    continue;
                }
                let dir_name = entry.file_name().to_string_lossy().to_lowercase();
                if dir_name.ends_with(".bak") || dir_name.starts_with('.') || dir_name.starts_with("_staging") {
                    continue;
                }
                let manifest = path.join("plugin.toml");
                if !manifest.is_file() {
                    continue;
                }
                // The directory name is the plugin name for every supported
                // install; the manifest is read again by the loader anyway.
                let name = entry.file_name().to_string_lossy().into_owned();
                let overrides_system = !is_system && out.contains_key(&name);
                out.insert(name, DiskPlugin {
                    dir: path,
                    digest: crate::plugins::digest::PluginDigest::of(&entry.path()),
                    overrides_system,
                });
            }
        }
        out
    }

    /// Fingerprint of the files a loaded plugin came from.
    pub fn digest_for(&self, name: &str) -> Option<crate::plugins::digest::PluginDigest> {
        self.inner.loader.digest_for(name)
    }

    /// The fingerprint the page compares: the loaded code plus the web tree
    /// **as it is on disk now**. Web files are served from disk, so an edited
    /// stylesheet or a package's new `plugin.js` must move this digest without
    /// any reload on the server. Cached for three seconds per plugin, since
    /// every open page asks regularly.
    pub fn live_digest(&self, name: &str) -> Option<crate::plugins::digest::PluginDigest> {
        const KEEP: std::time::Duration = std::time::Duration::from_secs(3);
        if let Some((at, digest)) = self.inner.digest_cache.lock().get(name) {
            if at.elapsed() < KEEP {
                return Some(digest.clone());
            }
        }
        let loaded = self.digest_for(name)?;
        let dir = self.inner.loader.install_dir_of(name)?;
        let web = crate::plugins::digest::tree_digest(&dir.join("web"), &|_| true);
        let digest = crate::plugins::digest::PluginDigest::combine(loaded.code, web);
        self.inner
            .digest_cache
            .lock()
            .insert(name.to_string(), (std::time::Instant::now(), digest.clone()));
        Some(digest)
    }

    /// Live fingerprints of every loaded plugin, for the page to compare.
    pub fn loaded_digests(&self) -> BTreeMap<String, String> {
        self.list()
            .into_iter()
            .filter_map(|m| self.live_digest(&m.name).map(|d| (m.name, d.all)))
            .collect()
    }

    /// Load again every plugin whose **code** changed on disk since it was
    /// loaded, and load plugins that appeared. A plugin whose web files alone
    /// changed is not reloaded: the page picks those up through the digest in
    /// the catalog. Plugins removed from disk stay loaded until a restart.
    ///
    /// This is what makes a package upgrade or a developer's `cp` take effect
    /// without restarting the server: the old library is retired (never
    /// unmapped, see the loader), its tools and routes are replaced, and the
    /// caller rebuilds the router.
    pub async fn rescan(&self, base_ctx: Arc<PluginCtx>) -> RescanReport {
        let _serial = self.inner.rescan_lock.lock().await;
        let mut report = RescanReport::default();
        for (name, disk) in self.disk_plugins() {
            if disk.overrides_system {
                report.overridden.push(name.clone());
            }
            let loaded = self.digest_for(&name);
            let (fresh, same_dir) = match (&loaded, self.inner.loader.install_dir_of(&name)) {
                (Some(digest), Some(dir)) => (digest.code == disk.digest.code, dir == disk.dir),
                _ => (false, false),
            };
            if fresh && same_dir {
                continue;
            }
            match self.install_dir_static(&disk.dir, base_ctx.clone()).await {
                Ok(_) if loaded.is_some() => {
                    tracing::info!("plugin {name}: loaded the new version from {}", disk.dir.display());
                    report.updated.push(name);
                }
                Ok(_) => {
                    tracing::info!("plugin {name}: loaded from {}", disk.dir.display());
                    report.added.push(name);
                }
                Err(error) => {
                    tracing::warn!("plugin {name}: could not load the new version: {error}");
                    report.failed.push((name, error.to_string()));
                }
            }
        }
        report
    }

    /// Where a plugin's files live: the writable per-user directory when it
    /// contains one (an override), otherwise the read-only system baseline.
    pub fn plugin_dir_for(&self, name: &str) -> Option<PathBuf> {
        let user = self.inner.plugins_dir.join(name);
        if user.join("plugin.toml").is_file() {
            return Some(user);
        }
        self.inner
            .system_plugins_dir
            .as_ref()
            .map(|system| system.join(name))
            .filter(|dir| dir.join("plugin.toml").is_file())
    }

    /// True when the plugin exists **only** in the read-only system baseline:
    /// it cannot be uninstalled, only deactivated for this user.
    pub fn is_system_only(&self, name: &str) -> bool {
        !self.inner.plugins_dir.join(name).join("plugin.toml").is_file()
            && self
                .inner
                .system_plugins_dir
                .as_ref()
                .map(|system| system.join(name).join("plugin.toml").is_file())
                .unwrap_or(false)
    }

    pub async fn install_dir_static(
        &self,
        install_dir: &std::path::Path,
        base_ctx: Arc<PluginCtx>,
    ) -> Result<String, AppError> {
        let name = self.register_dir_static(install_dir, base_ctx).await?;
        self.inner.loader.call_on_load(&name).await;
        Ok(name)
    }

    /// Prepare schemas, tools and routes without starting plugin background
    /// work. Call on_load separately when the application owns that lifecycle.
    /// Useful for isolated contract tests as well as explicit startup staging.
    pub async fn register_dir_static(
        &self,
        install_dir: &std::path::Path,
        base_ctx: Arc<PluginCtx>,
    ) -> Result<String, AppError> {
        let (manifest, builder, ctx) = self.inner.loader.install_dir(install_dir, &self.inner.pool, base_ctx).await?;
        let plugin_name = manifest.name.clone();

        // Resolve every declared RouteSpec tag to a handler via the plugin.
        let mut routes: Vec<(RouteSpec, RouteHandler)> = Vec::new();
        for spec in &builder.routes {
            if let Some(h) = self.inner.loader.route_handler(&plugin_name, &spec.handler_tag) {
                routes.push((spec.clone(), h));
            }
        }

        {
            let mut contribs = self.inner.contribs.write();
            contribs.retain(|c| c.manifest.name != manifest.name);
            contribs.push(PluginContrib {
                manifest: manifest.clone(),
                skills_md: builder.skills_md.clone(),
                persona: builder.persona.clone(),
                context_lines: builder.context_lines.clone(),
                routes,
            });
        }
        // Drop the previous version's tools FIRST — including stale keys the
        // new version no longer registers — so no `Arc<dyn Tool>` outlives
        // the library that was retired during `loader.install_dir` above.
        self.inner.tools.uninstall_plugin(&plugin_name);
        for tool in builder.tools {
            self.inner.tools.install_owned(tool, &plugin_name);
        }
        self.inner.tools.attach_manager(self.clone());
        // Tools dispatch through the plugin's own ctx (real manifest +
        // reused pools), then the documented `on_load` lifecycle hook runs.
        self.inner.tools.set_plugin_ctx(&plugin_name, ctx);
        Ok(manifest.name)
    }

    /// Notify every loaded plugin that a new user registered in core identity.
    /// Plugins use this to provision per-user state — e.g. the Files plugin
    /// creates the user's classic home folders here.
    pub async fn notify_user_registered(&self, user_id: &str) {
        self.inner.loader.call_on_user_registered(user_id).await;
    }

    pub async fn uninstall(&self, name: &str) -> bool {
        self.inner.contribs.write().retain(|c| c.manifest.name != name);
        // Remove the plugin's tools before its library is retired, so a late
        // dispatch can never reach code from an uninstalled cdylib.
        self.inner.tools.uninstall_plugin(name);
        self.inner.loader.unload(name).await
    }

    /// Stop every process plugin (server exit or re-exec). Library plugins
    /// end with the server; processes would outlive an exec.
    pub async fn stop_processes(&self) {
        let names: Vec<String> = self.inner.loader.snapshot().into_iter().map(|m| m.name).collect();
        let stops = names
            .iter()
            .filter_map(|name| self.inner.loader.supervisor_for(name))
            .map(|supervisor| async move { supervisor.shutdown().await });
        futures::future::join_all(stops).await;
    }

    pub fn is_installed(&self, name: &str) -> bool {
        self.inner.loader.has(name)
    }

    /// Cached reference to the manager's pool — used by handlers that already
    /// operate on behalf of a user (`active_plugin_set` style helpers).
    pub fn pool(&self) -> &sqlx::SqlitePool {
        &self.inner.pool
    }
}

/// The plugin directories under `root`, sorted (directory order is
/// filesystem-defined; sorting keeps start-up deterministic). Backups,
/// hidden and staging directories are skipped.
fn plugin_dirs(root: &std::path::Path) -> Vec<PathBuf> {
    let Some(entries) = std::fs::read_dir(root).ok() else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|path| {
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            path.is_dir()
                && !name.ends_with(".bak")
                && !name.starts_with('.')
                && !name.starts_with("_staging")
                && path.join("plugin.toml").exists()
        })
        .collect();
    dirs.sort();
    dirs
}
