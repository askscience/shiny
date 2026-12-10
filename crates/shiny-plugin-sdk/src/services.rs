//! Core AI services exposed to plugins.
//!
//! These clients live in the SDK so both the binary and plugins link against
//! one canonical implementation; the binary constructs them once at startup
//! and hands clones (via `PluginCtx`) to each plugin's `register()`.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use serde::{Deserialize, Serialize};
use sqlx::sqlite::SqlitePoolOptions;
use sqlx::SqlitePool;
use crate::errors::AppError;
use crate::manifest::Manifest;

// ---------- PluginCtx --------------------------------------------------------

/// Snapshot of the live core config that's useful to plugins. Lives in the
/// SDK so plugin authors don't have to depend on the binary crate. Plugins
/// only read this — they don't reconfigure the running core.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfigSnapshot {
    pub server_host: String,
    pub server_port: u16,
    pub database_url: String,
    pub ollama_url: String,
    pub ollama_model: String,
    pub supertonic_url: String,
    pub supertonic_voice: String,
    pub web_dir: String,
    pub vosk_models_dir: String,
    pub auto_start_supertonic: bool,
    pub log_level: String,
    pub plugins_dir: String,
    /// Read-only directory holding the system plugin baseline. `None` when the
    /// deployment has no baseline (single-directory setups).
    #[serde(default)]
    pub system_plugins_dir: Option<String>,
    pub admin_token: Option<String>,
}

/// The handle a plugin receives at `on_load` and at every tool invocation.
/// Cheap to clone (every field is an `Arc` or shared-handle internally).
///
/// NOTE: nothing that binds to a runtime is shared across the dlopen
/// boundary. A `SqlitePool` carries live libsqlite3 objects (each side
/// links its own libsqlite3 — cross-free segfaults), and a pre-built
/// reqwest client captures the host's reactor (cross-reactor panics).
/// Every plugin therefore opens its OWN pool and HTTP clients, lazily,
/// on its own runtime — via the async accessors below.
#[derive(Clone)]
pub struct PluginCtx {
    pool: Arc<tokio::sync::OnceCell<SqlitePool>>,
    db: Arc<std::sync::OnceLock<crate::db::Db>>,
    ollama: Arc<tokio::sync::OnceCell<OllamaClient>>,
    search: Arc<tokio::sync::OnceCell<SearchService>>,
    supertonic: Arc<tokio::sync::OnceCell<SupertonicClient>>,
    pub config: ConfigSnapshot,
    pub manifest: Manifest,
}

impl PluginCtx {
    pub fn new(config: ConfigSnapshot, manifest: Manifest) -> Arc<Self> {
        Arc::new(Self {
            pool: Arc::new(tokio::sync::OnceCell::new()),
            db: Arc::new(std::sync::OnceLock::new()),
            ollama: Arc::new(tokio::sync::OnceCell::new()),
            search: Arc::new(tokio::sync::OnceCell::new()),
            supertonic: Arc::new(tokio::sync::OnceCell::new()),
            config,
            manifest,
        })
    }

    /// Clone with a different manifest (the host loader uses this to build
    /// the per-plugin ctx). All lazy cells start fresh, so each plugin
    /// opens its own connections on first use.
    pub fn with_manifest(&self, manifest: Manifest) -> Arc<Self> {
        Self::new(self.config.clone(), manifest)
    }

    /// The plugin's own SQLite pool — opened lazily on first use, inside the
    /// plugin's process and runtime. All DB work in plugin code must go
    /// through this accessor, never through a pool passed from the host.
    pub async fn pool(&self) -> &SqlitePool {
        self.pool
            .get_or_init(|| async {
                // Every plugin used to open sqlx's default ten connections
                // against the one SQLite file. One writer plus one reader is
                // enough for a plugin and keeps lock/memory pressure bounded.
                SqlitePoolOptions::new()
                    .max_connections(2)
                    .acquire_timeout(Duration::from_secs(5))
                    // Same rule as the host's pool and the synchronous
                    // `Db`: no fsync per commit on a write-ahead-log database.
                    .after_connect(|conn, _meta| {
                        Box::pin(async move {
                            let mode = sqlx::query_scalar::<_, String>("PRAGMA journal_mode")
                                .fetch_one(&mut *conn)
                                .await
                                .unwrap_or_default();
                            if mode.eq_ignore_ascii_case("wal") {
                                let _ = sqlx::query("PRAGMA synchronous=NORMAL").execute(&mut *conn).await;
                            }
                            Ok(())
                        })
                    })
                    .connect(&self.config.database_url)
                    .await
                    .expect("plugin failed to open SQLite database")
            })
            .await
    }

