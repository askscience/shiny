//! Reader agent tools: everything the window does, for the assistant. Each
//! tool goes through the same store, library and text code as the routes.
//! Text returned to the model stays English.

use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest, UiText};

use crate::book::{Format, Loaded};
use crate::store::{self, BookRow, ListQuery};
use crate::{discover, library, paths, reading};

/// Default and largest amount of text `reader_read` returns.
const READ_DEFAULT: usize = 12_000;
const READ_MAX: usize = 40_000;

pub fn all() -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(ReaderLibrary),
        Arc::new(ReaderOpen),
        Arc::new(ReaderRead),
        Arc::new(ReaderSearch),
        Arc::new(ReaderHighlights),
        Arc::new(ReaderBookmarks),
        Arc::new(ReaderSettings),
        Arc::new(ReaderFinished),
        Arc::new(ReaderRemove),
        Arc::new(ReaderDiscover),
        Arc::new(ReaderDownload),
        Arc::new(ReaderCatalogs),
        Arc::new(ReaderReadAloud),
        Arc::new(ReaderArxiv),
    ]
}

/* ── Helpers ──────────────────────────────────────────────── */

fn first_str(p: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| p.param_str(k)).filter(|s| !s.trim().is_empty())
}

fn ui(key: &str, text: &str) -> Option<UiText> {
    Some(UiText::keyed(key, text))
}

fn home(req: &ToolRequest<'_>) -> std::path::PathBuf {
    paths::home_for(req.user_id, req.os_home)
}

/// The book a call names (`book`/`book_id`/`title`), else the one being read.
async fn target(ctx: &PluginCtx, req: &ToolRequest<'_>) -> Result<BookRow, AppError> {
    let db = ctx.db();
    if let Some(path) = first_str(req.params, &["path", "file"]) {
        let p = paths::resolve(&home(req), &path).map_err(AppError::BadRequest)?;
        return library::index_file(db, req.user_id, &p).await;
    }
    if let Some(key) = first_str(req.params, &["book_id", "book", "title", "id", "name"]) {
        if library::scan_due(req.user_id) {
            let _ = library::scan(db, req.user_id, &home(req)).await;
        }
        return store::resolve(db, req.user_id, &key);
    }
    store::current(db, req.user_id)?
        .ok_or_else(|| AppError::BadRequest("no book is open: name one (book) or call reader_library first".into()))
}

fn brief(b: &BookRow) -> Value {
    json!({
        "book_id": b.id,
        "title": b.title,
        "authors": b.authors,
        "series": if b.series.is_empty() { Value::Null } else { json!(b.series) },
        "series_index": b.series_index,
        "format": b.format,
        "progress_percent": (b.progress * 100.0).round(),
        "finished": b.finished,
        "location": b.location(),
        "last_opened": b.opened_at,
    })
}

fn title_of(d: &Value) -> String {
    d.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("the book").to_string()
}

fn not_pdf(b: &BookRow) -> Result<(), AppError> {
    if b.format == "pdf" && crate::reflow::cached_package(Path::new(&b.path)).is_none() {
        return Err(AppError::BadRequest(format!(
            "\"{}\" is a PDF that has not been reflowed: call reader_open with reflow: true to read it as text in the Reader (or use the PDF app)",
            b.title
        )));
    }
    Ok(())
}

/// A chapter named by a 1-based number or (part of) its title.
fn chapter_param(l: &Loaded, p: &Value, keys: &[&str]) -> Option<usize> {
    for k in keys {
        if let Some(v) = p.get(*k) {
            if let Some(n) = v.as_u64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())) {
                return Some((n.max(1) as usize - 1).min(l.book.chapters.len().saturating_sub(1)));
            }
            if let Some(s) = v.as_str() {
                let s = s.trim().to_lowercase();
                if s.is_empty() {
                    continue;
                }
                if let Some(e) = l.book.toc.iter().find(|e| e.title.to_lowercase().contains(&s)) {
                    return Some(e.chapter);
                }
                if let Some(i) = l.book.chapters.iter().position(|c| c.title.to_lowercase().contains(&s)) {
                    return Some(i);
                }
            }
        }
    }
    None
}

/* ── reader_library ───────────────────────────────────────── */

pub struct ReaderLibrary;

#[async_trait]
impl Tool for ReaderLibrary {
    fn name(&self) -> &str { "reader_library" }
    fn aliases(&self) -> &[&str] { &["reader_books", "list_books", "my_books", "ebook_library"] }
    fn step_label(&self) -> &str { "Looking at your books…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.library", "Looking at your books…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_library` — List or search the user's e-books (EPUB, TXT, MD, CBZ comics, PDFs found in ~/Books). params: `{ query?: string, sort?: \"recent\"|\"title\"|\"author\"|\"added\"|\"progress\", filter?: \"all\"|\"reading\"|\"unread\"|\"finished\", limit?: number, rescan?: boolean }`. Returns `books` (each `book_id`, `title`, `authors`, `series`, `progress_percent`, `last_opened`) and `current` (the book being read).")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        format!("Found {} books", d.get("count").and_then(|v| v.as_u64()).unwrap_or(0))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let db = ctx.db();
        if p.param_bool("rescan").unwrap_or(false) || library::scan_due(req.user_id) {
            library::scan(db, req.user_id, &home(&req)).await?;
        }
        let limit = p.param_u32("limit").unwrap_or(50).clamp(1, 500) as usize;
        let rows = store::list(
            db,
            req.user_id,
            &ListQuery { q: first_str(p, &["query", "q", "search", "text"]), sort: p.param_str("sort"), filter: p.param_str("filter"), limit: Some(limit) },
        )?;
        let books: Vec<Value> = rows.iter().map(brief).collect();
        let current = store::current(db, req.user_id)?.map(|b| brief(&b));
        Ok(ActionOutcome::ok("reader_library", json!({ "books": books, "count": books.len(), "current": current })))
    }
}

/* ── reader_open ──────────────────────────────────────────── */

pub struct ReaderOpen;

