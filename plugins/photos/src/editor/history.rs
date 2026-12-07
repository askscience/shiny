//! Edit history — the source of truth of a picture.
//!
//! A document is a **base** (pixels in `images.bytes` plus the live state
//! they start with) and an ordered list of **entries**, each one user action
//! (a dial commit, a look pick, a crop, a text box, a stroke, an AI batch…)
//! stored as the normalised operations it ran. `pos` counts the entries in
//! effect: undo steps it back, redo forward, and a new action drops the
//! entries past it. Replaying the entries over the base always gives the
//! same picture, so nothing is ever lost until an entry falls off the end of
//! the list (it is then folded into the base).
//!
//! Replaying keeps three kinds of live state next to the pixels:
//! * `settings` — the dial values (rendered over the pixels, never baked
//!   until a destructive op follows);
//! * `look` — the selected look (a lone `look` op in an entry);
//! * `objects` — text, strokes and shapes, drawn on top (see `overlay.rs`).
//!
//! The rendered picture is `objects(look(settings(pixels)))`. A destructive
//! op (a one-click, a filter, geometry, a look inside a batch) first bakes
//! `settings` and `look` into the pixels, as the editor always has; objects
//! stay objects and follow geometry, until `flatten` bakes them too.
//!
//! The pixels at `pos` are cached in `images.head` (and the live state in the
//! history's `head`), so drawing the picture never replays; only undo does,
//! from the nearest kept snapshot.

use std::collections::hash_map::DefaultHasher;
use std::collections::VecDeque;
use std::hash::{Hash, Hasher};
use std::sync::Mutex;

use photon_rs::PhotonImage;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use shiny_plugin_sdk::errors::AppError;

use crate::editor::{geometry, overlay};

/// Entries kept before the oldest ones are folded into the base.
pub const MAX_ENTRIES: usize = 50;
/// Consecutive changes of the same dial or object within this window merge
/// into one entry (a dial nudged with the arrow keys, a caption typed).
pub const COALESCE_MS: i64 = 2000;

/// The dial keys, in render order (mirrors the window's dial specs).
pub const DIAL_ORDER: &[&str] = &[
    "brightness", "contrast", "exposure", "vibrance", "saturation", "blur", "sharpen", "vignette",
];

/// Live state carried next to the pixels.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Live {
    #[serde(default)]
    pub settings: Map<String, Value>,
    #[serde(default)]
    pub look: Option<String>,
    #[serde(default)]
    pub objects: Vec<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Entry {
    pub ops: Vec<Value>,
    #[serde(default)]
    pub label: String,
    /// Commit time, ms since the epoch (for coalescing only).
    #[serde(default)]
    pub at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct History {
    #[serde(default)]
    pub base: Live,
    #[serde(default)]
    pub entries: Vec<Entry>,
    #[serde(default)]
    pub pos: usize,
    /// Next object id number ("o7").
    #[serde(default = "one")]
    pub next_id: u64,
    /// Bumped whenever the base pixels change (a fold), so kept snapshots of
    /// the old base are not reused.
    #[serde(default)]
    pub base_gen: u64,
    /// Live state at `pos` (mirrors the pixels in `images.head`).
    #[serde(default)]
    pub head: Live,
}

fn one() -> u64 {
    1
}

impl History {
    /// A history for a picture with no entries yet (a new upload, or a row
    /// from before histories: its dials and look become the base state).
    pub fn fresh(settings: Map<String, Value>, look: Option<String>) -> History {
        let base = Live { settings, look, objects: Vec::new() };
        History { head: base.clone(), base, entries: Vec::new(), pos: 0, next_id: 1, base_gen: 0 }
    }

    pub fn parse(text: &str) -> Option<History> {
        let mut h: History = serde_json::from_str(text).ok()?;
        h.pos = h.pos.min(h.entries.len());
        Some(h)
    }

    pub fn to_text(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| "{}".into())
    }

    pub fn can_undo(&self) -> bool {
        self.pos > 0
    }

    pub fn can_redo(&self) -> bool {
        self.pos < self.entries.len()
    }

    /// What the window and the agent see: position, length and the labels.
    pub fn summary(&self) -> Value {
        json!({
            "pos": self.pos,
            "length": self.entries.len(),
            "can_undo": self.can_undo(),
            "can_redo": self.can_redo(),
            "undo_label": self.pos.checked_sub(1).and_then(|i| self.entries.get(i)).map(|e| e.label.clone()),
            "redo_label": self.entries.get(self.pos).map(|e| e.label.clone()),
            "labels": self.entries.iter().map(|e| e.label.clone()).collect::<Vec<_>>(),
        })
    }
}