    /// The plugin's own **synchronous** SQLite connection (preferred over
    /// `pool()` — no async worker threads, so no `sqlite3_value_free` across
    /// threads). Opened lazily on first use; safe because `rt::bridge` runs all
    /// plugin code on one thread.
    pub fn db(&self) -> &crate::db::Db {
        self.db
            .get_or_init(|| {
                crate::db::Db::open(&self.config.database_url)
                    .expect("plugin failed to open SQLite database")
            })
    }

    /// Plugin-owned Ollama client, built from the config snapshot.
    pub async fn ollama(&self) -> &OllamaClient {
        self.ollama
            .get_or_init(|| async {
                OllamaClient::new(self.config.ollama_url.clone(), self.config.ollama_model.clone())
            })
            .await
    }

    /// Plugin-owned web search client.
    pub async fn search(&self) -> &SearchService {
        self.search
            .get_or_init(|| async { SearchService::new() })
            .await
    }

    /// Plugin-owned Supertonic TTS client, built from the config snapshot.
    pub async fn supertonic(&self) -> &SupertonicClient {
        self.supertonic
            .get_or_init(|| async {
                SupertonicClient::new(
                    self.config.supertonic_url.clone(),
                    self.config.supertonic_voice.clone(),
                )
            })
            .await
    }
}

// ---------- Ollama -----------------------------------------------------------