#[async_trait]
impl Tool for ReaderOpen {
    fn name(&self) -> &str { "reader_open" }
    fn aliases(&self) -> &[&str] { &["open_book", "read_book", "reader_goto", "book_open"] }
    fn step_label(&self) -> &str { "Opening the book…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.open", "Opening the book…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_open` — Open a book in the Reader window, optionally at a place. A PDF opens in the PDF app unless `reflow: true`: then it is converted once (headings, paragraphs, pictures; maths and complex layouts may come out imperfectly) and read in the Reader like an e-book, with reader_read, highlights and read aloud. params: `{ book?: string (book_id or title; default the book being read), path?: string (a file in the home, e.g. \"Downloads/x.epub\"), reflow?: boolean (PDFs), chapter?: number (1-based) or string (chapter title), percent?: number (0-100 of the whole book), query?: string (jump to the first match of this text), location?: \"chapter:offset\" }`. Returns the book and where it opened.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Opened \"{}\"", title_of(d)) }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let db = ctx.db();
        let mut b = target(ctx, &req).await?;
        if b.format == "pdf" {
            let reflowed = crate::reflow::cached_package(Path::new(&b.path)).is_some();
            // Default: the PDF app, unless the PDF was already reflowed.
            let wants_reflow = p.param_bool("reflow").unwrap_or(reflowed);
            if wants_reflow && !reflowed {
                crate::reflow::convert_async(std::path::PathBuf::from(&b.path), &|_, _| {}).await.map_err(AppError::BadRequest)?;
                b = library::refresh_file(db, req.user_id, Path::new(&b.path)).await?;
            } else if !wants_reflow {
                let rel = paths::home_relative(&home(&req), Path::new(&b.path));
                return Ok(ActionOutcome::ok("reader_open", json!({
                    "book_id": b.id, "title": b.title, "format": "pdf", "reflowed": false,
                    "note": "This is a PDF: it opens in the PDF app (when installed; otherwise the Reader offers to reflow it). Call again with reflow: true to read it as text in the Reader.",
                    "open_file": rel.map(|r| json!({ "plugin": "pdf", "path": r, "name": b.file_name() })),
                })));
            }
        }
        let l = library::load_with_texts(db, req.user_id, &b).await?;
        let texts = l.texts(&b.id);
        let mut chapter = b.pos_chapter.max(0) as usize;
        let mut offset = b.pos_offset.max(0) as usize;
        let mut moved = false;
        if let Some(loc) = p.param_str("location") {
            if let Some((c, o)) = loc.split_once(':') {
                chapter = c.trim().parse().unwrap_or(chapter);
                offset = o.trim().parse().unwrap_or(0);
                moved = true;
            }
        }
        if let Some(c) = chapter_param(&l, p, &["chapter", "chapter_title"]) {
            chapter = c;
            offset = 0;
            moved = true;
            // A TOC entry inside the chapter: start at its heading.
            if let Some(title) = p.get("chapter").and_then(|v| v.as_str()) {
                if title.trim().parse::<u64>().is_err() {
                    if let Some((_, s, _)) = reading::find_quote(&l, &b.id, title, Some(c)).filter(|(ci, _, _)| *ci == c) {
                        offset = s;
                    }
                }
            }
        }
        if let Some(pct) = p.param_f64("percent") {
            let (c, f) = l.locate(&b.id, (pct / 100.0).clamp(0.0, 1.0));
            chapter = c;
            offset = (texts.get(c).map(|t| t.len).unwrap_or(0) as f64 * f) as usize;
            moved = true;
        }
        if let Some(q) = first_str(p, &["query", "text", "quote"]) {
            let hit = reading::search(&l, &b.id, &q, 1);
            let h = hit.first().ok_or_else(|| AppError::NotFound(format!("\"{q}\" is not in \"{}\"", b.title)))?;
            chapter = h["chapter"].as_u64().unwrap_or(0) as usize;
            offset = h["offset"].as_u64().unwrap_or(0) as usize;
            moved = true;
        }
        chapter = chapter.min(l.book.chapters.len().saturating_sub(1));
        let len = texts.get(chapter).map(|t| t.len).unwrap_or(0);
        offset = offset.min(len);
        let fraction = if len == 0 { 0.0 } else { offset as f64 / len as f64 };
        let b = if moved {
            let progress = l.progress(&b.id, chapter, fraction);
            store::set_position(db, req.user_id, &b.id, &store::Position { chapter: chapter as i64, offset: offset as i64, fraction, progress })?
        } else {
            store::touch(db, req.user_id, &b.id)?;
            b
        };
        let mut v = brief(&b);
        v["chapter"] = json!(chapter);
        v["chapter_number"] = json!(chapter + 1);
        v["chapter_title"] = json!(l.book.chapters.get(chapter).map(|c| c.title.clone()).unwrap_or_default());
        v["chapters"] = json!(l.book.chapters.len());
        v["offset"] = json!(offset);
        v["here"] = json!(texts.get(chapter).map(|t| reading::excerpt_at(t, offset, 160)).unwrap_or_default());
        if l.book.is_reflowed() {
            v["reflowed"] = json!(true);
            v["note"] = json!("Reflowed from a PDF: maths and complex layouts may be imperfect; the original PDF stays available.");
            if let Some((done, total)) = crate::reflow::partial(Path::new(&b.path)) {
                v["reflow_pages"] = json!({ "done": done, "total": total });
                v["note"] = json!(format!("Reflowed from a PDF, only the first {done} of {total} pages (the limit): maths and complex layouts may be imperfect; the original PDF has the rest."));
            }
        }
        Ok(ActionOutcome::ok("reader_open", v))
    }
}

/* ── reader_read ──────────────────────────────────────────── */

pub struct ReaderRead;

#[async_trait]
impl Tool for ReaderRead {
    fn name(&self) -> &str { "reader_read" }
    fn aliases(&self) -> &[&str] { &["reader_text", "read_chapter", "book_text", "reader_chapter"] }
    fn step_label(&self) -> &str { "Reading the book…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.read", "Reading the book…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_read` — Get the text of a book so you can summarise, explain or answer about it. params: `{ book?: string (default the book the user is reading), chapter?: number (1-based) or string (title; default the chapter the user is on), to_chapter?: number (a range), part?: \"chapter\"|\"read_so_far\"|\"from_position\" (default chapter; read_so_far stops where the user is, no spoilers), max_chars?: number (default 12000, max 40000), start?: number (continue from `next_start`) }`. Returns `text`, `chapter_title`, `position_percent_in_chapter`, `truncated`, `next_start`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        let ch = d.get("chapter_title").and_then(|v| v.as_str()).unwrap_or("");
        if ch.is_empty() { format!("Read \"{}\"", title_of(d)) } else { format!("Read \"{ch}\" of \"{}\"", title_of(d)) }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let b = target(ctx, &req).await?;
        not_pdf(&b)?;
        let l = library::load_with_texts(ctx.db(), req.user_id, &b).await?;
        if l.book.format == Format::Cbz {
            return Err(AppError::BadRequest(format!("\"{}\" is a comic (pictures only): there is no text to read", b.title)));
        }
        let texts = l.texts(&b.id);
        let n = l.book.chapters.len();
        let cur = (b.pos_chapter.max(0) as usize).min(n.saturating_sub(1));
        let explicit = chapter_param(&l, p, &["chapter", "chapter_title", "from_chapter"]);
        let first = explicit.unwrap_or(cur);
        let last = chapter_param(&l, p, &["to_chapter", "until_chapter"]).unwrap_or(first).max(first).min(n.saturating_sub(1));
        let part = p.param_str("part").unwrap_or_else(|| "chapter".into());
        let max = p.param_u32("max_chars").map(|v| v as usize).unwrap_or(READ_DEFAULT).clamp(500, READ_MAX);
        let mut full = String::new();
        for (ci, t) in texts.iter().enumerate().take(last + 1).skip(first) {
            let body = if ci == cur && part == "from_position" {
                reading::readable_from(t, b.pos_offset.max(0) as usize)
            } else if ci == cur && part == "read_so_far" {
                let all = t.readable.clone();
                let rest = reading::readable_from(t, b.pos_offset.max(0) as usize);
                let keep = all.len().saturating_sub(rest.len());
                // Include the page the user is on.
                let extra: usize = rest.char_indices().nth(1500).map(|(i, _)| i).unwrap_or(rest.len());
                all[..(keep + extra).min(all.len())].to_string()
            } else {
                t.readable.clone()
            };
            if last > first {
                full.push_str(&format!("## {}\n\n", l.book.chapters[ci].title));
            }
            full.push_str(&body);
            full.push_str("\n\n");
        }
        let start = p.param_u32("start").unwrap_or(0) as usize;
        let chars: Vec<char> = full.chars().collect();
        let start = start.min(chars.len());
        let end = (start + max).min(chars.len());
        let text: String = chars[start..end].iter().collect();
        let truncated = end < chars.len();
        let in_ch = texts.get(cur).map(|t| if t.len == 0 { 0.0 } else { b.pos_offset as f64 / t.len as f64 }).unwrap_or(0.0);
        Ok(ActionOutcome::ok(
            "reader_read",
            json!({
                "book_id": b.id,
                "title": b.title,
                "authors": b.authors,
                "chapter": first + 1,
                "to_chapter": last + 1,
                "chapters": n,
                "chapter_title": l.book.chapters[first].title,
                "is_current_chapter": first <= cur && cur <= last,
                "user_chapter": cur + 1,
                "position_percent_in_chapter": (in_ch.clamp(0.0, 1.0) * 100.0).round(),
                "book_progress_percent": (b.progress * 100.0).round(),
                "part": part,
                "text": text.trim(),
                "truncated": truncated,
                "next_start": if truncated { json!(end) } else { Value::Null },
                "total_chars": chars.len(),
            }),
        ))
    }
}

