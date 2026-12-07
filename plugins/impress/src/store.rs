//! Deck and picture storage shared by the REST routes and the AI tools
//! (synchronous `ctx.db()`; every query is scoped to the user).

use std::collections::HashMap;

use shiny_plugin_sdk::db::Value;
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::odp;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::util::{as_int, as_text, clean_title};

use crate::model::{self, DeckSlide};
use crate::package::Picture;

pub struct Deck {
    pub id: String,
    pub title: String,
    pub theme: String,
    pub aspect: String,
    pub slides: Vec<DeckSlide>,
    pub updated_at: String,
}

pub fn load(ctx: &PluginCtx, uid: &str, id: &str) -> Result<Deck, AppError> {
    let rows = ctx.db().query(
        "SELECT title, slides, theme, aspect, updated_at FROM presentations WHERE id = ?1 AND user_id = ?2",
        &[Value::text(id), Value::text(uid)],
    )?;
    let row = rows.first().ok_or_else(|| AppError::NotFound("Presentation not found".into()))?;
    Ok(Deck {
        id: id.to_string(),
        title: as_text(&row[0]),
        slides: model::parse_slides(&as_text(&row[1])),
        theme: as_text(&row[2]),
        aspect: as_text(&row[3]),
        updated_at: as_text(&row[4]),
    })
}

/// The most recently updated deck, if any.
pub fn last_deck_id(ctx: &PluginCtx, uid: &str) -> Result<Option<String>, AppError> {
    let rows = ctx.db().query(
        "SELECT id FROM presentations WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 1",
        &[Value::text(uid)],
    )?;
    Ok(rows.first().map(|r| as_text(&r[0])))
}

/// `deck_id`, or the most recent deck.
pub fn target_deck(ctx: &PluginCtx, uid: &str, deck_id: Option<String>) -> Result<String, AppError> {
    match deck_id.filter(|d| !d.trim().is_empty()) {
        Some(id) => Ok(id.trim().to_string()),
        None => last_deck_id(ctx, uid)?.ok_or_else(|| AppError::BadRequest("No presentation yet: call slide_create first".into())),
    }
}

pub fn insert(ctx: &PluginCtx, uid: &str, title: &str, theme: &str, slides: &[DeckSlide]) -> Result<String, AppError> {
    model::validate_slides(slides)?;
    let id = uuid::Uuid::new_v4().to_string();
    ctx.db().execute(
        "INSERT INTO presentations (id, user_id, title, slides, theme, aspect, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, '16x9', datetime('now'), datetime('now'))",
        &[
            Value::text(&id),
            Value::text(uid),
            Value::text(clean_title(title)),
            Value::text(serde_json::to_string(slides)?),
            Value::text(odp::normalize_theme(theme)),
        ],
    )?;
    crate::search::changed(uid, &id, &clean_title(title), slides);
    Ok(id)
}

pub fn save(ctx: &PluginCtx, uid: &str, id: &str, title: &str, theme: &str, slides: &[DeckSlide]) -> Result<(), AppError> {
    model::validate_slides(slides)?;
    let changed = ctx.db().execute(
        "UPDATE presentations SET title = ?1, theme = ?2, slides = ?3, updated_at = datetime('now') WHERE id = ?4 AND user_id = ?5",
        &[
            Value::text(clean_title(title)),
            Value::text(odp::normalize_theme(theme)),
            Value::text(serde_json::to_string(slides)?),
            Value::text(id),
            Value::text(uid),
        ],
    )?;
    if changed == 0 {
        return Err(AppError::NotFound("Presentation not found".into()));
    }
    crate::search::changed(uid, id, &clean_title(title), slides);
    Ok(())
}

/// Delete a deck (its pictures go with it, see the migrations). False when
/// there was no such deck.
pub fn delete(ctx: &PluginCtx, uid: &str, id: &str) -> Result<bool, AppError> {
    let changed = ctx.db().execute("DELETE FROM presentations WHERE id = ?1 AND user_id = ?2", &[Value::text(id), Value::text(uid)])?;
    if changed > 0 {
        crate::search::gone(uid, id);
    }
    Ok(changed > 0)
}

pub fn updated_at(ctx: &PluginCtx, uid: &str, id: &str) -> Result<String, AppError> {
    let rows = ctx.db().query("SELECT updated_at FROM presentations WHERE id = ?1 AND user_id = ?2", &[Value::text(id), Value::text(uid)])?;
    Ok(rows.first().map(|r| as_text(&r[0])).unwrap_or_default())
}

/* ── pictures ───────────────────────────────────────────────── */

pub fn store_picture(ctx: &PluginCtx, uid: &str, deck_id: &str, pic: &Picture, name: &str) -> Result<String, AppError> {
    let id = uuid::Uuid::new_v4().to_string();
    ctx.db().execute(
        "INSERT INTO presentation_media (id, user_id, deck_id, mime, width, height, name, bytes) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        &[
            Value::text(&id),
            Value::text(uid),
            Value::text(deck_id),
            Value::text(&pic.mime),
            Value::Int(pic.width as i64),
            Value::Int(pic.height as i64),
            Value::text(name.chars().take(200).collect::<String>()),
            Value::blob(pic.bytes.clone()),
        ],
    )?;
    Ok(id)
}