/// A reqwest client with a hard per-request timeout. A missing timeout lets a
/// slow or unreachable endpoint pin an async task forever; every SDK-owned
/// client is built through this helper.
fn timeout_client(timeout: Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

#[derive(Debug, Clone, Serialize)]
struct ChatMessage {
    role: String,
    content: String,
}

#[derive(Debug, Serialize)]
struct ChatRequest {
    model: String,
    messages: Vec<ChatMessage>,
    stream: bool,
    /// Ollama's reasoning switch: `true` asks a thinking model for its trace,
    /// `false` turns it off. Omitted entirely when `None`, which lets the
    /// model apply its own default.
    #[serde(skip_serializing_if = "Option::is_none")]
    think: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct ChatResponse {
    message: ChatMessageResponse,
}

#[derive(Debug, Deserialize)]
struct ChatMessageResponse {
    content: String,
    /// The reasoning trace a thinking model emits next to (not inside) the
    /// answer. Absent for every other model.
    #[serde(default)]
    thinking: Option<String>,
}

/// One chat reply: the answer plus the model's reasoning trace, when it
/// produced one.
#[derive(Debug, Clone)]
pub struct ChatOutcome {
    pub content: String,
    pub thinking: Option<String>,
}

/// Whether a model can emit a separate reasoning trace (`think`), read once
/// per model from Ollama's `/api/show`.
#[derive(Debug, Clone, Copy, Default)]
pub struct ThinkingSupport {
    pub supported: bool,
}

#[derive(Debug, Serialize)]
struct GenerateRequest {
    model: String,
    prompt: String,
    stream: bool,
}

#[derive(Debug, Deserialize)]
struct GenerateResponse {
    response: String,
}

#[derive(Clone)]
pub struct OllamaClient {
    client: reqwest::Client,
    base_url: String,
    model: String,
    /// Per-model thinking capability from `/api/show`, resolved once per model
    /// per process (the answer cannot change while Ollama is running).
    think_cache: Arc<tokio::sync::RwLock<HashMap<String, ThinkingSupport>>>,
}

impl OllamaClient {
    pub fn new(base_url: String, model: String) -> Self {
        Self {
            client: timeout_client(Duration::from_secs(120)),
            base_url,
            model,
            think_cache: Arc::new(tokio::sync::RwLock::new(HashMap::new())),
        }
    }

    pub async fn chat(
        &self,
        messages: Vec<(String, String)>,
        model: Option<&str>,
    ) -> Result<String, AppError> {
        Ok(self.chat_ex(messages, model, None).await?.content)
    }

    /// Chat with Ollama's `think` switch. `None` omits the field (the model's
    /// own default applies), `Some(false)` asks for no reasoning, and
    /// `Some(true)` asks for a trace — callers should gate `Some(true)` on
    /// [`Self::thinking_support`], since models without the capability may
    /// reject the request.
    pub async fn chat_ex(
        &self,
        messages: Vec<(String, String)>,
        model: Option<&str>,
        think: Option<bool>,
    ) -> Result<ChatOutcome, AppError> {
        let msgs: Vec<ChatMessage> = messages
            .into_iter()
            .map(|(role, content)| ChatMessage { role, content })
            .collect();

        let body = ChatRequest {
            model: self.resolve_model(model).to_string(),
            messages: msgs,
            stream: false,
            think,
        };

        let resp = self
            .client
            .post(format!("{}/api/chat", self.base_url))
            .json(&body)
            .send()
            .await
            .map_err(|e| self.map_request_error("chat", e))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let detail = resp.text().await.unwrap_or_default();
            return Err(AppError::Internal(format!(
                "Ollama chat failed ({}){}",
                status,
                if detail.is_empty() {
                    String::new()
                } else {
                    format!(": {}", detail.trim())
                }
            )));
        }

        let data: ChatResponse = resp.json().await.map_err(|e| {
            AppError::Internal(format!("Failed to parse Ollama response: {}", e))
        })?;

        Ok(ChatOutcome {
            content: data.message.content,
            thinking: data.message.thinking.filter(|t| !t.trim().is_empty()),
        })
    }

    /// Whether `model` supports thinking, from `/api/show` — cached per model.
    /// A failed probe reports "unsupported" and is not cached, so the next
    /// attempt retries.
    pub async fn thinking_support(&self, model: Option<&str>) -> ThinkingSupport {
        let key = self.resolve_model(model).to_string();
        if let Some(hit) = self.think_cache.read().await.get(&key).copied() {
            return hit;
        }
        match self.fetch_thinking_support(&key).await {
            Some(support) => {
                self.think_cache.write().await.insert(key, support);
                support
            }
            None => ThinkingSupport::default(),
        }
    }

    async fn fetch_thinking_support(&self, model: &str) -> Option<ThinkingSupport> {
        #[derive(Deserialize)]
        struct ShowResponse {
            /// Newer Ollama: `{ "values": [...], "default": ... }`. Values can
            /// be booleans (`true`/`false`) or model-defined level strings;
            /// `[false]` means the model cannot think.
            #[serde(default)]
            thinking: Option<ShowThinking>,
            /// Older Ollama: capability tags (e.g. "thinking").
            #[serde(default)]
            capabilities: Vec<String>,
        }
        #[derive(Deserialize)]
        struct ShowThinking {
            #[serde(default)]
            values: Vec<serde_json::Value>,
        }

        let resp = self
            .client
            .post(format!("{}/api/show", self.base_url))
            .json(&serde_json::json!({ "model": model }))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let data: ShowResponse = resp.json().await.ok()?;

        let supported = match &data.thinking {
            Some(t) => {
                !t.values.is_empty()
                    && !(t.values.len() == 1
                        && t.values[0] == serde_json::Value::Bool(false))
            }
            None => data.capabilities.iter().any(|c| c == "thinking"),
        };
        Some(ThinkingSupport { supported })
    }

    pub async fn generate(
        &self,
        prompt: &str,
        system: Option<&str>,
        model: Option<&str>,
    ) -> Result<String, AppError> {
        let full_prompt = match system {
            Some(sys) => format!("{}\n\n{}", sys, prompt),
            None => prompt.to_string(),
        };

        let body = GenerateRequest {
            model: self.resolve_model(model).to_string(),
            prompt: full_prompt,
            stream: false,
        };

        let resp = self
            .client
            .post(format!("{}/api/generate", self.base_url))
            .json(&body)
            .send()
            .await
            .map_err(|e| self.map_request_error("generate", e))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let detail = resp.text().await.unwrap_or_default();
            return Err(AppError::Internal(format!(
                "Ollama generate failed ({}){}",
                status,
                if detail.is_empty() {
                    String::new()
                } else {
                    format!(": {}", detail.trim())
                }
            )));
        }

        let data: GenerateResponse = resp.json().await.map_err(|e| {
            AppError::Internal(format!("Failed to parse Ollama generate response: {}", e))
        })?;

        Ok(data.response)
    }

    fn map_request_error(&self, op: &str, err: reqwest::Error) -> AppError {
        if err.is_connect() {
            AppError::Internal(format!(
                "AI unavailable — cannot reach Ollama at {} for {}. Start Ollama or set OLLAMA_URL.",
                self.base_url, op
            ))
        } else if err.is_timeout() {
            AppError::Internal(format!(
                "AI request timed out during {}. Try again or use a smaller model.",
                op
            ))
        } else {
            AppError::Http(err)
        }
    }

    pub fn default_model(&self) -> &str {
        &self.model
    }

    fn resolve_model<'a>(&'a self, override_model: Option<&'a str>) -> &'a str {
        override_model
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .unwrap_or(&self.model)
    }

    pub async fn list_models(&self) -> Result<Vec<String>, AppError> {
        let resp = self
            .client
            .get(format!("{}/api/tags", self.base_url))
            .send()
            .await
            .map_err(|e| self.map_request_error("list models", e))?;

        if !resp.status().is_success() {
            return Err(AppError::Internal(format!(
                "Ollama list models failed ({})",
                resp.status()
            )));
        }

        #[derive(Deserialize)]
        struct TagsResponse {
            models: Vec<TagModel>,
        }

        #[derive(Deserialize)]
        struct TagModel {
            name: String,
        }

        let data: TagsResponse = resp.json().await.map_err(|e| {
            AppError::Internal(format!("Failed to parse Ollama models: {}", e))
        })?;

        let mut names: Vec<String> = data.models.into_iter().map(|m| m.name).collect();
        names.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
        Ok(names)
    }

    pub async fn is_available(&self) -> bool {
        self.client
            .get(format!("{}/api/tags", self.base_url))
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false)
    }
}