/* ── reader_search ────────────────────────────────────────── */

pub struct ReaderSearch;

#[async_trait]
impl Tool for ReaderSearch {
    fn name(&self) -> &str { "reader_search" }
    fn aliases(&self) -> &[&str] { &["search_book", "book_search", "find_in_book"] }
    fn step_label(&self) -> &str { "Searching the book…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.search", "Searching the book…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_search` — Find words inside a book (case and accents ignored). params: `{ query: string, book?: string (default the book being read), limit?: number (default 20) }`. Returns `hits` with `chapter` (0-based), `chapter_title`, `location`, and the passage (`before`, `match`, `after`). Open one with `reader_open` + `location`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        format!("Found {} matches", d.get("count").and_then(|v| v.as_u64()).unwrap_or(0))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let q = first_str(req.params, &["query", "q", "text"]).ok_or_else(|| AppError::BadRequest("query required".into()))?;
        let b = target(ctx, &req).await?;
        not_pdf(&b)?;
        let l = library::load_with_texts(ctx.db(), req.user_id, &b).await?;
        let limit = req.params.param_u32("limit").unwrap_or(20).clamp(1, 200) as usize;
        let hits = reading::search(&l, &b.id, &q, limit);
        Ok(ActionOutcome::ok("reader_search", json!({ "book_id": b.id, "title": b.title, "query": q, "hits": hits, "count": hits.len() })))
    }
}

/* ── reader_highlights ────────────────────────────────────── */

pub struct ReaderHighlights;

#[async_trait]
impl Tool for ReaderHighlights {
    fn name(&self) -> &str { "reader_highlights" }
    fn aliases(&self) -> &[&str] { &["book_highlights", "reader_notes", "reader_highlight"] }
    fn step_label(&self) -> &str { "Looking at your highlights…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.highlights", "Looking at your highlights…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_highlights` — The user's highlights and notes in books. params: `{ action?: \"list\"|\"add\"|\"note\"|\"delete\"|\"export\", book?: string (default the book being read), all_books?: boolean (list across every book), quote?: string (add: exact text from the book to highlight), note?: string, color?: \"yellow\"|\"green\"|\"blue\"|\"pink\"|\"purple\", highlight_id?: string (note/delete), save?: boolean (export: also save a .md in ~/Documents) }`. `export` returns the markdown (and `path` when saved).")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        match d.get("action").and_then(|v| v.as_str()).unwrap_or("list") {
            "add" => "Added a highlight".into(),
            "note" => "Updated the highlight".into(),
            "delete" => "Deleted the highlight".into(),
            "export" => format!("Exported the highlights of \"{}\"", title_of(d)),
            _ => format!("Found {} highlights", d.get("count").and_then(|v| v.as_u64()).unwrap_or(0)),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let db = ctx.db();
        let action = p.param_str("action").unwrap_or_else(|| "list".into());
        match action.as_str() {
            "note" | "update" | "delete" | "remove" => {
                let id = first_str(p, &["highlight_id", "id"]).ok_or_else(|| AppError::BadRequest("highlight_id required (from action list)".into()))?;
                let cur = store::get_highlight(db, req.user_id, &id)?.ok_or_else(|| AppError::NotFound("highlight not found".into()))?;
                let book_id = cur["book_id"].as_str().unwrap_or("").to_string();
                if action == "delete" || action == "remove" {
                    store::delete_highlight(db, req.user_id, &id)?;
                    return Ok(ActionOutcome::ok("reader_highlights", json!({ "action": "delete", "book_id": book_id, "highlight_id": id, "deleted": true })));
                }
                let h = store::update_highlight(db, req.user_id, &id, p.param_str("note").as_deref(), p.param_str("color").as_deref())?;
                return Ok(ActionOutcome::ok("reader_highlights", json!({ "action": "note", "book_id": book_id, "highlight": h })));
            }
            _ => {}
        }
        if action == "list" && p.param_bool("all_books").unwrap_or(false) {
            let all = store::highlights(db, req.user_id, None)?;
            let titles: std::collections::HashMap<String, String> = store::all_rows(db, req.user_id)?.into_iter().map(|b| (b.id, b.title)).collect();
            let list: Vec<Value> = all
                .into_iter()
                .take(200)
                .map(|mut h| {
                    let t = titles.get(h["book_id"].as_str().unwrap_or("")).cloned().unwrap_or_default();
                    h["book_title"] = json!(t);
                    h
                })
                .collect();
            return Ok(ActionOutcome::ok("reader_highlights", json!({ "action": "list", "highlights": list, "count": list.len() })));
        }
        let b = target(ctx, &req).await?;
        not_pdf(&b)?;
        match action.as_str() {
            "add" | "create" => {
                let quote = first_str(p, &["quote", "text"]).ok_or_else(|| AppError::BadRequest("quote required: the exact text to highlight".into()))?;
                let l = library::load_with_texts(db, req.user_id, &b).await?;
                let (chapter, start, end) = reading::find_quote(&l, &b.id, &quote, Some(b.pos_chapter.max(0) as usize))
                    .ok_or_else(|| AppError::NotFound(format!("that text is not in \"{}\"; quote it exactly", b.title)))?;
                let exact: String = l.texts(&b.id)[chapter].flat.chars().skip(start).take(end - start).collect();
                let h = store::add_highlight(
                    db,
                    req.user_id,
                    &b.id,
                    &store::NewHighlight {
                        chapter: chapter as i64,
                        start: start as i64,
                        end: end as i64,
                        quote: &exact,
                        note: &p.param_str("note").unwrap_or_default(),
                        color: &p.param_str("color").unwrap_or_default(),
                    },
                )?;
                Ok(ActionOutcome::ok("reader_highlights", json!({ "action": "add", "book_id": b.id, "title": b.title, "highlight": h })))
            }
            "export" => {
                let (md, name) = crate::routes::export_for(ctx, req.user_id, &b).await?;
                let mut out = json!({ "action": "export", "book_id": b.id, "title": b.title, "markdown": md });
                if p.param_bool("save").unwrap_or(false) {
                    let h = home(&req);
                    let folder = first_str(p, &["folder"]).unwrap_or_else(|| "Documents".into());
                    let dir = paths::resolve(&h, &folder).map_err(AppError::BadRequest)?;
                    tokio::fs::create_dir_all(&dir).await.map_err(|e| AppError::Internal(format!("cannot create {}: {e}", dir.display())))?;
                    let target = paths::unique_in(&dir, &name);
                    tokio::fs::write(&target, md.as_bytes()).await.map_err(|e| AppError::Internal(format!("cannot save: {e}")))?;
                    out["path"] = json!(paths::home_relative(&h, &target).unwrap_or_else(|| target.display().to_string()));
                }
                Ok(ActionOutcome::ok("reader_highlights", out))
            }
            _ => {
                let list = store::highlights(db, req.user_id, Some(&b.id))?;
                Ok(ActionOutcome::ok("reader_highlights", json!({ "action": "list", "book_id": b.id, "title": b.title, "highlights": list, "count": list.len() })))
            }
        }
    }
}

