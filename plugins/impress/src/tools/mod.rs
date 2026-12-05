//! Impress plugin tools: decks (create/read/write/edit/list/delete), the
//! objects on a slide (pictures, tables, text boxes and shapes), export and
//! import. Every capability of the window is here too.
//!
//! Decks live in the plugin's `presentations` table as a JSON array of
//! [`DeckSlide`]s (the SDK `Slide` plus elements); pictures in
//! `presentation_media`. Storage goes through `store.rs`, shared with the
//! REST routes, so a tool and the window write the same canonical form.

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::odp::normalize_theme;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};
use shiny_plugin_sdk::util::{as_int, as_text, filename_for_title};
use shiny_plugin_sdk::Slide;

use crate::model::{self, str_field, DeckSlide, Element, MAX_SLIDES, MAX_TEXT_LEN};
use crate::package;
use crate::store::{self, Format};

/* ── slide coercion (robust against whatever JSON shape the LLM emits) ── */

/// Coerce a JSON value to a list of strings. Accepts a plain string, an array
/// of strings (or scalars), or a single number/bool.
fn coerce_string_list(v: &Value) -> Vec<String> {
    match v {
        Value::Array(arr) => arr.iter().map(str_field).collect(),
        Value::Null => Vec::new(),
        other => {
            let s = str_field(other);
            if s.trim().is_empty() { Vec::new() } else { vec![s] }
        }
    }
}

/// Coerce the `columns` value: an array of arrays of strings (each column is a
/// list of bullets). A flat array of strings is treated as a single column.
fn coerce_columns(v: &Value) -> Vec<Vec<String>> {
    match v {
        Value::Array(arr) => {
            if arr.iter().any(|x| x.is_array()) {
                arr.iter().map(coerce_string_list).filter(|c| !c.is_empty()).collect()
            } else {
                let col = coerce_string_list(v);
                if col.is_empty() { Vec::new() } else { vec![col] }
            }
        }
        Value::Null => Vec::new(),
        other => {
            let col = coerce_string_list(other);
            if col.is_empty() { Vec::new() } else { vec![col] }
        }
    }
}

/// An element from the model's JSON (unknown kinds are dropped later).
fn coerce_element(v: &Value) -> Element {
    let mut e = Element::default();
    model::patch_element(&mut e, v);
    if let Some(id) = v.get("id").map(str_field) {
        e.id = id;
    }
    e
}

fn coerce_slide(v: &Value) -> DeckSlide {
    let obj = v.as_object();
    let get = |key: &str| obj.and_then(|o| o.get(key)).cloned().unwrap_or(Value::Null);
    let base = Slide {
        layout: get("layout").as_str().unwrap_or("content").to_string(),
        title: str_field(&get("title")),
        subtitle: str_field(&get("subtitle")),
        bullets: coerce_string_list(&get("bullets")),
        columns: coerce_columns(&get("columns")),
        body: str_field(&get("body")),
        attribution: str_field(&get("attribution")),
        notes: str_field(&get("notes")),
        transition: get("transition").as_str().unwrap_or("none").to_string(),
        reveal: get("reveal").as_str().unwrap_or("all").to_string(),
        fit: get("fit").as_f64().unwrap_or(1.0),
    };
    let elements = match get("elements") {
        Value::Array(a) => a.iter().map(coerce_element).collect(),
        _ => Vec::new(),
    };
    model::canonical_slide(DeckSlide { base, image_side: get("image_side").as_str().unwrap_or("none").to_string(), elements })
}

/// A slide the model wrote over `old`: it keeps the old slide's objects and
/// picture side unless it names them itself (the model usually rewrites
/// the text and should not erase the user's pictures by leaving them out).
fn keep_objects(new: &mut DeckSlide, raw: &Value, old: Option<&DeckSlide>) {
    let Some(old) = old else { return };
    if raw.get("elements").is_none() {
        new.elements = old.elements.clone();
    }
    if raw.get("image_side").is_none() {
        new.image_side = old.image_side.clone();
    }
}

fn slides_param(value: Option<&Value>) -> Result<Vec<(DeckSlide, Value)>, AppError> {
    let raw: Vec<Value> = match value {
        Some(Value::Array(arr)) => arr.clone(),
        None | Some(Value::Null) => Vec::new(),
        Some(v) => vec![v.clone()],
    };
    if raw.len() > MAX_SLIDES {
        return Err(AppError::BadRequest(format!("Too many slides (max {MAX_SLIDES})")));
    }
    let slides: Vec<(DeckSlide, Value)> = raw.into_iter().map(|v| (coerce_slide(&v), v)).collect();
    for (s, _) in &slides {
        let b = &s.base;
        for t in [&b.title, &b.subtitle, &b.body, &b.attribution, &b.notes] {
            if t.chars().count() > MAX_TEXT_LEN {
                return Err(AppError::BadRequest(format!("Slide text is too long (max {MAX_TEXT_LEN} chars per field)")));
            }
        }
        if b.bullets.iter().chain(b.columns.iter().flatten()).any(|t| t.chars().count() > MAX_TEXT_LEN) {
            return Err(AppError::BadRequest(format!("A bullet is too long (max {MAX_TEXT_LEN} chars)")));
        }
    }
    Ok(slides)
}