/// One picture's bytes and type.
pub fn picture(ctx: &PluginCtx, uid: &str, media_id: &str) -> Result<Picture, AppError> {
    let rows = ctx.db().query(
        "SELECT mime, width, height, bytes FROM presentation_media WHERE id = ?1 AND user_id = ?2",
        &[Value::text(media_id), Value::text(uid)],
    )?;
    let row = rows.first().ok_or_else(|| AppError::NotFound("Picture not found".into()))?;
    let bytes = match &row[3] {
        Value::Blob(b) => b.clone(),
        Value::Text(t) => t.clone().into_bytes(),
        _ => Vec::new(),
    };
    Ok(Picture { mime: as_text(&row[0]), width: as_int(&row[1]).max(0) as u32, height: as_int(&row[2]).max(0) as u32, bytes })
}

/// Every picture the slides show, by media id (missing ones are skipped).
pub fn pictures_for(ctx: &PluginCtx, uid: &str, slides: &[DeckSlide]) -> HashMap<String, Picture> {
    model::media_ids(slides)
        .into_iter()
        .filter_map(|id| picture(ctx, uid, &id).ok().map(|p| (id, p)))
        .collect()
}

/// A picture's pixel size, if it is stored for the user.
pub fn picture_size(ctx: &PluginCtx, uid: &str, media_id: &str) -> Option<(u32, u32)> {
    let rows = ctx
        .db()
        .query("SELECT width, height FROM presentation_media WHERE id = ?1 AND user_id = ?2", &[Value::text(media_id), Value::text(uid)])
        .ok()?;
    rows.first().map(|r| (as_int(&r[0]).max(0) as u32, as_int(&r[1]).max(0) as u32))
}

/// Re-own pictures stored while a deck did not exist yet (import).
pub fn assign_pictures(ctx: &PluginCtx, uid: &str, from: &str, to: &str) -> Result<(), AppError> {
    ctx.db().execute(
        "UPDATE presentation_media SET deck_id = ?1 WHERE deck_id = ?2 AND user_id = ?3",
        &[Value::text(to), Value::text(from), Value::text(uid)],
    )?;
    Ok(())
}

/* ── import / export by format ──────────────────────────────── */

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Format {
    Odp,
    Pptx,
    Pdf,
}

impl Format {
    pub fn parse(s: &str) -> Option<Format> {
        match s.trim().trim_start_matches('.').to_ascii_lowercase().as_str() {
            "odp" | "opendocument" | "" => Some(Format::Odp),
            "pptx" | "powerpoint" => Some(Format::Pptx),
            "pdf" => Some(Format::Pdf),
            _ => None,
        }
    }

    pub fn ext(self) -> &'static str {
        match self {
            Format::Odp => "odp",
            Format::Pptx => "pptx",
            Format::Pdf => "pdf",
        }
    }

    pub fn mime(self) -> &'static str {
        match self {
            Format::Odp => "application/vnd.oasis.opendocument.presentation",
            Format::Pptx => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            Format::Pdf => "application/pdf",
        }
    }
}

/// The bytes of a deck in a file format (PDF is drawn by the window).
pub fn export(ctx: &PluginCtx, uid: &str, deck: &Deck, format: Format) -> Result<Vec<u8>, AppError> {
    let pictures = pictures_for(ctx, uid, &deck.slides);
    match format {
        Format::Odp => crate::odpx::deck_to_odp(&deck.theme, &deck.slides, &pictures),
        Format::Pptx => crate::pptx::deck_to_pptx(&deck.title, &deck.theme, &deck.slides, &pictures),
        Format::Pdf => Err(AppError::BadRequest("PDF is drawn by the Impress window: use format odp or pptx here".into())),
    }
}

/// What a file is, by content: an OOXML presentation or an ODF one.
pub fn sniff_format(bytes: &[u8]) -> Option<Format> {
    let pkg = crate::package::Package::open(bytes).ok()?;
    if pkg.has("ppt/presentation.xml") {
        Some(Format::Pptx)
    } else if pkg.has("content.xml") {
        Some(Format::Odp)
    } else {
        None
    }
}

/// Import a presentation file as a new deck. Returns `(deck_id, title, count)`.
pub fn import(ctx: &PluginCtx, uid: &str, bytes: &[u8], title: &str) -> Result<(String, String, usize), AppError> {
    let format = sniff_format(bytes).ok_or_else(|| AppError::BadRequest("Not a presentation (.odp or .pptx)".into()))?;
    // Pictures are stored under a placeholder deck id until the deck exists.
    let pending = format!("pending-{}", uuid::Uuid::new_v4());
    let mut store = |pic: Picture| store_picture(ctx, uid, &pending, &pic, "");
    let result = match format {
        Format::Pptx => crate::pptx::pptx_to_deck(bytes, &mut store),
        _ => crate::odpx::odp_to_deck(bytes, &mut store),
    };
    let slides = match result {
        Ok(s) => s,
        Err(e) => {
            let _ = ctx.db().execute("DELETE FROM presentation_media WHERE deck_id = ?1 AND user_id = ?2", &[Value::text(&pending), Value::text(uid)]);
            return Err(e);
        }
    };
    let slides: Vec<DeckSlide> = slides.into_iter().take(model::MAX_SLIDES).map(model::canonical_slide).collect();
    let title = clean_title(title);
    let id = insert(ctx, uid, &title, "aurora", &slides)?;
    assign_pictures(ctx, uid, &pending, &id)?;
    Ok((id, title, slides.len()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats() {
        assert_eq!(Format::parse(".PPTX"), Some(Format::Pptx));
        assert_eq!(Format::parse(""), Some(Format::Odp));
        assert_eq!(Format::parse("key"), None);
        assert_eq!(sniff_format(b"nope"), None);
    }
}
