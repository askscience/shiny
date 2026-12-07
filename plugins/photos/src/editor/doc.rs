//! Document store — one picture with its edit history.
//!
//! Columns (see `migrations/010_history.sql`):
//! * `bytes` + `base_width`/`base_height` — the base the history replays over;
//! * `history` — the edits, the undo position and the live state there
//!   (dials, look, objects) as JSON (see `history.rs`);
//! * `head` + `width`/`height` — the pixels at the undo position (NULL = the
//!   base), so a render never replays;
//! * `adjust`, `look` — copies of the live dials and look at the position,
//!   read by the dial-drag preview without parsing the history;
//! * `original` — the untouched upload, the target of `reset`.
//!
//! Every change goes through [`apply_request`]: load what the request needs
//! ([`gather`]), run it without touching the database ([`compute`], which a
//! route moves off the plugin thread), write the result back ([`persist`]).

use serde_json::{json, Map, Value as Json};

use shiny_plugin_sdk::db::{Db, Value};
use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::util::{as_int, as_opt_text, as_text};

use crate::editor::history::{self, History, Live, State};

pub use crate::editor::history::DIAL_ORDER;

pub type Pixels = (Vec<u8>, u32, u32);

/// A document at its undo position.
pub struct Doc {
    pub title: String,
    /// Pixels at the position (before dials, look and objects).
    pub raw: Vec<u8>,
    pub w: u32,
    pub h: u32,
    /// Live dials, look and objects at the position.
    pub live: Live,
    pub history: History,
    /// `rgba` once the buffers are raw; legacy `png` rows are rewritten on
    /// their first edit.
    pub format: String,
}

impl Doc {
    pub fn look(&self) -> Option<&str> {
        self.live.look.as_deref()
    }
}

/// Outcome of an edit: the visible pixels plus the state after the run.
pub struct EditResult {
    pub raw: Vec<u8>,
    pub w: u32,
    pub h: u32,
    pub look: Option<String>,
    /// The full effective dial settings ({} = neutral).
    pub adjust: Json,
    pub objects: Vec<Json>,
    pub history: Json,
}

/// Move a blob out of its row instead of copying it.
fn take_blob(v: &mut Value) -> Vec<u8> {
    match std::mem::replace(v, Value::Null) {
        Value::Blob(b) => b,
        _ => Vec::new(),
    }
}

fn not_found() -> AppError {
    AppError::NotFound("Image not found".into())
}

/// Load a document at its undo position (the head pixels; never the base or
/// the original upload, which are as large as the picture).
pub fn load(db: &Db, uid: &str, image_id: &str) -> Result<Doc, AppError> {
    let rows = db.query(
        "SELECT title, width, height, format, look, adjust, history, base_width, base_height, \
         head IS NULL, COALESCE(head, bytes) FROM images WHERE id = ?1 AND user_id = ?2",
        &[Value::text(image_id), Value::text(uid)],
    )?;
    let mut r = rows.into_iter().next().ok_or_else(not_found)?;
    let title = as_text(&r[0]);
    let format = as_text(&r[3]);
    let head_is_base = as_int(&r[9]) != 0;
    let buf = take_blob(&mut r[10]);
    let (raw, w, h) = if !head_is_base {
        (buf, as_int(&r[1]).max(1) as u32, as_int(&r[2]).max(1) as u32)
    } else if format == "rgba" {
        let bw = as_int(&r[7]);
        let bh = as_int(&r[8]);
        // Rows written before base sizes existed carry them in width/height.
        let (bw, bh) = if bw > 0 && bh > 0 { (bw, bh) } else { (as_int(&r[1]), as_int(&r[2])) };
        (buf, bw.max(1) as u32, bh.max(1) as u32)
    } else {
        let img = crate::editor::ops::decode(&buf)?;
        (img.get_raw_pixels(), img.get_width(), img.get_height())
    };
    crate::editor::ops::checked_layer_len(w, h)?;
    if raw.len() < (w as usize) * (h as usize) * 4 {
        return Err(AppError::Internal("stored picture is incomplete".into()));
    }
    let history = as_opt_text(&r[6]).and_then(|t| History::parse(&t)).unwrap_or_else(|| {
        let adjust = serde_json::from_str::<Map<String, Json>>(&as_text(&r[5])).unwrap_or_default();
        History::fresh(adjust, as_opt_text(&r[4]))
    });
    Ok(Doc { title, raw, w, h, live: history.head.clone(), history, format })
}