/// `slide_write`'s slide list: it replaces the whole deck, so a call without
/// slides (missing, `null` or `[]`) is refused instead of emptying the deck.
fn required_slides(params: &Value) -> Result<Vec<(DeckSlide, Value)>, AppError> {
    let slides = slides_param(params.get("slides"))?;
    if slides.is_empty() {
        return Err(AppError::BadRequest(
            "slides required: slide_write replaces the whole deck, so pass the complete slide list \
             (use slide_edit to change or add one slide)"
                .into(),
        ));
    }
    Ok(slides)
}

fn deck_param(req: &ToolRequest<'_>) -> Option<String> {
    req.params.param_str("deck_id").or_else(|| req.params.param_str("id"))
}

/// The 0-based slide index a tool targets: `index` (or a 1-based `slide`).
fn index_param(params: &Value) -> Option<usize> {
    if let Some(i) = model::num_field(params.get("index")) {
        return (i >= 0.0).then_some(i as usize);
    }
    model::num_field(params.get("slide")).filter(|n| *n >= 1.0).map(|n| n as usize - 1)
}

/* ── the user's files (pictures and presentations the AI names) ── */

/// A home-relative (or absolute, inside the home) path, resolved and
/// confined to the user's files home.
fn home_file(user_id: &str, os_home: Option<&str>, raw: &str) -> Result<std::path::PathBuf, AppError> {
    let home = match os_home.map(str::trim).filter(|h| !h.is_empty()) {
        Some(h) => std::path::PathBuf::from(h),
        None => {
            let base = std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_else(|| ".".into());
            base.join(".shiny").join("home").join(shiny_plugin_sdk::util::sanitize_user(user_id))
        }
    };
    let raw = raw.trim().trim_start_matches("~/");
    let candidate = if std::path::Path::new(raw).is_absolute() { std::path::PathBuf::from(raw) } else { home.join(raw) };
    let real = candidate.canonicalize().map_err(|_| AppError::NotFound(format!("No file at {raw}")))?;
    let home_real = home.canonicalize().unwrap_or(home);
    if !real.starts_with(&home_real) || !real.is_file() {
        return Err(AppError::BadRequest("The file must be in the user's home".into()));
    }
    Ok(real)
}

async fn read_home_file(req: &ToolRequest<'_>, raw: &str, max: u64) -> Result<(Vec<u8>, String), AppError> {
    let file = home_file(req.user_id, req.os_home, raw)?;
    let meta = tokio::fs::metadata(&file).await.map_err(|e| AppError::Internal(format!("read error: {e}")))?;
    if meta.len() > max {
        return Err(AppError::BadRequest(format!("The file is too large (max {} MB)", max / 1024 / 1024)));
    }
    let bytes = tokio::fs::read(&file).await.map_err(|e| AppError::Internal(format!("read error: {e}")))?;
    let stem = file.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    Ok((bytes, stem))
}

/* ── slide_create ───────────────────────────────────────────── */

pub struct SlideCreate;

#[async_trait]
impl Tool for SlideCreate {
    fn name(&self) -> &str { "slide_create" }
    fn aliases(&self) -> &[&str] { &["create_presentation", "new_presentation", "new_deck"] }
    fn step_label(&self) -> &str { "Building slides…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `slide_create` — Create a new presentation. params: `{ title?: string, theme?: string, slides?: [slide, …] }` — `slides` optionally seeds the deck so one call creates AND fills it; returns the new `deck_id`. Themes: aurora|slate|ocean|mono|ember. Slide layouts: title|section|content|two-column|quote|blank. A slide may also set `transition` (none|fade|slide|push|zoom — how it animates in), `reveal` (all|bullets — bullet-by-bullet build) and `elements` (pictures, tables, text boxes, shapes; see slide_image/slide_table/slide_shape). DEFAULT TO MOTION: give every slide `transition` and every content/two-column slide `reveal: \"bullets\"` without being asked — a deck with no animation is unfinished.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled");
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        if n > 0 { format!("Created presentation \"{title}\" with {n} slides") } else { format!("Created presentation \"{title}\"") }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let title = req.params.param_str("title").filter(|t| !t.trim().is_empty()).unwrap_or_else(|| "Untitled".into());
        let theme = normalize_theme(&req.params.param_str("theme").unwrap_or_else(|| "aurora".into()));
        let slides: Vec<DeckSlide> = slides_param(req.params.get("slides"))?.into_iter().map(|(s, _)| s).collect();
        let id = store::insert(ctx, req.traveler_id, &title, &theme, &slides)?;
        Ok(ActionOutcome::ok("slide_create", json!({ "deck_id": id, "title": shiny_plugin_sdk::util::clean_title(&title), "theme": theme, "count": slides.len() })))
    }
}

/* ── slide_write ────────────────────────────────────────────── */

pub struct SlideWrite;