/// Pixels plus live state at some point of the history.
#[derive(Clone)]
pub struct State {
    pub raw: Vec<u8>,
    pub w: u32,
    pub h: u32,
    pub live: Live,
}

/// Loads the untouched upload when a `reset` needs it.
pub type OriginalFn<'a> = dyn FnMut() -> Result<(Vec<u8>, u32, u32), AppError> + 'a;

/* ── Rendering live state ───────────────────────────────────────── */

/// Translate one dial value into the engine op it drives.
pub fn dial_op(key: &str, v: f64) -> Option<Value> {
    Some(match key {
        "brightness" => json!({ "op": "brightness", "amount": v.clamp(-255.0, 255.0) }),
        "contrast" => json!({ "op": "contrast", "amount": v.clamp(-255.0, 255.0) }),
        "exposure" => json!({ "op": "exposure", "exposure": v.clamp(-3.0, 3.0) }),
        "vibrance" => json!({ "op": "vibrance", "amount": v.clamp(-100.0, 100.0) }),
        "saturation" => json!({ "op": "hue_saturation", "saturation": v.clamp(-100.0, 100.0) }),
        "blur" => json!({ "op": "blur", "radius": v.clamp(0.0, 100.0) }),
        "sharpen" => json!({ "op": "sharpen", "radius": 1, "amount": (v / 100.0).clamp(0.0, 5.0) }),
        "vignette" => json!({ "op": "vignette", "amount": v.clamp(0.0, 100.0) }),
        _ => return None,
    })
}

/// The op batch a settings map renders to (zero/absent keys skipped).
pub fn settings_ops(settings: &Map<String, Value>) -> Vec<Value> {
    DIAL_ORDER
        .iter()
        .filter_map(|key| {
            let v = settings.get(*key).and_then(|v| v.as_f64())?;
            if v.abs() < 1e-9 {
                return None;
            }
            dial_op(key, v)
        })
        .collect()
}

/// Pixels with the dial settings and the look rendered (no objects).
pub fn render_tone(raw: &[u8], w: u32, h: u32, settings: &Map<String, Value>, look: Option<&str>) -> Result<Vec<u8>, AppError> {
    let ops = settings_ops(settings);
    if ops.is_empty() && look.is_none() {
        return Ok(raw.to_vec());
    }
    let mut img = PhotonImage::new(raw.to_vec(), w, h);
    for (i, op) in ops.iter().enumerate() {
        crate::editor::ops::apply_pixel_op(&mut img, op, i + 1)?;
    }
    if let Some(key) = look {
        crate::editor::looks::apply(&mut img, key).map_err(AppError::BadRequest)?;
    }
    Ok(img.get_raw_pixels())
}

/// The picture as shown and exported: objects over look over settings.
/// `zoom` scales the objects for a reduced preview of the pixels.
pub fn render_visible(raw: &[u8], w: u32, h: u32, live: &Live, zoom: f64) -> Result<Vec<u8>, AppError> {
    let mut out = render_tone(raw, w, h, &live.settings, live.look.as_deref())?;
    overlay::render(&mut out, w, h, &live.objects, zoom);
    Ok(out)
}

/// Bake the dial settings and the look into the pixels.
fn bake_tone(state: &mut State) -> Result<(), AppError> {
    if state.live.settings.is_empty() && state.live.look.is_none() {
        return Ok(());
    }
    state.raw = render_tone(&state.raw, state.w, state.h, &state.live.settings, state.live.look.as_deref())?;
    state.live.settings.clear();
    state.live.look = None;
    Ok(())
}

/* ── Applying one entry ─────────────────────────────────────────── */

fn op_name(op: &Value) -> String {
    op.get("op").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase()
}

/// True for the history-navigation ops the caller handles itself.
pub fn is_navigation(op: &Value) -> bool {
    matches!(op_name(op).as_str(), "undo" | "redo")
}

fn find_object<'a>(objects: &'a mut [Value], id: &str) -> Option<&'a mut Value> {
    objects.iter_mut().find(|o| o.get("id").and_then(|v| v.as_str()) == Some(id))
}

fn id_param(op: &Value) -> Option<String> {
    op.get("id")
        .and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| format!("o{n}"))))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