/* ── reader_bookmarks ─────────────────────────────────────── */

pub struct ReaderBookmarks;

#[async_trait]
impl Tool for ReaderBookmarks {
    fn name(&self) -> &str { "reader_bookmarks" }
    fn aliases(&self) -> &[&str] { &["book_bookmarks", "reader_bookmark", "bookmark_page"] }
    fn step_label(&self) -> &str { "Looking at your bookmarks…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.bookmarks", "Looking at your bookmarks…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_bookmarks` — Bookmarks in a book. params: `{ action?: \"list\"|\"add\"|\"delete\", book?: string (default the book being read), label?: string, bookmark_id?: string (delete) }`. `add` bookmarks the place the user is reading.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        match d.get("action").and_then(|v| v.as_str()).unwrap_or("list") {
            "add" => "Added a bookmark".into(),
            "delete" => "Deleted the bookmark".into(),
            _ => format!("Found {} bookmarks", d.get("count").and_then(|v| v.as_u64()).unwrap_or(0)),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let db = ctx.db();
        let action = p.param_str("action").unwrap_or_else(|| "list".into());
        if action == "delete" || action == "remove" {
            let id = first_str(p, &["bookmark_id", "id"]).ok_or_else(|| AppError::BadRequest("bookmark_id required (from action list)".into()))?;
            if !store::delete_bookmark(db, req.user_id, &id)? {
                return Err(AppError::NotFound("bookmark not found".into()));
            }
            return Ok(ActionOutcome::ok("reader_bookmarks", json!({ "action": "delete", "bookmark_id": id, "deleted": true })));
        }
        let b = target(ctx, &req).await?;
        not_pdf(&b)?;
        if action == "add" || action == "create" {
            let l = library::load_with_texts(db, req.user_id, &b).await?;
            let ch = (b.pos_chapter.max(0) as usize).min(l.book.chapters.len().saturating_sub(1));
            let excerpt = l.texts(&b.id).get(ch).map(|t| reading::excerpt_at(t, b.pos_offset.max(0) as usize, 120)).unwrap_or_default();
            let label = first_str(p, &["label", "name", "note"]).unwrap_or_else(|| l.book.chapters[ch].title.clone());
            let bm = store::add_bookmark(db, req.user_id, &b.id, ch as i64, b.pos_offset, b.progress, &label, &excerpt)?;
            return Ok(ActionOutcome::ok("reader_bookmarks", json!({ "action": "add", "book_id": b.id, "title": b.title, "bookmark": bm })));
        }
        let list = store::bookmarks(db, req.user_id, &b.id)?;
        Ok(ActionOutcome::ok("reader_bookmarks", json!({ "action": "list", "book_id": b.id, "title": b.title, "bookmarks": list, "count": list.len() })))
    }
}

/* ── reader_settings ──────────────────────────────────────── */

pub struct ReaderSettings;

#[async_trait]
impl Tool for ReaderSettings {
    fn name(&self) -> &str { "reader_settings" }
    fn aliases(&self) -> &[&str] { &["reader_appearance", "reader_theme", "reader_font"] }
    fn step_label(&self) -> &str { "Changing how books look…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.settings", "Changing how books look…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_settings` — Read or change how books look in the Reader. params (all optional; none = read): `{ theme?: \"auto\"|\"light\"|\"sepia\"|\"dark\" (auto follows the desktop), font?: \"book\"|\"serif\"|\"sans\"|\"mono\", size?: number (percent, 70-200), line_height?: number (1.0-2.4), margins?: \"narrow\"|\"normal\"|\"wide\", layout?: \"paged\"|\"scroll\", justify?: boolean, publisher_styles?: boolean }`.")
    }
    fn humanize(&self, _r: &str, _d: &Value) -> String { "Updated the reading settings".into() }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let mut patch = req.params.clone();
        // Accept "bigger"/"smaller" style relative sizes as numbers only.
        if let Some(s) = patch.get("size").and_then(|v| v.as_str()).and_then(|s| s.trim_end_matches('%').parse::<f64>().ok()) {
            patch["size"] = json!(s);
        }
        let s = if patch.as_object().map(|o| o.is_empty()).unwrap_or(true) {
            store::settings(ctx.db(), req.user_id)?
        } else {
            store::save_settings(ctx.db(), req.user_id, &patch)?
        };
        Ok(ActionOutcome::ok("reader_settings", json!({ "settings": s })))
    }
}

/* ── reader_finished ──────────────────────────────────────── */

pub struct ReaderFinished;

#[async_trait]
impl Tool for ReaderFinished {
    fn name(&self) -> &str { "reader_finished" }
    fn aliases(&self) -> &[&str] { &["reader_mark_read", "mark_book_read"] }
    fn step_label(&self) -> &str { "Updating the book…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.finished", "Updating the book…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_finished` — Mark a book as finished or not. params: `{ book: string, finished?: boolean (default true) }`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Updated \"{}\"", title_of(d)) }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let b = target(ctx, &req).await?;
        let r = store::set_finished(ctx.db(), req.user_id, &b.id, req.params.param_bool("finished").unwrap_or(true))?;
        Ok(ActionOutcome::ok("reader_finished", brief(&r)))
    }
}

/* ── reader_remove ────────────────────────────────────────── */