#[async_trait]
impl Tool for SlideWrite {
    fn name(&self) -> &str { "slide_write" }
    fn aliases(&self) -> &[&str] { &["write_presentation", "set_slides", "rewrite_deck"] }
    fn step_label(&self) -> &str { "Writing slides…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `slide_write` — Replace the ENTIRE slide list of a presentation (and optionally its title/theme). params: `{ deck_id?: string, title?: string, theme?: string, slides: [slide, …] }` — without `deck_id` targets the most recently used presentation. Only use for full rewrites; always pass the complete slide list (missing or empty `slides` is refused). Slides carry `transition` (none|fade|slide|push|zoom) and `reveal` (all|bullets) too — copy them from `slide_read` when rewriting, since the list you pass replaces everything. A slide without an `elements` key keeps the objects of the slide that had its position.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("presentation");
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Wrote {n} slides to \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let incoming = required_slides(req.params)?;
        let deck_id = store::target_deck(ctx, req.traveler_id, deck_param(&req))?;
        let deck = store::load(ctx, req.traveler_id, &deck_id)?;
        let slides: Vec<DeckSlide> = incoming
            .into_iter()
            .enumerate()
            .map(|(i, (mut s, raw))| {
                keep_objects(&mut s, &raw, deck.slides.get(i));
                s
            })
            .collect();
        let title = req.params.param_str("title").filter(|t| !t.trim().is_empty()).unwrap_or(deck.title);
        let theme = req.params.param_str("theme").filter(|t| !t.trim().is_empty()).map(|t| normalize_theme(&t)).unwrap_or(deck.theme);
        store::save(ctx, req.traveler_id, &deck_id, &title, &theme, &slides)?;
        Ok(ActionOutcome::ok("slide_write", json!({ "deck_id": deck_id, "title": title, "count": slides.len() })))
    }
}

/* ── slide_edit ─────────────────────────────────────────────── */

pub struct SlideEdit;

#[async_trait]
impl Tool for SlideEdit {
    fn name(&self) -> &str { "slide_edit" }
    fn aliases(&self) -> &[&str] { &["edit_presentation", "update_slide", "add_slide", "change_slide", "modify_slide"] }
    fn step_label(&self) -> &str { "Editing slides…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `slide_edit` — Change ONE slide in a presentation. params: `{ deck_id?: string, slide: slide, index?: number }` — replaces the slide at `index` (0-based); if `index` is omitted or out of range, the slide is appended at the end. Use for \"change slide 2\", \"add a closing slide\", etc. For a full rewrite use `slide_write`. NOTE: `slide` replaces the whole slide, so read it first and pass its existing `transition`/`reveal` back if you want to keep the animation (omitting them resets the slide to no transition and no bullet build). Its pictures, tables and shapes stay unless you pass `elements`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("presentation");
        format!("Edited \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let raw = req.params.get("slide").cloned().ok_or_else(|| AppError::BadRequest("slide required: the slide object".into()))?;
        let mut new_slide = coerce_slide(&raw);
        let deck_id = store::target_deck(ctx, req.traveler_id, deck_param(&req))?;
        let mut deck = store::load(ctx, req.traveler_id, &deck_id)?;
        let index = req.params.param_u32("index").map(|i| i as usize);
        let at = match index {
            Some(i) if i < deck.slides.len() => {
                keep_objects(&mut new_slide, &raw, deck.slides.get(i));
                deck.slides[i] = new_slide;
                i
            }
            _ => {
                if deck.slides.len() >= MAX_SLIDES {
                    return Err(AppError::BadRequest(format!("Too many slides (max {MAX_SLIDES})")));
                }
                deck.slides.push(new_slide);
                deck.slides.len() - 1
            }
        };
        store::save(ctx, req.traveler_id, &deck_id, &deck.title, &deck.theme, &deck.slides)?;
        Ok(ActionOutcome::ok("slide_edit", json!({ "deck_id": deck_id, "title": deck.title, "count": deck.slides.len(), "index": at })))
    }
}

/* ── slide_read ─────────────────────────────────────────────── */

pub struct SlideRead;

#[async_trait]
impl Tool for SlideRead {
    fn name(&self) -> &str { "slide_read" }
    fn aliases(&self) -> &[&str] { &["read_presentation", "open_presentation", "get_presentation"] }
    fn step_label(&self) -> &str { "Reading slides…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `slide_read` — Read a presentation's full slide model. params: `{ deck_id?: string }` — returns `deck_id`, `title`, `theme`, and `slides` (the exact array shape to write back, with each slide's `elements`). Without `deck_id` reads the most recently used presentation.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("presentation");
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Read \"{title}\" ({n} slides)")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let deck_id = store::target_deck(ctx, req.traveler_id, deck_param(&req))?;
        let deck = store::load(ctx, req.traveler_id, &deck_id)?;
        Ok(ActionOutcome::ok(
            "slide_read",
            json!({
                "deck_id": deck_id,
                "title": deck.title,
                "theme": deck.theme,
                "slides": deck.slides,
                "count": deck.slides.len(),
                "hint": "To change one slide use slide_edit {slide,index}; to add a slide use slide_edit {slide} (no index appends); use slide_write only for a complete rewrite. Objects on a slide (elements, with their `id`) change with slide_element.",
            }),
        ))
    }
}

/* ── slide_list ─────────────────────────────────────────────── */

pub struct SlideList;

#[async_trait]
impl Tool for SlideList {
    fn name(&self) -> &str { "slide_list" }
    fn aliases(&self) -> &[&str] { &["list_presentations", "presentations", "list_decks"] }
    fn step_label(&self) -> &str { "Listing presentations…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `slide_list` — List the user's presentations. params: `{}` — returns `deck_id`, `title`, `slide_count`, `updated_at` per presentation.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Found {n} presentations")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let rows = ctx.db().query(
            "SELECT id, title, slide_count, updated_at FROM presentations WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 100",
            &[shiny_plugin_sdk::db::Value::text(req.traveler_id)],
        )?;
        let decks: Vec<Value> = rows
            .iter()
            .map(|r| json!({ "deck_id": as_text(&r[0]), "title": as_text(&r[1]), "slide_count": as_int(&r[2]), "updated_at": as_text(&r[3]) }))
            .collect();
        Ok(ActionOutcome::ok("slide_list", json!({ "presentations": decks, "count": decks.len() })))
    }
}