/// Load for rendering only — the same as [`load`]; kept for the routes'
/// readability.
pub fn load_for_render(db: &Db, uid: &str, image_id: &str) -> Result<Doc, AppError> {
    load(db, uid, image_id)
}

fn decode_stored(buf: Vec<u8>, w: i64, h: i64, format: &str) -> Result<Pixels, AppError> {
    if format == "rgba" {
        let (w, h) = (w.max(1) as u32, h.max(1) as u32);
        crate::editor::ops::checked_layer_len(w, h)?;
        if buf.len() < (w as usize) * (h as usize) * 4 {
            return Err(AppError::Internal("stored picture is incomplete".into()));
        }
        Ok((buf, w, h))
    } else {
        let img = crate::editor::ops::decode(&buf)?;
        Ok((img.get_raw_pixels(), img.get_width(), img.get_height()))
    }
}

/// The base pixels the history replays over.
pub fn load_base(db: &Db, uid: &str, image_id: &str) -> Result<Pixels, AppError> {
    let rows = db.query(
        "SELECT base_width, base_height, width, height, format, bytes FROM images WHERE id = ?1 AND user_id = ?2",
        &[Value::text(image_id), Value::text(uid)],
    )?;
    let mut r = rows.into_iter().next().ok_or_else(not_found)?;
    let (mut w, mut h) = (as_int(&r[0]), as_int(&r[1]));
    if w <= 0 || h <= 0 {
        w = as_int(&r[2]);
        h = as_int(&r[3]);
    }
    let format = as_text(&r[4]);
    decode_stored(take_blob(&mut r[5]), w, h, &format)
}

/// The untouched upload (the base when a legacy row has none).
pub fn load_original(db: &Db, uid: &str, image_id: &str) -> Result<Pixels, AppError> {
    let rows = db.query(
        "SELECT orig_width, orig_height, format, length(original), original FROM images WHERE id = ?1 AND user_id = ?2",
        &[Value::text(image_id), Value::text(uid)],
    )?;
    let mut r = rows.into_iter().next().ok_or_else(not_found)?;
    if as_int(&r[3]) <= 0 {
        return load_base(db, uid, image_id);
    }
    let format = as_text(&r[2]);
    decode_stored(take_blob(&mut r[4]), as_int(&r[0]), as_int(&r[1]), &format)
}

/* ── Rendering ──────────────────────────────────────────────────── */

/// The picture as shown and exported: objects over look over dials.
pub fn visible(d: &Doc) -> Result<Vec<u8>, AppError> {
    history::render_visible(&d.raw, d.w, d.h, &d.live, 1.0)
}

/// Pixels with the live dials applied, **no look and no objects**: the source
/// the look-preview strip renders each look over.
pub fn settings_base(d: &Doc) -> Result<Vec<u8>, AppError> {
    history::render_tone(&d.raw, d.w, d.h, &d.live.settings, None)
}

/// A dial update rendered over a reduced copy of the picture (`scale` =
/// reduced side / full side): pixel-sized dials and objects scale with it.
/// The returned settings are the real ones.
pub fn preview_settings(
    raw: &[u8],
    size: (u32, u32),
    mut live: Live,
    update: &Map<String, Json>,
    scale: f64,
) -> Result<EditResult, AppError> {
    merge_settings(&mut live.settings, update);
    let real = live.settings.clone();
    let mut scaled = live.clone();
    if let Some(radius) = scaled.settings.get("blur").and_then(|v| v.as_f64()) {
        let reduced = radius * scale;
        if reduced < 0.5 {
            scaled.settings.remove("blur");
        } else {
            scaled.settings.insert("blur".into(), json!(reduced));
        }
    }
    let out = history::render_visible(raw, size.0, size.1, &scaled, scale)?;
    Ok(EditResult {
        raw: out,
        w: size.0,
        h: size.1,
        look: live.look.clone(),
        adjust: Json::Object(real),
        objects: Vec::new(),
        history: Json::Null,
    })
}

fn merge_settings(settings: &mut Map<String, Json>, update: &Map<String, Json>) {
    for key in DIAL_ORDER {
        if let Some(v) = update.get(*key) {
            let n = v.as_f64().unwrap_or(0.0);
            if n.abs() < 1e-9 {
                settings.remove(*key);
            } else {
                settings.insert((*key).to_string(), json!(n));
            }
        }
    }
}