pub struct ReaderRemove;

#[async_trait]
impl Tool for ReaderRemove {
    fn name(&self) -> &str { "reader_remove" }
    fn aliases(&self) -> &[&str] { &["reader_delete", "remove_book"] }
    fn step_label(&self) -> &str { "Removing the book…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.remove", "Removing the book…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_remove` — Remove a book from the library (the file stays). params: `{ book: string, delete_file?: boolean, confirm?: boolean }`. `delete_file:true` also deletes the file and its highlights: only when the user asked, with `confirm:true`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String { format!("Removed \"{}\"", title_of(d)) }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        if first_str(p, &["book_id", "book", "title", "id", "name"]).is_none() {
            return Err(AppError::BadRequest("book required".into()));
        }
        let b = target(ctx, &req).await?;
        let delete_file = p.param_bool("delete_file").unwrap_or(false);
        if delete_file {
            if !p.param_bool("confirm").unwrap_or(false) {
                return Err(AppError::BadRequest("deleting the file needs confirm:true (ask the user first)".into()));
            }
            let path = std::path::PathBuf::from(&b.path);
            if !paths::allowed(&home(&req), &path) {
                return Err(AppError::BadRequest("this file is outside the user's home".into()));
            }
            if path.exists() {
                tokio::fs::remove_file(&path).await.map_err(|e| AppError::Internal(format!("cannot delete the file: {e}")))?;
            }
        }
        store::remove(ctx.db(), req.user_id, &b.id, delete_file)?;
        Ok(ActionOutcome::ok("reader_remove", json!({ "book_id": b.id, "title": b.title, "removed": true, "file_deleted": delete_file })))
    }
}

/* ── reader_discover ──────────────────────────────────────── */

/// The language a Discover call uses: `language` ("all" for every one),
/// else the conversation's language, else English.
fn discover_lang(req: &ToolRequest<'_>) -> String {
    if let Some(l) = first_str(req.params, &["language", "lang"]) {
        let l = l.trim().to_lowercase();
        if matches!(l.as_str(), "all" | "any" | "*") {
            return String::new();
        }
        let code = discover::lang_code(&l);
        if !code.is_empty() {
            return code;
        }
    }
    let code = discover::lang_code(&req.ctx.lang);
    if code.is_empty() { "en".into() } else { code }
}

fn clip(s: &str, n: usize) -> String {
    if s.chars().count() <= n { s.to_string() } else { format!("{}…", s.chars().take(n).collect::<String>().trim_end()) }
}

pub struct ReaderDiscover;

#[async_trait]
impl Tool for ReaderDiscover {
    fn name(&self) -> &str { "reader_discover" }
    fn aliases(&self) -> &[&str] { &["find_ebook", "search_free_books", "discover_books", "gutenberg_search"] }
    fn step_label(&self) -> &str { "Looking for free e-books…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.discover", "Looking for free e-books…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_discover` — Find legally free e-books to download: Project Gutenberg (public domain, every language), Standard Ebooks (newest releases, English) and the user's own OPDS catalogues; and scientific papers on arXiv (source \"arxiv\": `query` keywords, `field` \"all\"|\"ti\"|\"abs\"|\"au\", `author`, `category` such as \"cs.LG\", \"math\", \"quant-ph\" (see reader_arxiv categories; no query = the latest papers there, else the user's first followed category), `sort` \"latest\"|\"relevance\"; items then carry `published`, `categories`, `version`, `abstract`). params: `{ query?: string (title and/or author), source?: \"gutenberg\"|\"standard\"|\"catalog\"|\"arxiv\" (default gutenberg), author?: string, field?: string, category?: string, sort?: string, catalog?: string (catalogue name or id, with source catalog), list?: \"popular\"|\"fiction\"|\"poetry\"|\"children\"|\"adventure\"|\"mystery\"|\"scifi\"|\"drama\"|\"philosophy\"|\"history\", language?: string (two-letter code or \"all\"; default the user's language), page?: number, url?: string (a catalogue navigation link from a previous result), limit?: number (default 10) }`. Returns `items` (each `id`, `title`, `authors`, `language`, `in_library` = book_id when already downloaded), `lang_missing` (no books in that language: English shown), `navigation` (catalogue sections) and `next_page`. Download one with `reader_download`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        format!("Found {} free books", d.get("items").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let db = ctx.db();
        let catalog = first_str(p, &["catalog", "catalog_id", "catalogue"]);
        let mut source = first_str(p, &["source"]).unwrap_or_else(|| if catalog.is_some() { "catalog".into() } else { "gutenberg".into() }).to_lowercase();
        if source.contains("standard") {
            source = "standard".into();
        } else if source.contains("arxiv") || source.starts_with("paper") {
            source = "arxiv".into();
        } else if source.contains("gutenberg") {
            source = "gutenberg".into();
        } else if source != "catalog" && source != "opds" {
            // A catalogue named as the source.
            if discover::store::resolve(db, req.user_id, &source).is_ok() {
                return Box::pin(self.invoke(ctx, ToolRequest { params: &json!({ "catalog": source, "query": p.get("query"), "page": p.get("page"), "url": p.get("url"), "limit": p.get("limit") }), ..req })).await;
            }
            source = "gutenberg".into();
        }
        let is_arxiv = source == "arxiv";
        let limit = p.param_u32("limit").unwrap_or(10).clamp(1, 40) as usize;
        let q = discover::Query {
            source,
            catalog,
            list: first_str(p, &["list", "topic", "shelf"]),
            query: if is_arxiv { first_str(p, &["query", "q", "search", "title", "keywords"]) } else { first_str(p, &["query", "q", "search", "title", "author"]) }.unwrap_or_default(),
            lang: discover_lang(&req),
            page: p.param_u32("page").unwrap_or(1),
            url: first_str(p, &["url"]),
            author: if is_arxiv { first_str(p, &["author", "authors"]).unwrap_or_default() } else { String::new() },
            field: first_str(p, &["field", "in"]).unwrap_or_default(),
            category: first_str(p, &["category", "cat", "archive"]).map(|c| discover::arxiv::resolve_category(&c)),
            sort: first_str(p, &["sort", "order"]).map(|s| if s.contains("relev") { "relevance".to_string() } else { "latest".to_string() }).unwrap_or_default(),
            limit: if is_arxiv { limit as u32 } else { 0 },
        };
        let res = discover::browse(db, req.user_id, &q).await?;
        let have = discover::store::downloaded_map(db, req.user_id)?;
        let items: Vec<Value> = res
            .items
            .iter()
            .take(limit)
            .map(|i| {
                if let Some(a) = &i.arxiv {
                    return json!({
                        "id": i.id,
                        "title": i.title,
                        "authors": i.authors,
                        "published": i.published,
                        "updated": a.updated,
                        "version": a.version,
                        "categories": i.subjects,
                        "primary_category": a.primary,
                        "abstract": clip(&i.summary, 700),
                        "comment": a.comment,
                        "journal_ref": a.journal_ref,
                        "page": i.page,
                        "in_library": have.get(&(i.source_key(), i.source_ref())),
                    });
                }
                json!({
                    "id": i.id,
                    "title": i.title,
                    "authors": i.authors,
                    "language": i.language,
                    "source": i.source,
                    "summary": clip(&i.summary, 240),
                    "downloads": i.downloads,
                    "in_library": have.get(&(i.source_key(), i.source_ref())),
                    "downloadable": i.download.is_some() || i.subsection.is_some(),
                })
            })
            .collect();
        let navigation: Vec<Value> = res.navigation.iter().take(30).map(|n| json!({ "title": n.title, "url": n.url })).collect();
        let catalogs: Vec<Value> = discover::store::list(db, req.user_id)?.iter().map(|c| json!({ "catalog_id": c.id, "title": c.title })).collect();
        Ok(ActionOutcome::ok("reader_discover", json!({
            "source": res.source,
            "catalog_id": res.catalog_id,
            "title": res.title,
            "list": res.list,
            "lists": res.lists,
            "language": res.lang,
            "lang_missing": res.lang_missing,
            "english_added": res.english_added,
            "items": items,
            "more_items": res.items.len().saturating_sub(limit),
            "navigation": navigation,
            "next_page": res.next_page,
            "next_url": res.next_url,
            "searchable": res.searchable,
            "note": res.note,
            "catalogs": catalogs,
            "query": q.query,
            "category": res.category,
            "sort": res.sort,
            "total": res.total,
            "follows": res.follows,
        })))
    }
}