/* ── slide_delete ───────────────────────────────────────────── */

pub struct SlideDelete;

#[async_trait]
impl Tool for SlideDelete {
    fn name(&self) -> &str { "slide_delete" }
    fn aliases(&self) -> &[&str] { &["delete_presentation", "remove_presentation", "delete_deck"] }
    fn step_label(&self) -> &str { "Deleting presentation…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `slide_delete` — Permanently delete a presentation (needs `{\"confirm\":true}`). params: `{ deck_id: string, confirm: true }`")
    }
    fn humanize(&self, _r: &str, _d: &Value) -> String {
        "Presentation deleted".into()
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let deck_id = req.params.require_str("deck_id")?;
        // Deleting a presentation is permanent and irreversible: mirror the
        // calc_delete guard so accidental "delete the content" requests fail.
        if !req.params.param_bool("confirm").unwrap_or(false) {
            return Ok(ActionOutcome::error(
                "slide_delete",
                "refusing: deleting a presentation is permanent and cannot be undone. Only call \
                 slide_delete with {\"confirm\":true} when the user explicitly asks to delete the \
                 whole presentation/deck.",
            ));
        }
        let changed = ctx.db().execute(
            "DELETE FROM presentations WHERE id = ?1 AND user_id = ?2",
            &[shiny_plugin_sdk::db::Value::text(&deck_id), shiny_plugin_sdk::db::Value::text(req.traveler_id)],
        )?;
        if changed == 0 {
            return Ok(ActionOutcome::error("slide_delete", "Presentation not found"));
        }
        Ok(ActionOutcome::ok("slide_delete", json!({ "deck_id": deck_id })))
    }
}

/* ── objects on a slide ─────────────────────────────────────── */

/// The slide an object tool works on: `index`, or (none given) a new slide
/// appended with `layout` (default `blank`). Returns the slide index.
fn slide_for_object(deck: &mut store::Deck, params: &Value) -> Result<usize, AppError> {
    match index_param(params) {
        Some(i) if i < deck.slides.len() => Ok(i),
        Some(i) => Err(AppError::BadRequest(format!("No slide at index {i}: the deck has {} slides (0-based)", deck.slides.len()))),
        None => {
            if deck.slides.len() >= MAX_SLIDES {
                return Err(AppError::BadRequest(format!("Too many slides (max {MAX_SLIDES})")));
            }
            let mut s = DeckSlide::blank();
            s.base.layout = params.param_str("layout").unwrap_or_else(|| "blank".into());
            if let Some(t) = params.param_str("title") {
                s.base.title = t;
            }
            s.base.transition = "fade".into();
            deck.slides.push(model::canonical_slide(s));
            Ok(deck.slides.len() - 1)
        }
    }
}

/// Add `e` (or, with `element_id`, patch the existing object) and save.
fn place_element(ctx: &PluginCtx, uid: &str, deck: &mut store::Deck, index: usize, e: Element, params: &Value) -> Result<(String, bool), AppError> {
    let slide = &mut deck.slides[index];
    let replace = params.param_str("element_id").filter(|s| !s.trim().is_empty());
    let (id, replaced) = match replace.and_then(|id| slide.elements.iter().position(|x| x.id == id)) {
        Some(pos) => {
            let mut cur = slide.elements[pos].clone();
            model::patch_element(&mut cur, params);
            if !e.src.is_empty() {
                cur.src = e.src.clone();
            }
            let cur = model::canonical_element(cur).ok_or_else(|| AppError::BadRequest("unknown object kind".into()))?;
            let id = cur.id.clone();
            slide.elements[pos] = cur;
            (id, true)
        }
        None => {
            if slide.elements.len() >= model::MAX_ELEMENTS {
                return Err(AppError::BadRequest(format!("Too many objects on one slide (max {})", model::MAX_ELEMENTS)));
            }
            let e = model::canonical_element(e).ok_or_else(|| AppError::BadRequest("unknown object kind".into()))?;
            let id = e.id.clone();
            slide.elements.push(e);
            (id, false)
        }
    };
    store::save(ctx, uid, &deck.id, &deck.title, &deck.theme, &deck.slides)?;
    Ok((id, replaced))
}

fn object_outcome(action: &str, deck: &store::Deck, index: usize, id: &str, replaced: bool) -> ActionOutcome {
    ActionOutcome::ok(action, json!({ "deck_id": deck.id, "title": deck.title, "index": index, "element_id": id, "replaced": replaced, "count": deck.slides.len() }))
}

/* ── slide_image ────────────────────────────────────────────── */

pub struct SlideImage;