#[derive(Debug, Clone)]
pub struct SearchService {
    client: reqwest::Client,
}

impl SearchService {
    pub fn new() -> Self {
        Self {
            client: reqwest::Client::builder()
                .user_agent("Shiny/0.1 (shiny)")
                .timeout(Duration::from_secs(20))
                .build()
                .unwrap(),
        }
    }

    pub async fn search(&self, query: &str) -> Result<Vec<SearchResult>, AppError> {
        let url = format!(
            "https://api.duckduckgo.com/?q={}&format=json&no_html=1&skip_disambig=1{}",
            urlencode_form(query),
            safe_search_param()
        );

        let resp = self.client.get(&url).send().await?;

        if !resp.status().is_success() {
            return Err(AppError::Internal(format!(
                "Search API error: {}",
                resp.status()
            )));
        }

        let data: DuckDuckGoResponse = resp.json().await.map_err(|e| {
            AppError::Internal(format!("Failed to parse search response: {}", e))
        })?;

        let mut results = Vec::new();

        if !data.AbstractText.is_empty() && row_within_bounds(&data.AbstractSource, &data.AbstractText) {
            results.push(SearchResult {
                title: clean_text(&data.AbstractSource),
                snippet: clean_text(&data.AbstractText),
            });
        }

        for topic in &data.RelatedTopics {
            if let Some(text) = &topic.Text {
                let title_part = text.split(" - ").next().unwrap_or("");
                if row_within_bounds(title_part, text) {
                    results.push(SearchResult {
                        title: clean_text(title_part),
                        snippet: clean_text(text),
                    });
                }
            }
            if let Some(subtopics) = &topic.Topics {
                for sub in subtopics {
                    if let Some(text) = &sub.Text {
                        let title_part = text.split(" - ").next().unwrap_or("");
                        if row_within_bounds(title_part, text) {
                            results.push(SearchResult {
                                title: clean_text(title_part),
                                snippet: clean_text(text),
                            });
                        }
                    }
                }
            }
        }

        if results.is_empty() {
            results.push(SearchResult {
                title: "No results".into(),
                snippet: format!("No information found for: {}", query),
            });
        }

        Ok(results)
    }