/* ── Applying requests ──────────────────────────────────────────── */

fn op_name(op: &Json) -> String {
    op.get("op").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase()
}

fn has_reset(ops: &[Json]) -> bool {
    ops.iter().any(|o| op_name(o) == "reset")
}

/// Everything a request may need, loaded up front so [`compute`] never
/// touches the database.
pub struct Inputs {
    pub doc: Doc,
    pub key: String,
    pub base: Option<Pixels>,
    pub original: Option<Pixels>,
}

/// Load the document and, when the request may need them, the base (undo,
/// folding, a legacy row) and the original upload (a reset now or in the
/// entries an undo replays).
pub fn gather(db: &Db, uid: &str, image_id: &str, ops: &[Json]) -> Result<Inputs, AppError> {
    let doc = load(db, uid, image_id)?;
    let navigates = ops.iter().any(history::is_navigation);
    let batches = ops.iter().filter(|o| !history::is_navigation(o)).count();
    let legacy = doc.format != "rgba";
    let may_fold = doc.history.pos + batches > history::MAX_ENTRIES;
    let need_base = navigates || may_fold || legacy;
    let entries_reset = doc.history.entries.iter().any(|e| has_reset(&e.ops));
    let need_original = has_reset(ops) || legacy || ((navigates || may_fold) && entries_reset);
    let base = if need_base { Some(load_base(db, uid, image_id)?) } else { None };
    let original = if need_original { Some(load_original(db, uid, image_id)?) } else { None };
    Ok(Inputs { doc, key: format!("{uid}/{image_id}"), base, original })
}

/// The result of [`compute`], ready to [`persist`].
pub struct Outcome {
    pub state: State,
    pub history: History,
    /// New base after a fold.
    pub new_base: Option<Pixels>,
    /// A legacy row's buffers, decoded, to rewrite as raw RGBA.
    pub legacy: Option<(Pixels, Pixels)>,
    pub result: EditResult,
}

/// Run a request: batches of ops become history entries, `undo` / `redo`
/// (optional `steps`) move the position. Pure: no database access.
pub fn compute(inputs: Inputs, ops: &[Json]) -> Result<Outcome, AppError> {
    let Inputs { doc, key, base, original } = inputs;
    let legacy_format = doc.format != "rgba";
    let mut history = doc.history;
    let mut state = State { raw: doc.raw, w: doc.w, h: doc.h, live: doc.live };
    let mut base = base;
    let mut new_base: Option<Pixels> = None;
    let missing = || AppError::Internal("the picture's history needs data that was not loaded".into());
    let original_px = original.clone();
    let mut orig_fn = || original_px.clone().ok_or_else(missing);
    let now = history::now_ms();

    let mut i = 0;
    while i < ops.len() {
        if history::is_navigation(&ops[i]) {
            let op = &ops[i];
            let steps = op.get("steps").and_then(|v| v.as_u64()).unwrap_or(1).clamp(1, 1000) as usize;
            if op_name(op) == "undo" {
                if !history.can_undo() {
                    return Err(AppError::BadRequest("nothing to undo".into()));
                }
                history.pos = history.pos.saturating_sub(steps);
                let b = base.clone();
                let mut base_fn = || b.clone().ok_or_else(missing);
                state = history::state_at(&key, &history, history.pos, &mut base_fn, &mut orig_fn)?;
            } else {
                if !history.can_redo() {
                    return Err(AppError::BadRequest("nothing to redo".into()));
                }
                let mut ids = history.next_id;
                for _ in 0..steps {
                    if !history.can_redo() {
                        break;
                    }
                    let e = history.entries[history.pos].ops.clone();
                    history::apply_entry(&mut state, &e, &mut ids, &mut orig_fn)?;
                    history.pos += 1;
                }
            }
            i += 1;
            continue;
        }
        let start = i;
        while i < ops.len() && !history::is_navigation(&ops[i]) {
            i += 1;
        }
        let batch = &ops[start..i];
        let norm = history::apply_entry(&mut state, batch, &mut history.next_id, &mut orig_fn)?;
        history::record(&mut history, norm, now);
        let b = base.clone();
        let mut base_fn = || b.clone().ok_or_else(missing);
        if let Some(folded) = history::fold(&mut history, &mut base_fn, &mut orig_fn)? {
            let px = (folded.raw, folded.w, folded.h);
            base = Some(px.clone());
            new_base = Some(px);
        }
    }
    history.head = state.live.clone();
    history::remember(&key, &history, history.pos, &state);

    let legacy = if legacy_format {
        match (base.clone(), original.clone()) {
            (Some(b), Some(o)) => Some((new_base.clone().unwrap_or(b), o)),
            _ => None,
        }
    } else {
        None
    };
    let raw = history::render_visible(&state.raw, state.w, state.h, &state.live, 1.0)?;
    let result = EditResult {
        raw,
        w: state.w,
        h: state.h,
        look: state.live.look.clone(),
        adjust: Json::Object(state.live.settings.clone()),
        objects: crate::editor::overlay::describe(&state.live.objects),
        history: history.summary(),
    };
    Ok(Outcome { state, history, new_base, legacy, result })
}