#[async_trait]
impl Tool for SlideImage {
    fn name(&self) -> &str { "slide_image" }
    fn aliases(&self) -> &[&str] { &["slide_picture", "add_slide_image", "presentation_image", "insert_slide_image"] }
    fn step_label(&self) -> &str { "Placing picture…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `slide_image` — Put a picture from the user's files on a slide (e.g. one `generate_image` just made). params: `{ deck_id?, index?: number, path?: string, media?: string, placement?: \"full\"|\"left\"|\"right\"|\"center\", x?, y?, w?, h?, fit?: \"contain\"|\"cover\", alt?: string, element_id? }` — `path` is the file's path in the home (use the `path` `generate_image` returns); `index` is the 0-based slide (omit it to add a new blank slide). `placement` is the picture layout: `full` fills the slide under its text, `left`/`right` fill that half and move the slide's text into the other half, `center` (default) a framed picture; or give x/y/w/h on the 640×360 slide. `element_id` replaces or moves an existing picture (`media` reuses a stored one, `media:<id>`).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("index").and_then(|v| v.as_u64()).unwrap_or(0) + 1;
        format!("Placed a picture on slide {n}")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let uid = req.traveler_id;
        let deck_id = store::target_deck(ctx, uid, deck_param(&req))?;
        let mut deck = store::load(ctx, uid, &deck_id)?;
        let path = req.params.param_str("path").or_else(|| req.params.param_str("file")).filter(|p| !p.trim().is_empty());
        let media = req.params.param_str("media").map(|m| model::clean_src(&m)).filter(|m| !m.is_empty());
        let element_id = req.params.param_str("element_id").filter(|s| !s.trim().is_empty());
        let (src, size, alt) = if let Some(path) = path {
            let (bytes, stem) = match read_home_file(&req, &path, package::MAX_PICTURE as u64).await {
                Ok(v) => v,
                Err(e) => return Ok(ActionOutcome::error("slide_image", e.to_string())),
            };
            let pic = match package::picture_from_bytes(bytes) {
                Ok(p) => p,
                Err(e) => return Ok(ActionOutcome::error("slide_image", e.to_string())),
            };
            let id = store::store_picture(ctx, uid, &deck_id, &pic, &stem)?;
            (format!("media:{id}"), (pic.width, pic.height), stem.replace(['-', '_'], " "))
        } else if let Some(m) = media {
            let size = store::picture_size(ctx, uid, m.trim_start_matches("media:")).ok_or_else(|| AppError::NotFound("No stored picture with that media id".into()))?;
            (m, size, String::new())
        } else if element_id.is_some() {
            (String::new(), (0, 0), String::new())
        } else {
            return Ok(ActionOutcome::error("slide_image", "path required: the picture's path in the user's files"));
        };

        let index = slide_for_object(&mut deck, req.params)?;
        let placement = req.params.param_str("placement").unwrap_or_default().to_ascii_lowercase();
        let explicit_box = ["x", "y", "w", "h", "width", "height"].iter().any(|k| req.params.get(*k).is_some());
        let preset = model::placement_box(&placement).or_else(|| {
            // No placement and no box: a framed picture at its own shape.
            (element_id.is_none() && !explicit_box).then(|| model::placement_box("center")).flatten()
        });
        let mut e = Element { kind: "image".into(), src: src.clone(), alt, ..Default::default() };
        if let Some((x, y, w, h, behind, fit, _)) = preset {
            (e.x, e.y, e.w, e.h, e.behind, e.fit) = (x, y, w, h, behind, fit.to_string());
            if fit == "contain" && size.0 > 0 && size.1 > 0 {
                (e.x, e.y, e.w, e.h) = package::contain_box(x, y, w, h, size.0, size.1);
            }
        }
        model::patch_element(&mut e, req.params);
        e.kind = "image".into();
        e.src = src;
        // The fields an existing picture takes: the call's, plus the preset box.
        let mut params = req.params.clone();
        if let (Some(o), Some(_)) = (params.as_object_mut(), preset) {
            for (k, v) in [("x", json!(e.x)), ("y", json!(e.y)), ("w", json!(e.w)), ("h", json!(e.h)), ("behind", json!(e.behind)), ("fit", json!(e.fit))] {
                o.insert(k.into(), v);
            }
        }
        if let Some((_, _, _, _, _, _, side)) = preset {
            let slide = &mut deck.slides[index];
            if side != "none" {
                // One picture per side: a new side picture replaces the old one.
                let old = slide.image_side.clone();
                if old == side {
                    slide.elements.retain(|x| !(x.kind == "image" && is_side_picture(x, &old) && Some(&x.id) != element_id.as_ref()));
                }
                slide.image_side = side.to_string();
            } else if placement == "full" || placement == "background" {
                slide.image_side = "none".into();
            }
        }
        let (id, replaced) = place_element(ctx, uid, &mut deck, index, e, &params)?;
        Ok(object_outcome("slide_image", &deck, index, &id, replaced))
    }
}

/// A picture that fills a half of the slide (a picture layout's picture).
fn is_side_picture(e: &Element, side: &str) -> bool {
    let x = if side == "left" { 0.0 } else { model::PAGE_W / 2.0 };
    (e.x - x).abs() < 1.0 && (e.w - model::PAGE_W / 2.0).abs() < 1.0 && e.y.abs() < 1.0 && (e.h - model::PAGE_H).abs() < 1.0
}

/* ── slide_table ────────────────────────────────────────────── */

pub struct SlideTable;