const ADD_OPS: &[&str] = &[
    "text", "draw", "stroke", "shape", "arrow", "rectangle", "rect", "ellipse", "circle", "line",
];

/// Apply one entry's ops to `state`, returning them normalised (object ops
/// become `add` / `set` / `delete` with ids and pixel coordinates, dial
/// updates `settings` with a full `values` map) so a replay is exact.
/// Replaying normalised ops normalises them to themselves.
pub fn apply_entry(
    state: &mut State,
    ops: &[Value],
    next_id: &mut u64,
    original: &mut OriginalFn<'_>,
) -> Result<Vec<Value>, AppError> {
    let lone_look = ops.len() == 1 && op_name(&ops[0]) == "look";
    let mut out = Vec::with_capacity(ops.len());
    for (i, op) in ops.iter().enumerate() {
        let name = op_name(op);
        let idx = i + 1;
        let err = |m: String| AppError::BadRequest(format!("operation {idx} (\"{name}\"): {m}"));
        match name.as_str() {
            "" => return Err(err("each operation needs an \"op\" name".into())),
            "undo" | "redo" => return Err(err("undo and redo cannot be mixed into a batch here".into())),
            "reset" => {
                let (raw, w, h) = original()?;
                *state = State { raw, w, h, live: Live::default() };
                out.push(json!({ "op": "reset" }));
            }
            "settings" => {
                let values = op.get("values").and_then(|v| v.as_object()).cloned().unwrap_or_else(|| {
                    op.as_object().cloned().unwrap_or_default()
                });
                let mut norm = Map::new();
                for key in DIAL_ORDER {
                    if let Some(v) = values.get(*key) {
                        let n = v.as_f64().unwrap_or(0.0);
                        norm.insert((*key).to_string(), json!(n));
                        if n.abs() < 1e-9 {
                            state.live.settings.remove(*key);
                        } else {
                            state.live.settings.insert((*key).to_string(), json!(n));
                        }
                    }
                }
                out.push(json!({ "op": "settings", "values": norm }));
            }
            "look" if lone_look => {
                let n = op.get("name").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty());
                match n {
                    Some(n) => {
                        let look = crate::editor::looks::find(n).ok_or_else(|| {
                            let keys: Vec<&str> = crate::editor::looks::LOOKS.iter().map(|l| l.key).collect();
                            err(format!("unknown look \"{n}\": choose one of {}", keys.join(", ")))
                        })?;
                        state.live.look = Some(look.key.to_string());
                        out.push(json!({ "op": "look", "name": look.key }));
                    }
                    None => {
                        state.live.look = None;
                        out.push(json!({ "op": "look" }));
                    }
                }
            }
            "add" => {
                let obj = op.get("object").cloned().ok_or_else(|| err("object required".into()))?;
                let id = obj.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if id.is_empty() || state.live.objects.iter().any(|o| o.get("id").and_then(|v| v.as_str()) == Some(&id)) {
                    return Err(err("the object needs a new id".into()));
                }
                push_object(state, obj.clone()).map_err(&err)?;
                out.push(json!({ "op": "add", "object": obj }));
            }
            n if ADD_OPS.contains(&n) => {
                let id = format!("o{}", *next_id);
                *next_id += 1;
                let obj = match n {
                    "text" => overlay::text_object(op, &id, state.w, state.h),
                    "draw" | "stroke" => overlay::stroke_object(op, &id, state.w, state.h),
                    other => overlay::shape_object(op, other, &id, state.w, state.h),
                }
                .map_err(&err)?;
                push_object(state, obj.clone()).map_err(&err)?;
                out.push(json!({ "op": "add", "object": obj }));
            }
            "set" => {
                let obj = op.get("object").cloned().ok_or_else(|| err("object required".into()))?;
                let id = obj.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let slot = find_object(&mut state.live.objects, &id).ok_or_else(|| err(format!("no object \"{id}\"")))?;
                *slot = obj.clone();
                out.push(json!({ "op": "set", "object": obj }));
            }
            "update" | "edit" | "move" => {
                let id = id_param(op).ok_or_else(|| err("id required (see the objects image_get lists)".into()))?;
                let (w, h) = (state.w, state.h);
                let slot = find_object(&mut state.live.objects, &id).ok_or_else(|| err(format!("no object \"{id}\"")))?;
                let dx = op.get("dx").and_then(|v| v.as_f64());
                let dy = op.get("dy").and_then(|v| v.as_f64());
                if dx.is_some() || dy.is_some() {
                    overlay::translate(slot, dx.unwrap_or(0.0), dy.unwrap_or(0.0));
                }
                overlay::update_object(slot, op, w, h).map_err(&err)?;
                out.push(json!({ "op": "set", "object": slot.clone() }));
            }
            "delete" | "erase" | "remove" => {
                let mut ids: Vec<String> = Vec::new();
                if op.get("all").and_then(|v| v.as_bool()) == Some(true) {
                    ids = state.live.objects.iter().filter_map(|o| o.get("id").and_then(|v| v.as_str()).map(str::to_string)).collect();
                } else if let Some(arr) = op.get("ids").and_then(|v| v.as_array()) {
                    ids = arr.iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
                } else if let Some(id) = id_param(op) {
                    ids.push(id);
                }
                if ids.is_empty() {
                    return Err(err("id, ids or all:true required".into()));
                }
                for id in &ids {
                    if !state.live.objects.iter().any(|o| o.get("id").and_then(|v| v.as_str()) == Some(id)) {
                        return Err(err(format!("no object \"{id}\"")));
                    }
                }
                state.live.objects.retain(|o| !ids.iter().any(|id| o.get("id").and_then(|v| v.as_str()) == Some(id)));
                out.push(json!({ "op": "delete", "ids": ids }));
            }
            "flatten" => {
                bake_tone(state)?;
                let objects = std::mem::take(&mut state.live.objects);
                overlay::render(&mut state.raw, state.w, state.h, &objects, 1.0);
                out.push(json!({ "op": "flatten" }));
            }
            n if geometry::is_geometry(n) => {
                bake_tone(state)?;
                let img = PhotonImage::new(std::mem::take(&mut state.raw), state.w, state.h);
                let res = geometry::apply(&img, n, op);
                let (next, map) = match res {
                    Ok(Some(r)) => r,
                    Ok(None) => unreachable!("is_geometry names a geometry op"),
                    Err(m) => {
                        state.raw = img.get_raw_pixels();
                        return Err(err(m));
                    }
                };
                state.w = next.get_width();
                state.h = next.get_height();
                state.raw = next.get_raw_pixels();
                for obj in state.live.objects.iter_mut() {
                    overlay::transform(obj, &map);
                }
                out.push(op.clone());
            }
            _ => {
                // Every other op edits the pixels: bake the live tone first.
                bake_tone(state)?;
                let mut img = PhotonImage::new(std::mem::take(&mut state.raw), state.w, state.h);
                crate::editor::ops::apply_pixel_op(&mut img, op, idx)?;
                state.w = img.get_width();
                state.h = img.get_height();
                state.raw = img.get_raw_pixels();
                out.push(op.clone());
            }
        }
    }
    Ok(out)
}