/* ── reader_download ──────────────────────────────────────── */

pub struct ReaderDownload;

#[async_trait]
impl Tool for ReaderDownload {
    fn name(&self) -> &str { "reader_download" }
    fn aliases(&self) -> &[&str] { &["download_ebook", "get_free_book", "reader_get_book"] }
    fn step_label(&self) -> &str { "Downloading the book…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.download", "Downloading the book…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_download` — Download a free e-book into ~/Books, add it to the library and (by default) open it in the Reader. An arXiv paper (`id` \"arxiv:<id>\" or an arxiv.org address) is saved in ~/Books/Papers from its HTML version (sections as chapters, formulas and figures kept, readable offline) or, without one, as its PDF reflowed into text; `format: \"pdf\"` saves only the PDF (opens in the PDF app). Papers are for personal reading (licences vary). params: `{ id?: string (an id from reader_discover), url?: string (a book address on Project Gutenberg, Standard Ebooks, arXiv or one of the user's catalogues), format?: \"pdf\", open?: boolean (default true) }`. A book already downloaded is not fetched again: it opens. Returns the book (`book_id`, `title`, `authors`, `path`) and `already`.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        if d.get("already").and_then(|v| v.as_bool()).unwrap_or(false) {
            format!("\"{}\" was already in the library", title_of(d))
        } else {
            format!("Downloaded \"{}\"", title_of(d))
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let db = ctx.db();
        let mut id = first_str(p, &["id", "result_id", "item"]);
        let url = first_str(p, &["url", "link", "address"]);
        // A bare arXiv id ("2612.06311").
        if let Some(i) = id.clone() {
            if !i.contains(':') && discover::arxiv::parse_id(&i).is_some() {
                id = Some(format!("arxiv:{i}"));
            }
        }
        let h = home(&req);
        let (row, already, item_id) = if let Some(paper) = crate::routes_discover::arxiv_target(id.as_deref(), url.as_deref()) {
            let pdf_only = first_str(p, &["format"]).is_some_and(|f| f.eq_ignore_ascii_case("pdf"));
            let item_id = format!("arxiv:{}", discover::arxiv::parse_id(&paper).map(|(i, _)| i).unwrap_or_default());
            let (row, already) = discover::arxiv::save(db, req.user_id, &h, &paper, pdf_only, &|_| {}, &|_, _| {}).await?;
            (row, already, item_id)
        } else {
            let target = discover::resolve_target(db, req.user_id, id.as_deref(), url.as_deref()).await?;
            let item_id = target.item.id.clone();
            let (row, already) = discover::download(db, req.user_id, &h, target, &|_, _| {}).await?;
            (row, already, item_id)
        };
        let open = p.param_bool("open").unwrap_or(true);
        let mut v = brief(&row);
        v["path"] = json!(paths::display(&h, Path::new(&row.path)));
        v["home_path"] = json!(paths::home_relative(&h, Path::new(&row.path)));
        v["already"] = json!(already);
        v["open"] = json!(open);
        v["item_id"] = json!(item_id);
        let reflowed = row.format == "pdf" && crate::reflow::cached_package(Path::new(&row.path)).is_some();
        v["reflowed"] = json!(reflowed);
        if open && row.format == "pdf" && !reflowed {
            v["open_file"] = json!(paths::home_relative(&h, Path::new(&row.path)).map(|r| json!({ "plugin": "pdf", "path": r, "name": row.file_name() })));
        }
        Ok(ActionOutcome::ok("reader_download", v))
    }
}

/* ── reader_catalogs ──────────────────────────────────────── */

pub struct ReaderCatalogs;

#[async_trait]
impl Tool for ReaderCatalogs {
    fn name(&self) -> &str { "reader_catalogs" }
    fn aliases(&self) -> &[&str] { &["opds_catalogs", "reader_catalog", "ebook_catalogs"] }
    fn step_label(&self) -> &str { "Looking at your catalogues…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.catalogs", "Looking at your catalogues…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_catalogs` — The user's OPDS catalogues (a Calibre server, a library). params: `{ action?: \"list\"|\"add\"|\"rename\"|\"remove\", url?: string (add), title?: string, username?: string, password?: string, catalog?: string (name or id, for rename/remove), confirm?: boolean (remove) }`. `add` checks the address answers with an OPDS feed. Returns `catalogs` (`catalog_id`, `title`, `url`, `searchable`); passwords are never returned.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        match d.get("action").and_then(|v| v.as_str()) {
            Some("add") => format!("Added the catalogue \"{}\"", title_of(d)),
            Some("remove") => "Removed the catalogue".into(),
            _ => format!("{} catalogues", d.get("catalogs").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0)),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let db = ctx.db();
        let action = first_str(p, &["action"]).unwrap_or_else(|| if p.param_str("url").is_some() { "add".into() } else { "list".into() });
        let mut out = json!({ "action": action });
        match action.as_str() {
            "add" => {
                let url = first_str(p, &["url", "address"]).ok_or_else(|| AppError::BadRequest("add needs the catalogue's url".into()))?;
                let c = discover::add_catalog(db, req.user_id, &url, &first_str(p, &["title", "name"]).unwrap_or_default(), &p.param_str("username").unwrap_or_default(), &p.param_str("password").unwrap_or_default()).await?;
                out["title"] = json!(c.title);
                out["catalog"] = c.public_json();
            }
            "rename" | "update" => {
                let key = first_str(p, &["catalog", "catalog_id", "id"]).ok_or_else(|| AppError::BadRequest("which catalogue? (catalog)".into()))?;
                let c = discover::store::resolve(db, req.user_id, &key)?;
                let title = first_str(p, &["title", "name"]);
                let c = discover::store::update(db, req.user_id, &c.id, title.as_deref(), p.param_str("username").as_deref(), p.param_str("password").as_deref())?;
                out["title"] = json!(c.title);
                out["catalog"] = c.public_json();
            }
            "remove" | "delete" => {
                let key = first_str(p, &["catalog", "catalog_id", "id"]).ok_or_else(|| AppError::BadRequest("which catalogue? (catalog)".into()))?;
                let c = discover::store::resolve(db, req.user_id, &key)?;
                if !p.param_bool("confirm").unwrap_or(false) {
                    return Err(AppError::BadRequest(format!("removing \"{}\" needs confirm: true (ask the user first)", c.title)));
                }
                discover::store::remove(db, req.user_id, &c.id)?;
                out["title"] = json!(c.title);
                out["catalog_id"] = json!(c.id);
            }
            "list" => {}
            other => return Err(AppError::BadRequest(format!("unknown action {other}: list, add, rename or remove"))),
        }
        out["catalogs"] = json!(discover::store::list(db, req.user_id)?.iter().map(|c| c.public_json()).collect::<Vec<_>>());
        Ok(ActionOutcome::ok("reader_catalogs", out))
    }
}