#[async_trait]
impl Tool for SlideTable {
    fn name(&self) -> &str { "slide_table" }
    fn aliases(&self) -> &[&str] { &["add_slide_table", "presentation_table", "insert_slide_table"] }
    fn step_label(&self) -> &str { "Adding table…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `slide_table` — Put a table on a slide, styled by the deck's theme. params: `{ deck_id?, index?: number, rows: [[cell, …], …], header?: bool, x?, y?, w?, h?, size?: number, element_id? }` — `rows` is an array of rows (the first is the header row unless `header:false`; a markdown table string works too); `index` is the 0-based slide (omit it to add a new slide, `title` names it). Default box: the slide's content area. `element_id` changes an existing table (pass the full new `rows`). Keep tables small: up to about 6 rows × 5 columns of short text.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("index").and_then(|v| v.as_u64()).unwrap_or(0) + 1;
        format!("Placed a table on slide {n}")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let uid = req.traveler_id;
        let replacing = req.params.param_str("element_id").is_some();
        let rows = req.params.get("rows").or_else(|| req.params.get("table")).map(model::coerce_rows).unwrap_or_default();
        if rows.is_empty() && !replacing {
            return Ok(ActionOutcome::error("slide_table", "rows required: an array of rows, each an array of cell texts"));
        }
        let deck_id = store::target_deck(ctx, uid, deck_param(&req))?;
        let mut deck = store::load(ctx, uid, &deck_id)?;
        let index = slide_for_object(&mut deck, req.params)?;
        let layout = deck.slides[index].base.layout.clone();
        let has_title = !deck.slides[index].base.title.trim().is_empty();
        let n = rows.len().max(1) as f64;
        let top = if has_title || layout == "content" || layout == "two-column" { 120.0 } else { 40.0 };
        let mut e = Element { kind: "table".into(), x: 52.0, y: top, w: 536.0, h: (n * 30.0).min(330.0 - top).max(40.0), rows: rows.clone(), ..Default::default() };
        model::patch_element(&mut e, req.params);
        e.kind = "table".into();
        let mut params = req.params.clone();
        if let (Some(o), false) = (params.as_object_mut(), rows.is_empty()) {
            o.insert("rows".into(), json!(rows));
        }
        let (id, replaced) = place_element(ctx, uid, &mut deck, index, e, &params)?;
        Ok(object_outcome("slide_table", &deck, index, &id, replaced))
    }
}

/* ── slide_shape ────────────────────────────────────────────── */

pub struct SlideShape;

#[async_trait]
impl Tool for SlideShape {
    fn name(&self) -> &str { "slide_shape" }
    fn aliases(&self) -> &[&str] { &["slide_text_box", "add_slide_shape", "slide_textbox", "presentation_shape"] }
    fn step_label(&self) -> &str { "Drawing on the slide…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `slide_shape` — Put a free text box or a shape anywhere on a slide (any layout). params: `{ deck_id?, index?: number, shape: \"text\"|\"rect\"|\"ellipse\"|\"line\"|\"arrow\", x?, y?, w?, h?, text?, size?, color?, bold?, italic?, align?: left|center|right, valign?: top|middle|bottom, fill?, stroke?, stroke_width?, behind?: bool, element_id? }` — geometry is px on the 640×360 slide; a line/arrow runs from (x,y) to (x+w, y+h). Colours: a theme token (auto, accent, ink, body, light, onDark, darkA, darkB, none) or #rrggbb. `text` on a rect/ellipse is its label. `element_id` changes an existing object. Later objects sit on top (see slide_element to reorder).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("index").and_then(|v| v.as_u64()).unwrap_or(0) + 1;
        format!("Drew on slide {n}")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let uid = req.traveler_id;
        let shape = req.params.param_str("shape").or_else(|| req.params.param_str("kind")).unwrap_or_else(|| "text".into()).to_ascii_lowercase();
        let deck_id = store::target_deck(ctx, uid, deck_param(&req))?;
        let mut deck = store::load(ctx, uid, &deck_id)?;
        let index = slide_for_object(&mut deck, req.params)?;
        let mut e = match shape.as_str() {
            "text" | "textbox" | "text_box" => Element { kind: "text".into(), x: 180.0, y: 150.0, w: 280.0, h: 60.0, ..Default::default() },
            "line" | "arrow" => Element { kind: "shape".into(), shape: shape.clone(), x: 220.0, y: 180.0, w: 200.0, h: 0.0, ..Default::default() },
            "rect" | "rectangle" | "square" | "box" => Element { kind: "shape".into(), shape: "rect".into(), x: 220.0, y: 110.0, w: 200.0, h: 140.0, ..Default::default() },
            "ellipse" | "circle" | "oval" => Element { kind: "shape".into(), shape: "ellipse".into(), x: 250.0, y: 110.0, w: 140.0, h: 140.0, ..Default::default() },
            other => return Ok(ActionOutcome::error("slide_shape", format!("Unknown shape \"{other}\": use text, rect, ellipse, line or arrow"))),
        };
        let kind = e.kind.clone();
        let shape_name = e.shape.clone();
        model::patch_element(&mut e, req.params);
        e.kind = kind;
        e.shape = shape_name;
        let mut params = req.params.clone();
        if let Some(o) = params.as_object_mut() {
            o.remove("kind");
            o.remove("shape");
        }
        let (id, replaced) = place_element(ctx, uid, &mut deck, index, e, &params)?;
        Ok(object_outcome("slide_shape", &deck, index, &id, replaced))
    }
}

/* ── slide_element ──────────────────────────────────────────── */

pub struct SlideElement;