fn push_object(state: &mut State, obj: Value) -> Result<(), String> {
    if state.live.objects.len() >= overlay::MAX_OBJECTS {
        return Err(format!("a picture holds at most {} objects; flatten some first", overlay::MAX_OBJECTS));
    }
    state.live.objects.push(obj);
    Ok(())
}

/// A short English label for an entry (shown as the undo/redo hint).
pub fn label_for(ops: &[Value]) -> String {
    let first = ops.first().map(op_name).unwrap_or_default();
    let label = match first.as_str() {
        "settings" => {
            let keys: Vec<String> = ops[0]
                .get("values")
                .and_then(|v| v.as_object())
                .map(|m| m.keys().cloned().collect())
                .unwrap_or_default();
            if keys.len() == 1 { keys[0].clone() } else { "adjust".into() }
        }
        "add" => ops[0]
            .get("object")
            .and_then(|o| o.get("kind"))
            .and_then(|v| v.as_str())
            .map(|k| match k {
                "stroke" => "draw".to_string(),
                "shape" => ops[0]["object"]["shape"].as_str().unwrap_or("shape").to_string(),
                other => other.to_string(),
            })
            .unwrap_or_else(|| "add".into()),
        "set" => "edit".into(),
        "look" => match ops[0].get("name").and_then(|v| v.as_str()) {
            Some(n) => format!("look {n}"),
            None => "clear look".into(),
        },
        other => other.replace('_', " "),
    };
    if ops.len() > 1 {
        format!("{label} +{}", ops.len() - 1)
    } else {
        label
    }
}