    pub async fn search_html(&self, query: &str, max: usize) -> Result<Vec<SearchResult>, AppError> {
        let url = format!(
            "https://html.duckduckgo.com/html/?q={}{}",
            urlencode_form(query),
            safe_search_param()
        );

        let resp = self
            .client
            .get(&url)
            .header("Accept", "text/html")
            .send()
            .await?;

        if !resp.status().is_success() {
            return Err(AppError::Internal(format!(
                "HTML search error: {}",
                resp.status()
            )));
        }

        let html = resp.text().await.map_err(AppError::Http)?;
        Ok(parse_ddg_html(&html, max))
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchResult {
    pub title: String,
    pub snippet: String,
}

#[derive(Debug, Deserialize)]
#[allow(non_snake_case)]
struct DuckDuckGoResponse {
    AbstractText: String,
    AbstractSource: String,
    RelatedTopics: Vec<RelatedTopic>,
}

#[derive(Debug, Deserialize)]
// Field names mirror DuckDuckGo's PascalCase JSON exactly — do NOT rename
// them (serde relies on the exact casing).
#[allow(non_snake_case)]
struct RelatedTopic {
    Text: Option<String>,
    Topics: Option<Vec<RelatedTopic>>,
}

/// Percent-encode a URI component, encoding the **UTF-8 bytes** of every
/// character (non-ASCII must not be truncated to its low byte). Spaces
/// become `%20`. Shared by core and plugins so every HTTP client encodes
/// queries identically.
pub fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Form-style variant used for `application/x-www-form-urlencoded` query
/// values (spaces become `+`).
fn urlencode_form(s: &str) -> String {
    percent_encode(s).replace("%20", "+")
}

fn decode_html_entities(s: &str) -> String {
    let mut out = s
        .replace("\\&#x27;", "'")
        .replace("\\&#39;", "'")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ");

    out = decode_numeric_entities(&out);
    collapse_ws(&out)
}

pub fn clean_text(s: &str) -> String {
    let stripped = strip_html_tags(s);
    decode_html_entities(&stripped)
}

fn decode_numeric_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '&' && i + 3 < chars.len() && chars[i + 1] == '#' {
            if chars[i + 2] == 'x' || chars[i + 2] == 'X' {
                if let Some(end) = (i + 3..chars.len()).find(|&j| chars[j] == ';') {
                    let hex: String = chars[i + 3..end].iter().collect();
                    if let Ok(code) = u32::from_str_radix(&hex, 16) {
                        if let Some(ch) = char::from_u32(code) {
                            out.push(ch);
                            i = end + 1;
                            continue;
                        }
                    }
                }
            } else if let Some(end) = (i + 2..chars.len()).find(|&j| chars[j] == ';') {
                let num: String = chars[i + 2..end].iter().collect();
                if let Ok(code) = num.parse::<u32>() {
                    if let Some(ch) = char::from_u32(code) {
                        out.push(ch);
                        i = end + 1;
                        continue;
                    }
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn strip_html_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for c in s.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    decode_html_entities(out.trim())
}

fn parse_ddg_html(html: &str, max: usize) -> Vec<SearchResult> {
    let mut results = Vec::new();
    let mut rest = html;

    while results.len() < max {
        let Some(marker) = rest.find("class=\"result__a\"") else {
            break;
        };
        rest = &rest[marker..];
        let Some(gt) = rest.find('>') else { break };
        let after_gt = &rest[gt + 1..];
        let Some(end) = after_gt.find("</a>") else { break };
        let title = clean_text(&after_gt[..end]);

        rest = &after_gt[end..];
        let snippet = if let Some(sn_marker) = rest.find("class=\"result__snippet\"") {
            let sn = &rest[sn_marker..];
            if let Some(gt) = sn.find('>') {
                let sn_text = &sn[gt + 1..];
                if let Some(end) = sn_text.find("</a>") {
                    clean_text(&sn_text[..end])
                } else {
                    String::new()
                }
            } else {
                String::new()
            }
        } else {
            String::new()
        };

        if title.is_empty() {
            continue;
        }
        if !row_within_bounds(&title, &snippet) {
            continue;
        }
        let row = SearchResult {
            title,
            snippet,
        };
        if is_junk_html_row(&row) || is_aggregator_row(&row) {
            continue;
        }
        results.push(row);
    }

    results
}

fn row_within_bounds(title: &str, snippet: &str) -> bool {
    title.len() + snippet.len() <= 4000
}

pub fn is_junk_search_row(r: &SearchResult) -> bool {
    let title = r.title.trim().to_lowercase();
    let snippet = r.snippet.trim().to_lowercase();
    title.contains("no result")
        || snippet.contains("no information found")
        || title.is_empty()
        || title == "duckduckgo"
}

pub fn is_aggregator_row(r: &SearchResult) -> bool {
    let blob = format!("{} {}", r.title, r.snippet).to_lowercase();
    const MARKERS: &[&str] = &[
        "buy ticket",
        "book ticket",
        "book now",
        "book your",
        "vakantie",
        "boek ",
        "tickets for",
        "ticketmaster",
        "viator",
        "getyourguide",
        "tripadvisor",
        "shows on in",
        "concert tickets",
    ];
    MARKERS.iter().any(|m| blob.contains(m))
}

fn is_junk_html_row(r: &SearchResult) -> bool {
    is_junk_search_row(r)
}

pub fn text_chunks(text: &str, max_chars: usize) -> Vec<String> {
    let t = text.trim();
    if t.is_empty() {
        return vec![];
    }
    if t.chars().count() <= max_chars {
        return vec![t.to_string()];
    }

    let mut chunks = Vec::new();
    let mut start = 0usize;
    let char_indices: Vec<(usize, char)> = t.char_indices().collect();
    let total = char_indices.len();

    while start < total {
        let end = (start + max_chars).min(total);
        let byte_start = char_indices[start].0;
        let byte_end = if end >= total {
            t.len()
        } else {
            char_indices[end].0
        };
        let piece = t[byte_start..byte_end].trim();
        if !piece.is_empty() {
            chunks.push(piece.to_string());
        }
        start = end;
    }

    chunks
}

// ---------- Supertonic TTS ---------------------------------------------------

/// The model the bundled sidecar serves (`voice/start_supertonic.sh` passes the
/// GGUF-less Supertonic build straight to `supertonic serve`). The sidecar
/// refuses a request that names a different model with a 400, so this has to
/// match what the launcher started.
const SUPERTONIC_MODEL: &str = "supertonic-3";

#[derive(Clone)]
pub struct SupertonicClient {
    client: reqwest::Client,
    base_url: String,
    default_voice: String,
}

impl SupertonicClient {
    pub fn new(base_url: String, default_voice: String) -> Self {
        Self {
            client: timeout_client(Duration::from_secs(30)),
            base_url,
            default_voice,
        }
    }

    pub async fn is_available(&self) -> bool {
        self.client
            .get(format!("{}/docs", self.base_url))
            .send()
            .await
            .map(|r| r.status().is_success() || r.status().as_u16() == 404)
            .unwrap_or(false)
            || self
                .client
                .get(&self.base_url)
                .send()
                .await
                .map(|r| r.status().is_success())
                .unwrap_or(false)
    }

    pub async fn synthesize(
        &self,
        text: &str,
        lang: &str,
        voice: Option<&str>,
        speed: Option<f32>,
    ) -> Result<Vec<u8>, AppError> {
        // An empty voice is not "no preference" to the sidecar — it is an
        // unknown voice, and it answers 400 for the whole request. Treat it as
        // absent so a stray `voice: ""` costs a default read, not the reply.
        let voice = voice
            .filter(|v| !v.trim().is_empty())
            .unwrap_or(&self.default_voice);
        let speed = speed.unwrap_or(1.0).clamp(0.7, 2.0);
        let body = serde_json::json!({
            "model": SUPERTONIC_MODEL,
            "input": text,
            "voice": voice,
            "response_format": "wav",
            "lang": lang,
            "speed": speed,
        });

        let resp = self
            .client
            .post(format!("{}/v1/audio/speech", self.base_url))
            .json(&body)
            .send()
            .await?;

        if !resp.status().is_success() {
            let status = resp.status();
            let err = resp.text().await.unwrap_or_default();
            // The browser turns this into one flat toast ("Voice playback
            // unavailable"), so the sidecar's own explanation — an unknown
            // voice, an unsupported lang, a model that is not the one it was
            // started with — would otherwise be lost for good. Every 400 from
            // this route is one of those, and all of them are fixable.
            tracing::warn!(
                "Supertonic TTS failed ({status}): {err} \
                 [model={SUPERTONIC_MODEL}, voice={voice}, lang={lang}, speed={speed}]"
            );
            return Err(AppError::Internal(format!(
                "Supertonic TTS error {}: {}",
                status, err
            )));
        }

        let bytes = resp.bytes().await?.to_vec();
        Ok(bytes)
    }
}

static SAFE_SEARCH: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Strict safe search for every web search this process makes (a child's
/// account: family settings).
pub fn set_safe_search(on: bool) {
    SAFE_SEARCH.store(on, std::sync::atomic::Ordering::Relaxed);
}

static FAMILY_CHILD: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The host runs on a child's account (family settings). Turns on strict
/// safe search too. Set by the host at the handshake.
pub fn set_family_child(on: bool) {
    FAMILY_CHILD.store(on, std::sync::atomic::Ordering::Relaxed);
    set_safe_search(on);
}

/// Is this a child's account? Plugins hide explicit content (videos,
/// podcasts, radio stations, songs marked explicit) when it is.
pub fn is_family_child() -> bool {
    FAMILY_CHILD.load(std::sync::atomic::Ordering::Relaxed)
}

fn safe_search_param() -> &'static str {
    if SAFE_SEARCH.load(std::sync::atomic::Ordering::Relaxed) { "&kp=1" } else { "" }
}