#[async_trait]
impl Tool for SlideElement {
    fn name(&self) -> &str { "slide_element" }
    fn aliases(&self) -> &[&str] { &["slide_object", "edit_slide_object", "move_slide_object"] }
    fn step_label(&self) -> &str { "Arranging the slide…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `slide_element` — Change, reorder or delete one object (picture, table, text box, shape) on a slide. params: `{ deck_id?, index: number, element_id: string, action?: \"update\"|\"delete\"|\"front\"|\"back\"|\"forward\"|\"backward\", …fields }` — ids come from `slide_read` (each slide's `elements`). `update` (default) applies the fields you pass (x, y, w, h, text, rows, size, color, fill, stroke, bold, align, fit, alt, behind…). `front`/`back` move it on top of / under every other object, `forward`/`backward` one step.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        match data.get("action").and_then(|v| v.as_str()).unwrap_or("update") {
            "delete" => "Removed an object from the slide".into(),
            "update" => "Changed an object on the slide".into(),
            _ => "Reordered the slide's objects".into(),
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let uid = req.traveler_id;
        let element_id = req.params.require_str("element_id")?;
        let action = req.params.param_str("action").unwrap_or_else(|| "update".into()).to_ascii_lowercase();
        let deck_id = store::target_deck(ctx, uid, deck_param(&req))?;
        let mut deck = store::load(ctx, uid, &deck_id)?;
        // The slide: `index`, or whichever slide holds the id.
        let index = index_param(req.params)
            .filter(|i| *i < deck.slides.len())
            .or_else(|| deck.slides.iter().position(|s| s.elements.iter().any(|e| e.id == element_id)))
            .ok_or_else(|| AppError::BadRequest("index required: the 0-based slide".into()))?;
        let slide = &mut deck.slides[index];
        let Some(pos) = slide.elements.iter().position(|e| e.id == element_id) else {
            return Ok(ActionOutcome::error("slide_element", format!("No object \"{element_id}\" on slide {index}: read the slide with slide_read for the ids")));
        };
        let last = slide.elements.len() - 1;
        match action.as_str() {
            "delete" | "remove" => {
                let e = slide.elements.remove(pos);
                if e.kind == "image" && is_side_picture(&e, &slide.image_side) {
                    slide.image_side = "none".into();
                }
            }
            "front" | "to_front" | "bring_to_front" => {
                let e = slide.elements.remove(pos);
                slide.elements.push(e);
            }
            "back" | "to_back" | "send_to_back" => {
                let e = slide.elements.remove(pos);
                slide.elements.insert(0, e);
            }
            "forward" | "bring_forward" => slide.elements.swap(pos, (pos + 1).min(last)),
            "backward" | "send_backward" => slide.elements.swap(pos, pos.saturating_sub(1)),
            "update" | "edit" | "move" | "resize" => {
                let mut e = slide.elements[pos].clone();
                model::patch_element(&mut e, req.params);
                e.id = element_id.clone();
                slide.elements[pos] = model::canonical_element(e).ok_or_else(|| AppError::BadRequest("unknown object kind".into()))?;
            }
            other => return Ok(ActionOutcome::error("slide_element", format!("Unknown action \"{other}\": use update, delete, front, back, forward or backward"))),
        }
        store::save(ctx, uid, &deck.id, &deck.title, &deck.theme, &deck.slides)?;
        Ok(ActionOutcome::ok("slide_element", json!({ "deck_id": deck.id, "title": deck.title, "index": index, "element_id": element_id, "action": action, "count": deck.slides.len() })))
    }
}

/* ── slide_export ───────────────────────────────────────────── */

pub struct SlideExport;