/// The key two entries must share to merge: one dial key, or one object.
fn coalesce_key(ops: &[Value]) -> Option<String> {
    if ops.len() != 1 {
        return None;
    }
    let op = &ops[0];
    match op_name(op).as_str() {
        "settings" => {
            let m = op.get("values")?.as_object()?;
            (m.len() == 1).then(|| format!("settings:{}", m.keys().next().unwrap()))
        }
        "set" => Some(format!("set:{}", op.get("object")?.get("id")?.as_str()?)),
        _ => None,
    }
}

/// Record a normalised entry at `pos`, dropping any redo tail; merge it into
/// the previous entry when both change the same dial or object in quick
/// succession (`now` in ms). Returns true when it merged.
pub fn record(history: &mut History, ops: Vec<Value>, now: i64) -> bool {
    history.entries.truncate(history.pos);
    if let (Some(last), Some(key)) = (history.entries.last_mut(), coalesce_key(&ops)) {
        if coalesce_key(&last.ops).as_deref() == Some(&key) && now - last.at <= COALESCE_MS && now >= last.at {
            last.ops = ops;
            last.at = now;
            return true;
        }
    }
    let label = label_for(&ops);
    history.entries.push(Entry { ops, label, at: now });
    history.pos = history.entries.len();
    false
}

/* ── Replay and snapshots ───────────────────────────────────────── */

fn fingerprint(doc_key: &str, history: &History, pos: usize) -> u64 {
    let mut h = DefaultHasher::new();
    doc_key.hash(&mut h);
    history.base_gen.hash(&mut h);
    serde_json::to_string(&history.base).unwrap_or_default().hash(&mut h);
    for e in &history.entries[..pos.min(history.entries.len())] {
        serde_json::to_string(&e.ops).unwrap_or_default().hash(&mut h);
    }
    h.finish()
}

/// A few states the picture recently had, so an undo starts close to its
/// target instead of from the base.
static SNAPSHOTS: Mutex<VecDeque<(u64, State)>> = Mutex::new(VecDeque::new());
const MAX_SNAPSHOTS: usize = 4;

/// Keep `state` as the picture at `pos` of `history`.
pub fn remember(doc_key: &str, history: &History, pos: usize, state: &State) {
    let fp = fingerprint(doc_key, history, pos);
    if let Ok(mut s) = SNAPSHOTS.lock() {
        s.retain(|(k, _)| *k != fp);
        s.push_back((fp, state.clone()));
        while s.len() > MAX_SNAPSHOTS {
            s.pop_front();
        }
    }
}

fn recall(fp: u64) -> Option<State> {
    let s = SNAPSHOTS.lock().ok()?;
    s.iter().find(|(k, _)| *k == fp).map(|(_, st)| st.clone())
}

/// Forget every kept state (tests).
#[cfg(test)]
pub fn forget_all() {
    if let Ok(mut s) = SNAPSHOTS.lock() {
        s.clear();
    }
}

/// The state at `target` (≤ entries): from the nearest kept snapshot, else by
/// replaying from the base (`base()` loads its pixels).
pub fn state_at(
    doc_key: &str,
    history: &History,
    target: usize,
    base: &mut dyn FnMut() -> Result<(Vec<u8>, u32, u32), AppError>,
    original: &mut OriginalFn<'_>,
) -> Result<State, AppError> {
    let target = target.min(history.entries.len());
    let mut start = None;
    for p in (0..=target).rev() {
        if let Some(st) = recall(fingerprint(doc_key, history, p)) {
            start = Some((p, st));
            break;
        }
    }
    let (from, mut state) = match start {
        Some(s) => s,
        None => {
            let (raw, w, h) = base()?;
            (0, State { raw, w, h, live: history.base.clone() })
        }
    };
    let mut ids = history.next_id;
    for e in &history.entries[from..target] {
        apply_entry(&mut state, &e.ops, &mut ids, original)?;
    }
    Ok(state)
}

/// Fold the oldest entries into the base while there are more than
/// [`MAX_ENTRIES`]. Returns the new base pixels when it folded.
pub fn fold(
    history: &mut History,
    base: &mut dyn FnMut() -> Result<(Vec<u8>, u32, u32), AppError>,
    original: &mut OriginalFn<'_>,
) -> Result<Option<State>, AppError> {
    if history.entries.len() <= MAX_ENTRIES {
        return Ok(None);
    }
    let n = history.entries.len() - MAX_ENTRIES;
    let (raw, w, h) = base()?;
    let mut state = State { raw, w, h, live: history.base.clone() };
    let mut ids = history.next_id;
    for e in &history.entries[..n] {
        apply_entry(&mut state, &e.ops, &mut ids, original)?;
    }
    history.entries.drain(..n);
    history.pos = history.pos.saturating_sub(n);
    history.base = state.live.clone();
    history.base_gen += 1;
    Ok(Some(state))
}