/// Write an outcome back: head pixels, history, the mirrored live columns
/// and, after a fold or for a legacy row, the base (and original).
pub fn persist(db: &Db, uid: &str, image_id: &str, out: &Outcome) -> Result<(), AppError> {
    crate::editor::ops::checked_layer_len(out.state.w, out.state.h)?;
    // The working pixels change: a kept dial-drag preview is of the old ones.
    crate::editor::preview::invalidate();
    let live = &out.history.head;
    let adjust = if live.settings.is_empty() {
        Value::Null
    } else {
        Value::text(serde_json::to_string(&live.settings).unwrap_or_else(|_| "{}".into()))
    };
    let look = live.look.clone().map(Value::text).unwrap_or(Value::Null);
    let changed = db.execute(
        "UPDATE images SET head = ?1, width = ?2, height = ?3, history = ?4, adjust = ?5, look = ?6, \
         updated_at = datetime('now') WHERE id = ?7 AND user_id = ?8",
        &[
            Value::blob(out.state.raw.clone()),
            Value::Int(out.state.w as i64),
            Value::Int(out.state.h as i64),
            Value::text(out.history.to_text()),
            adjust,
            look,
            Value::text(image_id),
            Value::text(uid),
        ],
    )?;
    if changed == 0 {
        return Err(not_found());
    }
    if let Some((base, original)) = &out.legacy {
        db.execute(
            "UPDATE images SET bytes = ?1, base_width = ?2, base_height = ?3, original = ?4, \
             orig_width = ?5, orig_height = ?6, format = 'rgba' WHERE id = ?7 AND user_id = ?8",
            &[
                Value::blob(base.0.clone()),
                Value::Int(base.1 as i64),
                Value::Int(base.2 as i64),
                Value::blob(original.0.clone()),
                Value::Int(original.1 as i64),
                Value::Int(original.2 as i64),
                Value::text(image_id),
                Value::text(uid),
            ],
        )?;
    } else if let Some(base) = &out.new_base {
        db.execute(
            "UPDATE images SET bytes = ?1, base_width = ?2, base_height = ?3 WHERE id = ?4 AND user_id = ?5",
            &[
                Value::blob(base.0.clone()),
                Value::Int(base.1 as i64),
                Value::Int(base.2 as i64),
                Value::text(image_id),
                Value::text(uid),
            ],
        )?;
    }
    Ok(())
}

/// Load, run and (with `commit`) save a request on the calling thread.
pub fn apply_request(db: &Db, uid: &str, image_id: &str, ops: &[Json], commit: bool) -> Result<EditResult, AppError> {
    let inputs = gather(db, uid, image_id, ops)?;
    let out = compute(inputs, ops)?;
    if commit {
        persist(db, uid, image_id, &out)?;
    }
    Ok(out.result)
}

/// The ops a dial update becomes.
pub fn settings_request(update: &Map<String, Json>) -> Vec<Json> {
    vec![json!({ "op": "settings", "values": update })]
}

/// The preview keeps one process-wide slot; tests that write pixels or use
/// the slot take this lock so they do not clear each other's state.
#[cfg(test)]
pub(crate) static PREVIEW_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Run a migration file statement by statement (tests).
#[cfg(test)]
pub(crate) fn run_sql(db: &Db, sql: &str) {
    let code: String = sql
        .lines()
        .filter(|l| !l.trim_start().starts_with("--"))
        .collect::<Vec<_>>()
        .join("\n");
    for stmt in code.split(';').map(str::trim).filter(|s| !s.is_empty()) {
        db.execute(stmt, &[]).unwrap_or_else(|e| panic!("{stmt}: {e}"));
    }
}