#[async_trait]
impl Tool for SlideExport {
    fn name(&self) -> &str { "slide_export" }
    fn aliases(&self) -> &[&str] { &["export_presentation", "save_presentation_as", "presentation_pdf", "presentation_pptx"] }
    fn step_label(&self) -> &str { "Exporting presentation…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `slide_export` — Save a presentation as a file in the user's Documents folder. params: `{ deck_id?, format: \"pdf\"|\"pptx\"|\"odp\" }` — `pdf` is one page per slide exactly as the editor shows it; `pptx` opens in PowerPoint and Keynote (pictures, text, tables and speaker notes); `odp` in LibreOffice.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let name = data.get("filename").and_then(|v| v.as_str()).unwrap_or("presentation");
        format!("Exported \"{name}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let name = req.params.param_str("format").unwrap_or_else(|| "pdf".into());
        let Some(format) = Format::parse(&name) else {
            return Ok(ActionOutcome::error("slide_export", format!("Unknown format \"{name}\": use pdf, pptx or odp")));
        };
        let deck_id = store::target_deck(ctx, req.traveler_id, deck_param(&req))?;
        let deck = store::load(ctx, req.traveler_id, &deck_id)?;
        if format != Format::Pdf {
            // Fail here, not in the window, when the deck cannot be written.
            store::export(ctx, req.traveler_id, &deck, format)?;
        }
        let filename = filename_for_title(&deck.title, format.ext(), "presentation");
        // The window saves the file to Documents: odp/pptx from this route,
        // the PDF drawn from its own slides.
        Ok(ActionOutcome::ok(
            "slide_export",
            json!({
                "deck_id": deck_id,
                "title": deck.title,
                "format": format.ext(),
                "filename": filename,
                "url": if format == Format::Pdf { Value::Null } else { json!(format!("/api/presentations/{deck_id}/export?format={}", format.ext())) },
            }),
        ))
    }
}

/* ── slide_import ───────────────────────────────────────────── */

pub struct SlideImport;

#[async_trait]
impl Tool for SlideImport {
    fn name(&self) -> &str { "slide_import" }
    fn aliases(&self) -> &[&str] { &["import_presentation", "open_pptx", "open_odp"] }
    fn step_label(&self) -> &str { "Importing presentation…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `slide_import` — Open a .pptx (PowerPoint) or .odp file from the user's files as a new presentation. params: `{ path: string, title?: string }` — text, layouts (approximated), pictures, tables and notes come along. Returns the new `deck_id`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("presentation");
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Imported \"{title}\" ({n} slides)")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let path = req.params.param_str("path").or_else(|| req.params.param_str("file")).filter(|p| !p.trim().is_empty());
        let Some(path) = path else {
            return Ok(ActionOutcome::error("slide_import", "path required: the .pptx or .odp file's path in the user's files"));
        };
        let (bytes, stem) = match read_home_file(&req, &path, 128 * 1024 * 1024).await {
            Ok(v) => v,
            Err(e) => return Ok(ActionOutcome::error("slide_import", e.to_string())),
        };
        let title = req.params.param_str("title").filter(|t| !t.trim().is_empty()).unwrap_or(stem);
        match store::import(ctx, req.traveler_id, &bytes, &title) {
            Ok((id, title, count)) => Ok(ActionOutcome::ok("slide_import", json!({ "deck_id": id, "title": title, "count": count }))),
            Err(e) => Ok(ActionOutcome::error("slide_import", e.to_string())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The agent's slide JSON must carry animation through, and any value it
    /// invents has to land on the canonical `none`/`all` defaults.
    #[test]
    fn coerce_slide_carries_and_normalizes_animation() {
        let s = coerce_slide(&json!({ "title": "T", "transition": "Fade", "reveal": "Bullets" }));
        assert_eq!(s.base.transition, "fade");
        assert_eq!(s.base.reveal, "bullets");
        let missing = coerce_slide(&json!({ "title": "T" }));
        assert_eq!((missing.base.transition.as_str(), missing.base.reveal.as_str()), ("none", "all"));
        let junk = coerce_slide(&json!({ "transition": "spin", "reveal": "later" }));
        assert_eq!((junk.base.transition.as_str(), junk.base.reveal.as_str()), ("none", "all"));
    }

    #[test]
    fn slide_write_refuses_without_slides() {
        for params in [json!({}), json!({ "slides": null }), json!({ "slides": [] })] {
            assert!(matches!(required_slides(&params), Err(AppError::BadRequest(_))), "{params}");
        }
        assert_eq!(required_slides(&json!({ "slides": [{ "title": "T" }] })).unwrap().len(), 1);
    }

    #[test]
    fn elements_from_the_model() {
        let s = coerce_slide(&json!({ "layout": "blank", "elements": [
            { "kind": "table", "rows": "| a | b |\n|---|---|\n| 1 | 2 |", "header": "true" },
            { "kind": "shape", "shape": "arrow", "x": "10", "y": 20, "w": 100, "h": -20, "stroke": "#f00" },
            { "kind": "text", "text": "Hi", "width": 300 }
        ] }));
        assert_eq!(s.elements.len(), 3);
        assert_eq!(s.elements[0].rows, vec![vec!["a", "b"], vec!["1", "2"]]);
        assert_eq!((s.elements[1].x, s.elements[1].h, s.elements[1].stroke.as_str()), (10.0, -20.0, "#ff0000"));
        assert_eq!(s.elements[2].w, 300.0);
    }

    #[test]
    fn rewritten_slides_keep_the_users_objects() {
        let old = coerce_slide(&json!({ "title": "Old", "image_side": "left", "elements": [{ "kind": "text", "text": "keep" }] }));
        let raw = json!({ "title": "New" });
        let mut new = coerce_slide(&raw);
        keep_objects(&mut new, &raw, Some(&old));
        assert_eq!((new.base.title.as_str(), new.elements.len(), new.image_side.as_str()), ("New", 1, "left"));
        let raw = json!({ "title": "New", "elements": [] });
        let mut new = coerce_slide(&raw);
        keep_objects(&mut new, &raw, Some(&old));
        assert!(new.elements.is_empty(), "an explicit empty list clears them");
    }

    #[test]
    fn index_from_index_or_slide_number() {
        assert_eq!(index_param(&json!({ "index": 2 })), Some(2));
        assert_eq!(index_param(&json!({ "slide": 3 })), Some(2));
        assert_eq!(index_param(&json!({})), None);
    }

    #[test]
    fn pictures_must_live_in_the_home() {
        let base = std::env::temp_dir().join(format!("impress-home-{}", std::process::id()));
        let home = base.join("home");
        std::fs::create_dir_all(home.join("Pictures")).unwrap();
        std::fs::write(home.join("Pictures/a.png"), b"x").unwrap();
        std::fs::write(base.join("secret.png"), b"x").unwrap();
        let h = home.to_str().unwrap();
        assert!(home_file("u", Some(h), "Pictures/a.png").is_ok());
        assert!(home_file("u", Some(h), "../secret.png").is_err());
        assert!(home_file("u", Some(h), base.join("secret.png").to_str().unwrap()).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }
}