/// Milliseconds since the epoch.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flat(w: u32, h: u32, v: u8) -> Vec<u8> {
        [v, v, v, 255].repeat((w * h) as usize)
    }

    fn no_original() -> impl FnMut() -> Result<(Vec<u8>, u32, u32), AppError> {
        || Ok((flat(2, 2, 7), 2, 2))
    }

    fn run(state: &mut State, h: &mut History, ops: Vec<Value>) {
        let mut orig = no_original();
        let norm = apply_entry(state, &ops, &mut h.next_id, &mut orig).unwrap();
        record(h, norm, 0);
        h.head = state.live.clone();
    }

    #[test]
    fn undo_replays_to_the_same_picture_and_redo_returns() {
        forget_all();
        let base = flat(8, 6, 100);
        let mut h = History::fresh(Map::new(), None);
        let mut st = State { raw: base.clone(), w: 8, h: 6, live: Live::default() };
        run(&mut st, &mut h, vec![json!({"op": "settings", "values": {"brightness": 40}})]);
        run(&mut st, &mut h, vec![json!({"op": "crop", "x": 1, "y": 1, "width": 4, "height": 3})]);
        run(&mut st, &mut h, vec![json!({"op": "line", "x1": 0, "y1": 0, "x2": 3, "y2": 2})]);
        assert_eq!((st.w, st.h), (4, 3));
        assert_eq!(h.entries.len(), 3);
        assert!(st.live.settings.is_empty(), "the crop baked the dial");
        assert_eq!(st.live.objects.len(), 1);
        assert_eq!(st.live.objects[0]["id"], json!("o1"));

        let mut base_fn = || Ok((base.clone(), 8u32, 6u32));
        let mut orig = no_original();
        let one = state_at("d", &h, 1, &mut base_fn, &mut orig).unwrap();
        assert_eq!((one.w, one.h), (8, 6));
        assert_eq!(one.live.settings.get("brightness"), Some(&json!(40.0)));
        assert_eq!(one.raw, base, "dials are not baked before the crop");
        let two = state_at("d", &h, 2, &mut base_fn, &mut orig).unwrap();
        assert_eq!(two.raw, st.raw, "same pixels by replay");
        let three = state_at("d", &h, 3, &mut base_fn, &mut orig).unwrap();
        assert_eq!(three.live, st.live, "replayed objects keep their ids");
    }

    #[test]
    fn a_new_action_after_undo_drops_the_redo_tail() {
        let mut h = History::fresh(Map::new(), None);
        let mut st = State { raw: flat(4, 4, 50), w: 4, h: 4, live: Live::default() };
        run(&mut st, &mut h, vec![json!({"op": "invert"})]);
        run(&mut st, &mut h, vec![json!({"op": "grayscale"})]);
        h.pos = 1;
        record(&mut h, vec![json!({"op": "sepia"})], 10_000);
        assert_eq!(h.entries.len(), 2);
        assert_eq!(h.entries[1].label, "sepia");
        assert!(!h.can_redo());
    }

    #[test]
    fn quick_changes_of_one_dial_merge_into_one_entry() {
        let mut h = History::fresh(Map::new(), None);
        let a = vec![json!({"op": "settings", "values": {"contrast": 1.0}})];
        let b = vec![json!({"op": "settings", "values": {"contrast": 2.0}})];
        let c = vec![json!({"op": "settings", "values": {"brightness": 2.0}})];
        assert!(!record(&mut h, a, 1000));
        assert!(record(&mut h, b.clone(), 1500));
        assert_eq!(h.entries.len(), 1);
        assert_eq!(h.entries[0].ops, b);
        assert!(!record(&mut h, c, 1600), "another dial is a new step");
        assert!(!record(&mut h, b, 9000), "a later change is a new step");
        assert_eq!(h.entries.len(), 3);
    }

    #[test]
    fn objects_can_be_edited_moved_and_erased_and_follow_a_flip() {
        let mut h = History::fresh(Map::new(), None);
        let mut st = State { raw: flat(10, 10, 0), w: 10, h: 10, live: Live::default() };
        run(&mut st, &mut h, vec![json!({"op": "rectangle", "x1": 1, "y1": 1, "x2": 3, "y2": 3})]);
        run(&mut st, &mut h, vec![json!({"op": "move", "id": "o1", "dx": 2, "dy": 0})]);
        assert_eq!(st.live.objects[0]["x1"], json!(3.0));
        assert_eq!(h.entries[1].ops[0]["op"], json!("set"));
        run(&mut st, &mut h, vec![json!({"op": "update", "id": "o1", "color": "blue", "fill": true})]);
        assert_eq!(st.live.objects[0]["fill"], json!(true));
        run(&mut st, &mut h, vec![json!({"op": "flip_h"})]);
        assert_eq!(st.live.objects[0]["x1"], json!(7.0));
        run(&mut st, &mut h, vec![json!({"op": "delete", "id": "o1"})]);
        assert!(st.live.objects.is_empty());
        let mut orig = no_original();
        let bad = apply_entry(&mut st, &[json!({"op": "delete", "id": "o9"})], &mut h.next_id, &mut orig);
        assert!(bad.is_err());
    }

    #[test]
    fn flatten_bakes_objects_into_the_pixels() {
        let mut h = History::fresh(Map::new(), None);
        let mut st = State { raw: flat(10, 10, 255), w: 10, h: 10, live: Live::default() };
        run(&mut st, &mut h, vec![json!({"op": "line", "x1": 0, "y1": 5, "x2": 10, "y2": 5, "color": "#000", "size": 2})]);
        let shown = render_visible(&st.raw, 10, 10, &st.live, 1.0).unwrap();
        run(&mut st, &mut h, vec![json!({"op": "flatten"})]);
        assert!(st.live.objects.is_empty());
        assert_eq!(st.raw, shown, "flattening keeps exactly what was shown");
    }

    #[test]
    fn a_lone_look_is_a_selection_and_a_batched_look_is_baked() {
        let mut h = History::fresh(Map::new(), None);
        let mut st = State { raw: flat(4, 4, 120), w: 4, h: 4, live: Live::default() };
        run(&mut st, &mut h, vec![json!({"op": "look", "name": "noir"})]);
        assert_eq!(st.live.look.as_deref(), Some("noir"));
        assert_eq!(st.raw, flat(4, 4, 120));
        run(&mut st, &mut h, vec![json!({"op": "look", "name": "portra"}), json!({"op": "invert"})]);
        assert!(st.live.look.is_none());
        assert_ne!(st.raw, flat(4, 4, 120));
    }

    #[test]
    fn folding_keeps_the_picture_and_the_newest_entries() {
        forget_all();
        let base = flat(4, 4, 10);
        let mut h = History::fresh(Map::new(), None);
        let mut st = State { raw: base.clone(), w: 4, h: 4, live: Live::default() };
        for i in 0..(MAX_ENTRIES + 3) {
            let key = DIAL_ORDER[i % 2];
            let v = (i % 7) as f64 + 1.0;
            let mut orig = no_original();
            let norm = apply_entry(&mut st, &[json!({"op": "settings", "values": {key: v}})], &mut h.next_id, &mut orig).unwrap();
            record(&mut h, norm, (i as i64) * 10_000);
        }
        h.head = st.live.clone();
        let mut base_fn = || Ok((base.clone(), 4u32, 4u32));
        let mut orig = no_original();
        let folded = fold(&mut h, &mut base_fn, &mut orig).unwrap().expect("folded");
        assert_eq!(h.entries.len(), MAX_ENTRIES);
        assert_eq!(h.pos, MAX_ENTRIES);
        let new_base = folded.raw.clone();
        let mut base_fn = || Ok((new_base.clone(), 4u32, 4u32));
        let again = state_at("d", &h, h.pos, &mut base_fn, &mut orig).unwrap();
        assert_eq!(again.live, st.live);
        assert_eq!(again.raw, st.raw);
    }

    #[test]
    fn reset_starts_from_the_original() {
        let mut h = History::fresh(Map::new(), None);
        let mut st = State { raw: flat(8, 8, 1), w: 8, h: 8, live: Live::default() };
        run(&mut st, &mut h, vec![json!({"op": "reset"})]);
        assert_eq!((st.w, st.h), (2, 2));
        assert_eq!(st.raw, flat(2, 2, 7));
    }
}