#[cfg(test)]
pub(crate) fn test_db() -> Db {
    let db = Db::open("sqlite::memory:").unwrap();
    for sql in [
        include_str!("legacy_migrations/001_init.sql"),
        include_str!("legacy_migrations/002_raw_pixels.sql"),
        include_str!("legacy_migrations/003_image_layers.sql"),
        include_str!("legacy_migrations/004_selection.sql"),
        include_str!("legacy_migrations/005_minimal_layers.sql"),
        include_str!("legacy_migrations/006_drop_layers.sql"),
        include_str!("legacy_migrations/007_look.sql"),
        include_str!("legacy_migrations/008_adjust.sql"),
        include_str!("legacy_migrations/009_blobs_last.sql"),
    ] {
        run_sql(&db, sql);
    }
    db
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flat(w: u32, h: u32, v: u8) -> Vec<u8> {
        [v, v, v, 255].repeat((w * h) as usize)
    }

    /// A row as the editor wrote it before histories, then migrated.
    fn legacy_db() -> Db {
        let db = test_db();
        db.execute(
            "INSERT INTO images (id, user_id, title, width, height, bytes, original, format, orig_width, orig_height, adjust, look) \
             VALUES ('i', 'u', 'Pic', 4, 2, ?1, ?2, 'rgba', 2, 2, ?3, 'noir')",
            &[Value::blob(flat(4, 2, 90)), Value::blob(flat(2, 2, 10)), Value::text(r#"{"brightness": 20}"#)],
        )
        .unwrap();
        run_sql(&db, include_str!("legacy_migrations/010_history.sql"));
        db
    }

    #[test]
    fn a_row_from_before_histories_keeps_its_dials_and_look() {
        let db = legacy_db();
        let d = load(&db, "u", "i").unwrap();
        assert_eq!((d.w, d.h), (4, 2));
        assert_eq!(d.look(), Some("noir"));
        assert_eq!(d.live.settings.get("brightness"), Some(&json!(20)));
        assert_eq!(d.history.entries.len(), 0);
        assert_ne!(visible(&d).unwrap(), d.raw, "dials and look render");
        assert!(load(&db, "someone-else", "i").is_err());
    }

    #[test]
    fn edits_undo_and_redo_through_the_database() {
        let _guard = PREVIEW_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        crate::editor::history::forget_all();
        let db = legacy_db();
        let shown = visible(&load(&db, "u", "i").unwrap()).unwrap();

        let r = apply_request(&db, "u", "i", &[json!({"op": "crop", "x": 0, "y": 0, "width": 2, "height": 2})], true).unwrap();
        assert_eq!((r.w, r.h), (2, 2));
        assert_eq!(r.look, None, "the crop baked the look");
        let r = apply_request(&db, "u", "i", &[json!({"op": "text", "text": "x", "x": 0, "y": 0, "size": 8})], true);
        // Text needs an installed font; skip that step on a machine without.
        let with_text = r.is_ok();
        assert_eq!(r.map(|r| r.history["length"].as_u64()).unwrap_or(Some(2)), Some(2));

        crate::editor::history::forget_all(); // force a replay from the base
        let r = apply_request(&db, "u", "i", &[json!({"op": "undo", "steps": if with_text { 2 } else { 1 }})], true).unwrap();
        assert_eq!((r.w, r.h), (4, 2));
        assert_eq!(r.raw, shown, "undo restores exactly what was shown");
        assert_eq!(r.look.as_deref(), Some("noir"));
        assert!(apply_request(&db, "u", "i", &[json!({"op": "undo"})], true).is_err(), "nothing left to undo");

        let r = apply_request(&db, "u", "i", &[json!({"op": "redo"})], true).unwrap();
        assert_eq!((r.w, r.h), (2, 2));
        let d = load(&db, "u", "i").unwrap();
        assert_eq!(d.history.pos, 1);
        assert_eq!((d.w, d.h), (2, 2));

        // Reset is an undoable entry too.
        let r = apply_request(&db, "u", "i", &[json!({"op": "reset"})], true).unwrap();
        assert_eq!(r.raw, flat(2, 2, 10));
        let r = apply_request(&db, "u", "i", &[json!({"op": "undo"})], true).unwrap();
        assert_eq!((r.w, r.h), (2, 2));
        assert_ne!(r.raw, flat(2, 2, 10));
    }

    #[test]
    fn a_dial_commit_is_an_entry_and_a_preview_is_not() {
        let _guard = PREVIEW_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let db = legacy_db();
        let update: Map<String, Json> = serde_json::from_str(r#"{"contrast": 30}"#).unwrap();
        let r = apply_request(&db, "u", "i", &settings_request(&update), false).unwrap();
        assert_eq!(r.adjust["contrast"], json!(30.0));
        assert_eq!(load(&db, "u", "i").unwrap().history.entries.len(), 0, "a preview writes nothing");
        apply_request(&db, "u", "i", &settings_request(&update), true).unwrap();
        let d = load(&db, "u", "i").unwrap();
        assert_eq!(d.history.entries.len(), 1);
        assert_eq!(d.live.settings.get("contrast"), Some(&json!(30.0)));
        assert_eq!(d.live.settings.get("brightness"), Some(&json!(20)));
    }

    #[test]
    fn a_legacy_png_row_is_rewritten_as_raw_pixels_on_its_first_edit() {
        let _guard = PREVIEW_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let db = test_db();
        let png = crate::editor::ops::encode_png(&flat(3, 3, 60), 3, 3);
        db.execute(
            "INSERT INTO images (id, user_id, title, width, height, bytes, original) VALUES ('p', 'u', 'Old', 3, 3, ?1, ?1)",
            &[Value::blob(png)],
        )
        .unwrap();
        run_sql(&db, include_str!("legacy_migrations/010_history.sql"));
        let d = load(&db, "u", "p").unwrap();
        assert_eq!(d.raw, flat(3, 3, 60));
        apply_request(&db, "u", "p", &[json!({"op": "invert"})], true).unwrap();
        let rows = db.query("SELECT format, length(bytes) FROM images WHERE id = 'p'", &[]).unwrap();
        assert_eq!(as_text(&rows[0][0]), "rgba");
        assert_eq!(as_int(&rows[0][1]), 36);
        let r = apply_request(&db, "u", "p", &[json!({"op": "undo"})], true).unwrap();
        assert_eq!(r.raw, flat(3, 3, 60));
    }

    #[test]
    fn a_dial_step_over_a_reduced_copy_matches_the_full_render_and_saving_pixels_drops_it() {
        let _guard = PREVIEW_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let db = test_db();
        run_sql(&db, include_str!("legacy_migrations/010_history.sql"));
        // A flat 2000x1000 picture: reduced or not, every pixel renders alike.
        let (w, h) = (2000u32, 1000u32);
        let flat_px = flat(w, h, 120);
        db.execute(
            "INSERT INTO images (id, user_id, title, width, height, base_width, base_height, bytes, original, format, orig_width, orig_height, adjust) \
             VALUES ('i', 'u', 'Pic', ?1, ?2, ?1, ?2, ?3, ?3, 'rgba', ?1, ?2, ?4)",
            &[Value::Int(w as i64), Value::Int(h as i64), Value::blob(flat_px.clone()), Value::text(r#"{"contrast": 10}"#)],
        )
        .unwrap();
        let step: Map<String, Json> = serde_json::from_str(r#"{"brightness": 40}"#).unwrap();
        let full = apply_request(&db, "u", "i", &settings_request(&step), false).unwrap();

        let meta = crate::editor::preview::meta(&db, "u", "i").unwrap().expect("rgba row");
        let size = crate::editor::preview::preview_size(meta.w, meta.h, 500).unwrap();
        assert_eq!(size, (500, 250));
        let generation = crate::editor::preview::generation();
        let reduced = crate::editor::preview::reduce("u", "i", flat_px.clone(), (w, h), size, generation).unwrap();
        let small = crate::editor::preview::render(&reduced, size, (w, h), meta, &step).unwrap();
        assert_eq!((small.w, small.h), size);
        assert_eq!(small.adjust, full.adjust, "the real settings travel with a preview");
        assert_eq!(&small.raw[..4], &full.raw[..4], "same colour as the full render");
        assert_ne!(&small.raw[..4], &flat_px[..4]);

        assert!(crate::editor::preview::cached("u", "i", (w, h), size).is_some());
        apply_request(&db, "u", "i", &[json!({"op": "invert"})], true).unwrap();
        assert!(crate::editor::preview::cached("u", "i", (w, h), size).is_none(), "an edit drops the reduced copy");
    }
}