/* ── reader_read_aloud ────────────────────────────────────── */

pub struct ReaderReadAloud;

/// A player speed from a number or "1.2x", clamped like the window's.
fn speed_param(p: &Value) -> Option<f64> {
    let v = p.get("speed")?;
    let n = v.as_f64().or_else(|| {
        v.as_str().and_then(|s| s.trim().trim_end_matches(['x', 'X', '×']).replace(',', ".").trim().parse().ok())
    })?;
    (n.is_finite() && n > 0.0).then(|| ((n.clamp(0.5, 2.5)) * 100.0).round() / 100.0)
}

/// The sleep timer a call asks for: `Some(Some(minutes))`, `Some(None)` for
/// the end of the chapter, `None` when not asked. "off" is reported apart.
fn sleep_param(p: &Value) -> (Option<f64>, bool, bool) {
    let mut minutes = p.param_f64("sleep_minutes").or_else(|| p.param_f64("minutes"));
    let mut chapter = false;
    let mut off = false;
    if let Some(v) = p.get("sleep") {
        if let Some(n) = v.as_f64() {
            minutes = Some(n);
        } else if let Some(s) = v.as_str() {
            match s.trim().to_lowercase().as_str() {
                "chapter" | "end_of_chapter" | "chapter_end" => chapter = true,
                "off" | "none" | "cancel" | "" => off = true,
                other => minutes = other.trim_end_matches("min").trim().parse().ok().or(minutes),
            }
        } else if v.as_bool() == Some(false) {
            off = true;
        }
    }
    let minutes = minutes.filter(|m| m.is_finite() && *m > 0.0).map(|m| m.min(600.0).round());
    (minutes, chapter, off)
}

#[async_trait]
impl Tool for ReaderReadAloud {
    fn name(&self) -> &str { "reader_read_aloud" }
    fn aliases(&self) -> &[&str] { &["read_aloud", "reader_tts", "reader_speak", "audiobook", "reader_audiobook", "read_book_aloud"] }
    fn step_label(&self) -> &str { "Reading aloud…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.readAloud", "Reading aloud…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_read_aloud` — Read the book aloud in the Reader window with the desktop's voice (the text-to-speech chosen in Settings), highlighting each sentence, like an audiobook; or control it. params: `{ action?: \"start\"|\"stop\"|\"pause\"|\"resume\"|\"speed\"|\"sleep\" (default start), book?: string (default the book being read), chapter?: number (1-based) or string (chapter title) to start there (default: where the user is), location?: \"chapter:offset\", speed?: number (0.5-2.5, 1 = normal; default the Settings speed), sleep_minutes?: number (stop after this many minutes), sleep?: \"chapter\" (stop at the end of the chapter) or \"off\" }`. The window does the reading: the result only confirms the request.")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        match d.get("action").and_then(|v| v.as_str()).unwrap_or("start") {
            "stop" => "Stopped reading aloud".into(),
            "pause" => "Paused reading aloud".into(),
            "resume" => "Resumed reading aloud".into(),
            "speed" => "Changed the reading speed".into(),
            "sleep" => "Set the sleep timer".into(),
            _ => format!("Reading \"{}\" aloud", title_of(d)),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let p = req.params;
        let mut action = p.param_str("action").unwrap_or_default().trim().to_lowercase();
        let speed = speed_param(p);
        let (minutes, sleep_chapter, sleep_off) = sleep_param(p);
        if action.is_empty() {
            action = if speed.is_some() && p.get("chapter").is_none() && p.get("book").is_none() {
                "speed".into()
            } else if (minutes.is_some() || sleep_chapter || sleep_off) && p.get("chapter").is_none() && p.get("book").is_none() {
                "sleep".into()
            } else {
                "start".into()
            };
        }
        let action = match action.as_str() {
            "start" | "play" | "read" | "begin" => "start",
            "stop" | "close" | "end" => "stop",
            "pause" => "pause",
            "resume" | "continue" | "unpause" => "resume",
            "speed" | "rate" | "set_speed" => "speed",
            "sleep" | "timer" | "sleep_timer" => "sleep",
            other => return Err(AppError::BadRequest(format!("unknown action {other}: start, stop, pause, resume, speed or sleep"))),
        };
        let mut v = json!({ "action": action });
        if let Some(s) = speed {
            v["speed"] = json!(s);
        }
        if let Some(m) = minutes {
            v["sleep_minutes"] = json!(m);
        }
        if sleep_chapter {
            v["sleep"] = json!("chapter");
        } else if sleep_off {
            v["sleep"] = json!("off");
        }
        if action == "speed" && speed.is_none() {
            return Err(AppError::BadRequest("speed needs a number (0.5-2.5, 1 = normal)".into()));
        }
        if action == "sleep" && minutes.is_none() && !sleep_chapter && !sleep_off {
            return Err(AppError::BadRequest("sleep needs sleep_minutes, or sleep: \"chapter\" or \"off\"".into()));
        }
        if action != "start" {
            v["note"] = json!("Sent to the Reader window; it acts only while a book is being read aloud there.");
            return Ok(ActionOutcome::ok("reader_read_aloud", v));
        }

        let db = ctx.db();
        let b = target(ctx, &req).await?;
        not_pdf(&b)?;
        if b.format == "cbz" {
            return Err(AppError::BadRequest(format!("\"{}\" is a comic: it has no text to read aloud", b.title)));
        }
        let l = library::load_with_texts(db, req.user_id, &b).await?;
        let texts = l.texts(&b.id);
        let mut chapter = b.pos_chapter.max(0) as usize;
        let mut offset = b.pos_offset.max(0) as usize;
        let mut moved = false;
        if let Some(loc) = p.param_str("location") {
            if let Some((c, o)) = loc.split_once(':') {
                chapter = c.trim().parse().unwrap_or(chapter);
                offset = o.trim().parse().unwrap_or(0);
                moved = true;
            }
        }
        if let Some(c) = chapter_param(&l, p, &["chapter", "chapter_title"]) {
            chapter = c;
            offset = 0;
            moved = true;
            if let Some(title) = p.get("chapter").and_then(|v| v.as_str()) {
                if title.trim().parse::<u64>().is_err() {
                    if let Some((_, s, _)) = reading::find_quote(&l, &b.id, title, Some(c)).filter(|(ci, _, _)| *ci == c) {
                        offset = s;
                    }
                }
            }
        }
        chapter = chapter.min(l.book.chapters.len().saturating_sub(1));
        let len = texts.get(chapter).map(|t| t.len).unwrap_or(0);
        offset = offset.min(len);
        let b = if moved {
            let fraction = if len == 0 { 0.0 } else { offset as f64 / len as f64 };
            let progress = l.progress(&b.id, chapter, fraction);
            store::set_position(db, req.user_id, &b.id, &store::Position { chapter: chapter as i64, offset: offset as i64, fraction, progress })?
        } else {
            store::touch(db, req.user_id, &b.id)?;
            b
        };
        let mut out = brief(&b);
        for (k, val) in v.as_object().cloned().unwrap_or_default() {
            out[k] = val;
        }
        out["chapter"] = json!(chapter);
        out["chapter_number"] = json!(chapter + 1);
        out["chapter_title"] = json!(l.book.chapters.get(chapter).map(|c| c.title.clone()).unwrap_or_default());
        out["offset"] = json!(offset);
        out["moved"] = json!(moved);
        out["here"] = json!(texts.get(chapter).map(|t| reading::excerpt_at(t, offset, 160)).unwrap_or_default());
        out["note"] = json!("The Reader window opens the book and reads it aloud from here with the voice chosen in Settings. If no voice is set up there, the window says so and points the user to Settings, Voice.");
        Ok(ActionOutcome::ok("reader_read_aloud", out))
    }
}

/* ── reader_arxiv ─────────────────────────────────────────── */

pub struct ReaderArxiv;

#[async_trait]
impl Tool for ReaderArxiv {
    fn name(&self) -> &str { "reader_arxiv" }
    fn aliases(&self) -> &[&str] { &["arxiv", "arxiv_categories", "arxiv_bibtex", "paper_bibtex"] }
    fn step_label(&self) -> &str { "Looking at arXiv…" }
    fn step_ui(&self) -> Option<UiText> { ui("steps.arxiv", "Looking at arXiv…") }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `reader_arxiv` — arXiv helpers (search papers with reader_discover source \"arxiv\"). params: `{ action?: \"categories\"|\"follows\"|\"follow\"|\"unfollow\"|\"bibtex\"|\"paper\", category?: string (follow/unfollow, e.g. \"cs.LG\" or \"math\"), id?: string (bibtex/paper: an arXiv id or address; default the paper being read when it came from arXiv) }`. `categories` lists the categories offered, `follows` the ones the user follows (their latest papers show in Discover), `bibtex` returns a BibTeX entry built from the metadata, `paper` the metadata (abstract, authors, version, links).")
    }
    fn humanize(&self, _r: &str, d: &Value) -> String {
        match d.get("action").and_then(|v| v.as_str()).unwrap_or("") {
            "bibtex" => "Made the BibTeX entry".into(),
            "paper" => format!("Read the details of \"{}\"", title_of(d)),
            "follow" | "unfollow" | "follows" => "Updated the followed categories".into(),
            _ => "Listed the arXiv categories".into(),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        use discover::arxiv;
        let p = req.params;
        let db = ctx.db();
        let action = first_str(p, &["action"]).unwrap_or_else(|| if p.get("id").is_some() { "paper".into() } else { "categories".into() }).to_lowercase();
        match action.as_str() {
            "follow" | "unfollow" => {
                let c = first_str(p, &["category", "cat"]).ok_or_else(|| AppError::BadRequest("which category? (category)".into()))?;
                let follows = arxiv::set_follow(db, req.user_id, &arxiv::resolve_category(&c), action == "follow")?;
                Ok(ActionOutcome::ok("reader_arxiv", json!({ "action": action, "follows": follows })))
            }
            "follows" => Ok(ActionOutcome::ok("reader_arxiv", json!({ "action": "follows", "follows": arxiv::follows(db, req.user_id)? }))),
            "bibtex" | "paper" | "details" => {
                let id = match first_str(p, &["id", "paper", "url", "arxiv_id"]) {
                    Some(i) => i,
                    None => {
                        let b = target(ctx, &req).await?;
                        b.identifier.strip_prefix("arXiv:").map(str::to_string).ok_or_else(|| AppError::BadRequest(format!("\"{}\" is not an arXiv paper: give its id", b.title)))?
                    }
                };
                let paper = arxiv::paper_for(id.trim_start_matches("arxiv:")).await.map_err(AppError::BadRequest)?;
                if action == "bibtex" {
                    return Ok(ActionOutcome::ok("reader_arxiv", json!({ "action": "bibtex", "id": paper.id, "title": paper.title, "bibtex": arxiv::bibtex(&paper) })));
                }
                Ok(ActionOutcome::ok("reader_arxiv", json!({
                    "action": "paper",
                    "id": format!("arxiv:{}", paper.id),
                    "title": paper.title,
                    "authors": paper.authors,
                    "abstract": paper.summary,
                    "published": paper.published,
                    "updated": paper.updated,
                    "version": paper.version,
                    "categories": paper.categories,
                    "comment": paper.comment,
                    "journal_ref": paper.journal_ref,
                    "doi": paper.doi,
                    "page": paper.abs_url(),
                    "pdf": paper.pdf_url(),
                })))
            }
            _ => Ok(ActionOutcome::ok("reader_arxiv", json!({ "action": "categories", "categories": arxiv::categories_json(), "follows": arxiv::follows(db, req.user_id)? }))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_tool_is_documented_and_unique() {
        let tools = all();
        let mut names = std::collections::HashSet::new();
        for t in &tools {
            assert!(names.insert(t.name().to_string()), "duplicate {}", t.name());
            let doc = t.doc_fragment().unwrap();
            assert!(doc.contains(t.name()));
            assert!(t.step_ui().is_some());
        }
    }

    #[test]
    fn read_aloud_params() {
        assert_eq!(speed_param(&json!({ "speed": "1.5x" })), Some(1.5));
        assert_eq!(speed_param(&json!({ "speed": 9 })), Some(2.5));
        assert_eq!(speed_param(&json!({ "speed": "fast" })), None);
        assert_eq!(sleep_param(&json!({ "sleep_minutes": 20 })), (Some(20.0), false, false));
        assert_eq!(sleep_param(&json!({ "sleep": "chapter" })), (None, true, false));
        assert_eq!(sleep_param(&json!({ "sleep": "off" })), (None, false, true));
        assert_eq!(sleep_param(&json!({ "sleep": "30 min" })), (Some(30.0), false, false));
        assert_eq!(sleep_param(&json!({})), (None, false, false));
    }
}
