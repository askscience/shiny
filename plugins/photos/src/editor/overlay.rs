//! Overlay objects: text boxes, freehand strokes and shapes.
//!
//! Objects are vector data kept beside the pixels (in the history, see
//! `history.rs`), drawn on top of the picture by this module, by the same code
//! for the window's render, the export and the agent. They stay editable
//! (move, restyle, retype, erase) until a `flatten` op bakes them in; an
//! export draws them without changing the document.
//!
//! Coordinates are picture pixels (top-left origin). Geometry ops carry the
//! objects along through [`transform`].
//!
//! Object shapes (normalised JSON, as stored):
//! * text   `{id, kind:"text", text, x, y, size, font, color, align, shadow, outline, outline_color}`
//!   (`x`,`y` = top-left of the text box; `align` places lines inside it)
//! * stroke `{id, kind:"stroke", tool:"brush"|"marker"|"highlighter", color, size, points:[[x,y],…]}`
//! * shape  `{id, kind:"shape", shape:"arrow"|"rectangle"|"ellipse"|"line", x1, y1, x2, y2, color, size, fill}`

use rusttype::{point, Scale};
use serde_json::{json, Map, Value};

use crate::editor::geometry::Affine;

/// Most objects one picture may hold.
pub const MAX_OBJECTS: usize = 500;
/// Most points one stroke may hold.
pub const MAX_POINTS: usize = 5000;
/// Longest text one box may hold.
pub const MAX_TEXT: usize = 2000;

pub const STROKE_TOOLS: &[&str] = &["brush", "marker", "highlighter"];
pub const SHAPES: &[&str] = &["arrow", "rectangle", "ellipse", "line"];

/* ── Parameters ─────────────────────────────────────────────────── */

fn num(v: Option<&Value>) -> Option<f64> {
    v.and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())))
        .filter(|n| n.is_finite())
}

/// A coordinate: pixels, or a percentage of `extent` ("25%").
fn coord(v: Option<&Value>, extent: f64) -> Option<f64> {
    let v = v?;
    if let Some(s) = v.as_str() {
        let s = s.trim();
        if let Some(p) = s.strip_suffix('%') {
            return p.trim().parse::<f64>().ok().filter(|n| n.is_finite()).map(|p| p / 100.0 * extent);
        }
    }
    num(Some(v))
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

/// Parse a colour: `#rgb`, `#rrggbb`, `#rrggbbaa` or a few plain names.
pub fn parse_color(s: &str) -> Option<[u8; 4]> {
    let s = s.trim().to_ascii_lowercase();
    let named = match s.as_str() {
        "black" => Some("#000000"),
        "white" => Some("#ffffff"),
        "red" => Some("#e53935"),
        "green" => Some("#43a047"),
        "blue" => Some("#1e88e5"),
        "yellow" => Some("#fdd835"),
        "orange" => Some("#fb8c00"),
        "purple" => Some("#8e24aa"),
        "pink" => Some("#ec407a"),
        "gray" | "grey" => Some("#9e9e9e"),
        _ => None,
    };
    let hex = named.unwrap_or(&s);
    let h = hex.strip_prefix('#')?;
    let byte = |i: usize| u8::from_str_radix(h.get(i..i + 2)?, 16).ok();
    match h.len() {
        3 => {
            let c: Vec<u8> = h
                .chars()
                .map(|c| c.to_digit(16).map(|d| (d * 17) as u8))
                .collect::<Option<Vec<u8>>>()?;
            Some([c[0], c[1], c[2], 255])
        }
        6 => Some([byte(0)?, byte(2)?, byte(4)?, 255]),
        8 => Some([byte(0)?, byte(2)?, byte(4)?, byte(6)?]),
        _ => None,
    }
}

fn color_param(op: &Value, key: &str, default: &str) -> Result<String, String> {
    match op.get(key).and_then(|v| v.as_str()) {
        None => Ok(default.to_string()),
        Some(s) => {
            let c = parse_color(s).ok_or_else(|| format!("{key} must be a colour like #ff0000"))?;
            Ok(if c[3] == 255 {
                format!("#{:02x}{:02x}{:02x}", c[0], c[1], c[2])
            } else {
                format!("#{:02x}{:02x}{:02x}{:02x}", c[0], c[1], c[2], c[3])
            })
        }
    }
}

fn color_of(obj: &Value, key: &str, default: [u8; 4]) -> [u8; 4] {
    obj.get(key).and_then(|v| v.as_str()).and_then(parse_color).unwrap_or(default)
}

fn bool_of(obj: &Value, key: &str) -> bool {
    obj.get(key).and_then(|v| v.as_bool()).unwrap_or(false)
}

fn f(obj: &Value, key: &str) -> f64 {
    num(obj.get(key)).unwrap_or(0.0)
}

/* ── Normalising ops into objects ───────────────────────────────── */

/// Build a text object from a `text` op on a `w`×`h` picture. `x`/`y` may be
/// pixels or percentages; `position` ("bottom", "top-left", "center", …)
/// places the box when they are absent.
pub fn text_object(op: &Value, id: &str, w: u32, h: u32) -> Result<Value, String> {
    let text = op
        .get("text")
        .and_then(|v| v.as_str())
        .map(|s| s.replace("\r\n", "\n"))
        .filter(|s| !s.trim().is_empty())
        .ok_or("text required: pass {\"op\":\"text\",\"text\":\"Hello\"}")?;
    if text.chars().count() > MAX_TEXT {
        return Err(format!("text is limited to {MAX_TEXT} characters"));
    }
    let (wf, hf) = (w as f64, h as f64);
    let size = num(op.get("size"))
        .unwrap_or_else(|| (wf.min(hf) * 0.07).max(12.0))
        .clamp(4.0, 2000.0);
    let font = crate::editor::fonts::resolve(op.get("font").and_then(|v| v.as_str()))
        .ok_or("no fonts are installed on this machine, so text cannot be drawn")?;
    let align = match op.get("align").and_then(|v| v.as_str()).unwrap_or("left") {
        "center" | "centre" | "middle" => "center",
        "right" | "end" => "right",
        _ => "left",
    };
    let mut obj = json!({
        "id": id,
        "kind": "text",
        "text": text,
        "size": round2(size),
        "font": font,
        "color": color_param(op, "color", "#ffffff")?,
        "align": align,
        "shadow": bool_of(op, "shadow"),
        "outline": bool_of(op, "outline"),
        "outline_color": color_param(op, "outline_color", "#000000")?,
    });
    let (bw, bh) = text_box(&obj).unwrap_or((size * text.len() as f64 * 0.5, size * 1.2));
    let x = coord(op.get("x"), wf);
    let y = coord(op.get("y"), hf);
    let (x, y) = match (x, y) {
        (Some(x), Some(y)) => (x, y),
        _ => {
            let margin = wf.min(hf) * 0.04;
            let pos = op.get("position").and_then(|v| v.as_str()).unwrap_or("center").to_ascii_lowercase();
            let px = if pos.contains("left") {
                margin
            } else if pos.contains("right") {
                wf - bw - margin
            } else {
                (wf - bw) / 2.0
            };
            let py = if pos.contains("top") {
                margin
            } else if pos.contains("bottom") {
                hf - bh - margin
            } else {
                (hf - bh) / 2.0
            };
            (x.unwrap_or(px), y.unwrap_or(py))
        }
    };
    obj["x"] = json!(round2(x));
    obj["y"] = json!(round2(y));
    Ok(obj)
}

/// Build a stroke from a `draw` op.
pub fn stroke_object(op: &Value, id: &str, w: u32, h: u32) -> Result<Value, String> {
    let tool = op.get("tool").and_then(|v| v.as_str()).unwrap_or("brush").to_ascii_lowercase();
    let tool = match tool.as_str() {
        "pen" | "brush" => "brush",
        "marker" => "marker",
        "highlighter" | "highlight" => "highlighter",
        other => return Err(format!("unknown drawing tool \"{other}\": use brush, marker or highlighter")),
    };
    let raw = op.get("points").and_then(|v| v.as_array()).ok_or("points required: [[x,y],…]")?;
    if raw.is_empty() {
        return Err("a stroke needs at least one point".into());
    }
    if raw.len() > MAX_POINTS {
        return Err(format!("a stroke is limited to {MAX_POINTS} points"));
    }
    let (wf, hf) = (w as f64, h as f64);
    let mut points = Vec::with_capacity(raw.len());
    for p in raw {
        let (x, y) = match p {
            Value::Array(a) if a.len() >= 2 => (coord(a.first(), wf), coord(a.get(1), hf)),
            Value::Object(_) => (coord(p.get("x"), wf), coord(p.get("y"), hf)),
            _ => (None, None),
        };
        let (Some(x), Some(y)) = (x, y) else {
            return Err("each point is [x, y]".into());
        };
        points.push(json!([round2(x), round2(y)]));
    }
    let default_size = match tool {
        "highlighter" => (wf.min(hf) * 0.03).max(12.0),
        _ => (wf.min(hf) * 0.008).max(3.0),
    };
    let size = num(op.get("size")).unwrap_or(default_size).clamp(1.0, 500.0);
    let default_color = if tool == "highlighter" { "#fdd835" } else { "#e53935" };
    Ok(json!({
        "id": id,
        "kind": "stroke",
        "tool": tool,
        "color": color_param(op, "color", default_color)?,
        "size": round2(size),
        "points": points,
    }))
}

/// Build a shape from a `shape` op (or an `arrow`/`rectangle`/`ellipse`/
/// `line` op, where the op name is the shape).
pub fn shape_object(op: &Value, name: &str, id: &str, w: u32, h: u32) -> Result<Value, String> {
    let shape = if name == "shape" {
        op.get("shape").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase()
    } else {
        name.to_string()
    };
    let shape = match shape.as_str() {
        "arrow" => "arrow",
        "rect" | "rectangle" | "box" => "rectangle",
        "ellipse" | "circle" | "oval" => "ellipse",
        "line" => "line",
        other => return Err(format!("unknown shape \"{other}\": use arrow, rectangle, ellipse or line")),
    };
    let (wf, hf) = (w as f64, h as f64);
    let mut c = [0f64; 4];
    for (i, (key, ext)) in [("x1", wf), ("y1", hf), ("x2", wf), ("y2", hf)].iter().enumerate() {
        c[i] = coord(op.get(*key), *ext).ok_or_else(|| format!("{key} required (pixels or a percentage)"))?;
    }
    let size = num(op.get("size")).unwrap_or((wf.min(hf) * 0.008).max(3.0)).clamp(1.0, 500.0);
    Ok(json!({
        "id": id,
        "kind": "shape",
        "shape": shape,
        "x1": round2(c[0]), "y1": round2(c[1]), "x2": round2(c[2]), "y2": round2(c[3]),
        "color": color_param(op, "color", "#e53935")?,
        "size": round2(size),
        "fill": bool_of(op, "fill") && matches!(shape, "rectangle" | "ellipse"),
    }))
}

/// Merge an `update` op into an existing object, validating each property.
pub fn update_object(obj: &mut Value, op: &Value, w: u32, h: u32) -> Result<(), String> {
    let kind = obj.get("kind").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let (wf, hf) = (w as f64, h as f64);
    let map = obj.as_object_mut().ok_or("bad object")?;
    let set_num = |map: &mut Map<String, Value>, key: &str, v: Option<f64>, lo: f64, hi: f64| {
        if let Some(v) = v {
            map.insert(key.into(), json!(round2(v.clamp(lo, hi))));
        }
    };
    if op.get("color").is_some() {
        map.insert("color".into(), json!(color_param(op, "color", "#ffffff")?));
    }
    set_num(map, "size", num(op.get("size")), if kind == "text" { 4.0 } else { 1.0 }, if kind == "text" { 2000.0 } else { 500.0 });
    match kind.as_str() {
        "text" => {
            if let Some(t) = op.get("text").and_then(|v| v.as_str()) {
                let t = t.replace("\r\n", "\n");
                if t.chars().count() > MAX_TEXT {
                    return Err(format!("text is limited to {MAX_TEXT} characters"));
                }
                if !t.trim().is_empty() {
                    map.insert("text".into(), json!(t));
                }
            }
            if let Some(fname) = op.get("font").and_then(|v| v.as_str()) {
                if let Some(r) = crate::editor::fonts::resolve(Some(fname)) {
                    map.insert("font".into(), json!(r));
                }
            }
            if let Some(a) = op.get("align").and_then(|v| v.as_str()) {
                let a = match a {
                    "center" | "centre" | "middle" => "center",
                    "right" | "end" => "right",
                    _ => "left",
                };
                map.insert("align".into(), json!(a));
            }
            for key in ["shadow", "outline"] {
                if let Some(b) = op.get(key).and_then(|v| v.as_bool()) {
                    map.insert(key.into(), json!(b));
                }
            }
            if op.get("outline_color").is_some() {
                map.insert("outline_color".into(), json!(color_param(op, "outline_color", "#000000")?));
            }
            set_num(map, "x", coord(op.get("x"), wf), -1e6, 1e6);
            set_num(map, "y", coord(op.get("y"), hf), -1e6, 1e6);
        }
        "shape" => {
            for (key, ext) in [("x1", wf), ("y1", hf), ("x2", wf), ("y2", hf)] {
                set_num(map, key, coord(op.get(key), ext), -1e6, 1e6);
            }
            if let Some(b) = op.get("fill").and_then(|v| v.as_bool()) {
                let fillable = matches!(map.get("shape").and_then(|v| v.as_str()), Some("rectangle" | "ellipse"));
                map.insert("fill".into(), json!(b && fillable));
            }
        }
        "stroke" => {
            if let Some(t) = op.get("tool").and_then(|v| v.as_str()) {
                if STROKE_TOOLS.contains(&t) {
                    map.insert("tool".into(), json!(t));
                }
            }
        }
        _ => return Err("unknown object kind".into()),
    }
    Ok(())
}

/// Move an object by `(dx, dy)` pixels.
pub fn translate(obj: &mut Value, dx: f64, dy: f64) {
    let map = Affine { a: 1.0, b: 0.0, c: dx, d: 0.0, e: 1.0, f: dy };
    transform(obj, &map);
}

/* ── Text layout ────────────────────────────────────────────────── */

struct TextLayout {
    font: std::sync::Arc<rusttype::Font<'static>>,
    scale: Scale,
    lines: Vec<(String, f64)>,
    line_h: f64,
    ascent: f64,
    box_w: f64,
    box_h: f64,
}

fn line_width(font: &rusttype::Font<'static>, scale: Scale, line: &str) -> f64 {
    let glyphs: Vec<_> = font.layout(line, scale, point(0.0, 0.0)).collect();
    glyphs
        .last()
        .map(|g| (g.position().x + g.unpositioned().h_metrics().advance_width) as f64)
        .unwrap_or(0.0)
}

fn layout(obj: &Value, zoom: f64) -> Option<TextLayout> {
    let name = obj.get("font").and_then(|v| v.as_str())?;
    let font = crate::editor::fonts::load(name).or_else(|| crate::editor::fonts::default_name().and_then(|n| crate::editor::fonts::load(&n)))?;
    let size = (f(obj, "size") * zoom).max(1.0) as f32;
    let scale = Scale::uniform(size);
    let vm = font.v_metrics(scale);
    let line_h = (vm.ascent - vm.descent + vm.line_gap) as f64;
    let text = obj.get("text").and_then(|v| v.as_str()).unwrap_or("");
    let lines: Vec<(String, f64)> = text
        .split('\n')
        .map(|l| (l.to_string(), line_width(&font, scale, l)))
        .collect();
    let box_w = lines.iter().map(|l| l.1).fold(0.0, f64::max).max(1.0);
    let box_h = (line_h * lines.len() as f64).max(1.0);
    Some(TextLayout { font, scale, lines, line_h, ascent: vm.ascent as f64, box_w, box_h })
}

/// The size of a text object's box, in picture pixels.
pub fn text_box(obj: &Value) -> Option<(f64, f64)> {
    layout(obj, 1.0).map(|l| (l.box_w, l.box_h))
}

/// An object's bounding box `[x, y, w, h]` in picture pixels (what the window
/// hit-tests and frames).
pub fn bbox(obj: &Value) -> [f64; 4] {
    match obj.get("kind").and_then(|v| v.as_str()) {
        Some("text") => {
            let (w, h) = text_box(obj).unwrap_or((f(obj, "size"), f(obj, "size")));
            [f(obj, "x"), f(obj, "y"), w, h]
        }
        Some("stroke") => {
            let r = f(obj, "size") / 2.0;
            let pts = obj.get("points").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
            for p in &pts {
                let x = num(p.get(0)).unwrap_or(0.0);
                let y = num(p.get(1)).unwrap_or(0.0);
                b = [b[0].min(x), b[1].min(y), b[2].max(x), b[3].max(y)];
            }
            if pts.is_empty() {
                return [0.0; 4];
            }
            [b[0] - r, b[1] - r, b[2] - b[0] + 2.0 * r, b[3] - b[1] + 2.0 * r]
        }
        Some("shape") => {
            let mut r = f(obj, "size") / 2.0;
            if obj.get("shape").and_then(|v| v.as_str()) == Some("arrow") {
                r = r.max(arrow_head(f(obj, "size")).1 / 2.0);
            }
            let (x1, y1, x2, y2) = (f(obj, "x1"), f(obj, "y1"), f(obj, "x2"), f(obj, "y2"));
            [x1.min(x2) - r, y1.min(y2) - r, (x2 - x1).abs() + 2.0 * r, (y2 - y1).abs() + 2.0 * r]
        }
        _ => [0.0; 4],
    }
}

/// The objects as the window and the agent read them: each with its `bbox`
/// and, for text, the CSS family of its font.
pub fn describe(objects: &[Value]) -> Vec<Value> {
    objects
        .iter()
        .map(|o| {
            let mut o = o.clone();
            let b = bbox(&o);
            o["bbox"] = json!([round2(b[0]), round2(b[1]), round2(b[2]), round2(b[3])]);
            if let Some(name) = o.get("font").and_then(|v| v.as_str()).map(str::to_string) {
                if let Some(fam) = crate::editor::fonts::family_of(&name) {
                    o["family"] = json!(fam);
                }
            }
            o
        })
        .collect()
}

/* ── Following geometry ─────────────────────────────────────────── */

/// Carry an object through a geometry op. Points map exactly; text stays
/// upright, its box centre following the map and its size the scale.
/// Rectangles and ellipses map their corners when the map keeps boxes
/// axis-aligned, otherwise their centre (they stay upright too).
pub fn transform(obj: &mut Value, map: &Affine) {
    let s = map.scale();
    let kind = obj.get("kind").and_then(|v| v.as_str()).unwrap_or("").to_string();
    match kind.as_str() {
        "text" => {
            let (bw, bh) = text_box(obj).unwrap_or((0.0, 0.0));
            let (cx, cy) = map.apply(f(obj, "x") + bw / 2.0, f(obj, "y") + bh / 2.0);
            obj["size"] = json!(round2((f(obj, "size") * s).max(1.0)));
            let (nw, nh) = text_box(obj).unwrap_or((bw * s, bh * s));
            obj["x"] = json!(round2(cx - nw / 2.0));
            obj["y"] = json!(round2(cy - nh / 2.0));
        }
        "stroke" => {
            if let Some(pts) = obj.get_mut("points").and_then(|v| v.as_array_mut()) {
                for p in pts.iter_mut() {
                    let (x, y) = map.apply(num(p.get(0)).unwrap_or(0.0), num(p.get(1)).unwrap_or(0.0));
                    *p = json!([round2(x), round2(y)]);
                }
            }
            obj["size"] = json!(round2((f(obj, "size") * s).max(1.0)));
        }
        "shape" => {
            let boxy = matches!(obj.get("shape").and_then(|v| v.as_str()), Some("rectangle" | "ellipse"));
            let (x1, y1, x2, y2) = (f(obj, "x1"), f(obj, "y1"), f(obj, "x2"), f(obj, "y2"));
            let (a, b, c, d) = if boxy && !map.axis_aligned() {
                let (cx, cy) = map.apply((x1 + x2) / 2.0, (y1 + y2) / 2.0);
                let (hw, hh) = ((x2 - x1).abs() * s / 2.0, (y2 - y1).abs() * s / 2.0);
                (cx - hw, cy - hh, cx + hw, cy + hh)
            } else {
                let (a, b) = map.apply(x1, y1);
                let (c, d) = map.apply(x2, y2);
                (a, b, c, d)
            };
            obj["x1"] = json!(round2(a));
            obj["y1"] = json!(round2(b));
            obj["x2"] = json!(round2(c));
            obj["y2"] = json!(round2(d));
            obj["size"] = json!(round2((f(obj, "size") * s).max(1.0)));
        }
        _ => {}
    }
}

/* ── Rasterising ────────────────────────────────────────────────── */

/// A coverage mask over a box of the picture.
struct Mask {
    x0: i64,
    y0: i64,
    w: usize,
    h: usize,
    a: Vec<f32>,
}

impl Mask {
    /// A mask over `[x0, x1) × [y0, y1)` clipped to the picture; `None` when
    /// nothing of it is on the picture.
    fn new(x0: f64, y0: f64, x1: f64, y1: f64, pw: u32, ph: u32) -> Option<Mask> {
        let ix0 = (x0.floor() as i64).max(0);
        let iy0 = (y0.floor() as i64).max(0);
        let ix1 = (x1.ceil() as i64).min(pw as i64);
        let iy1 = (y1.ceil() as i64).min(ph as i64);
        if ix1 <= ix0 || iy1 <= iy0 {
            return None;
        }
        let (w, h) = ((ix1 - ix0) as usize, (iy1 - iy0) as usize);
        Some(Mask { x0: ix0, y0: iy0, w, h, a: vec![0.0; w * h] })
    }

    /// Union a capsule (segment of half-width `r`) into the mask. `soft` is
    /// the feather width at the edge (≥ 1 px of anti-aliasing).
    fn capsule(&mut self, ax: f64, ay: f64, bx: f64, by: f64, r: f64, soft: f64) {
        let pad = r + soft + 1.0;
        let xs = ((ax.min(bx) - pad).floor() as i64).max(self.x0);
        let xe = ((ax.max(bx) + pad).ceil() as i64).min(self.x0 + self.w as i64);
        let ys = ((ay.min(by) - pad).floor() as i64).max(self.y0);
        let ye = ((ay.max(by) + pad).ceil() as i64).min(self.y0 + self.h as i64);
        let (dx, dy) = (bx - ax, by - ay);
        let len2 = dx * dx + dy * dy;
        for py in ys..ye {
            for px in xs..xe {
                let (cx, cy) = (px as f64 + 0.5, py as f64 + 0.5);
                let t = if len2 > 0.0 { (((cx - ax) * dx + (cy - ay) * dy) / len2).clamp(0.0, 1.0) } else { 0.0 };
                let (qx, qy) = (ax + t * dx - cx, ay + t * dy - cy);
                let d = (qx * qx + qy * qy).sqrt();
                let cov = edge(r - d, soft);
                if cov > 0.0 {
                    let i = (py - self.y0) as usize * self.w + (px - self.x0) as usize;
                    if cov as f32 > self.a[i] {
                        self.a[i] = cov as f32;
                    }
                }
            }
        }
    }

    /// Union a region given by a signed distance (negative inside).
    fn region<F: Fn(f64, f64) -> f64>(&mut self, sd: F) {
        for py in 0..self.h {
            for px in 0..self.w {
                let (cx, cy) = ((self.x0 + px as i64) as f64 + 0.5, (self.y0 + py as i64) as f64 + 0.5);
                let cov = edge(-sd(cx, cy), 1.0);
                let i = py * self.w + px;
                if cov as f32 > self.a[i] {
                    self.a[i] = cov as f32;
                }
            }
        }
    }

    /// Paint the mask onto straight RGBA pixels in `color` at `opacity`.
    fn paint(&self, raw: &mut [u8], pw: u32, color: [u8; 4], opacity: f64) {
        let alpha = opacity * color[3] as f64 / 255.0;
        for y in 0..self.h {
            for x in 0..self.w {
                let c = self.a[y * self.w + x] as f64 * alpha;
                if c <= 0.0 {
                    continue;
                }
                let o = (((self.y0 as usize + y) * pw as usize) + self.x0 as usize + x) * 4;
                blend(&mut raw[o..o + 4], color, c);
            }
        }
    }
}

/// Coverage for a signed edge distance `d` (positive inside) with a feather.
fn edge(d: f64, soft: f64) -> f64 {
    let soft = soft.max(1.0);
    ((d + 0.5) / soft).clamp(0.0, 1.0)
}

/// Source-over of one colour at coverage `a` onto a straight RGBA pixel.
fn blend(dst: &mut [u8], c: [u8; 4], a: f64) {
    let da = dst[3] as f64 / 255.0;
    let oa = a + da * (1.0 - a);
    if oa <= 0.0 {
        return;
    }
    for i in 0..3 {
        let v = (c[i] as f64 * a + dst[i] as f64 * da * (1.0 - a)) / oa;
        dst[i] = v.round().clamp(0.0, 255.0) as u8;
    }
    dst[3] = (oa * 255.0).round().clamp(0.0, 255.0) as u8;
}

/// Arrow head (length, width) for a line `size`.
fn arrow_head(size: f64) -> (f64, f64) {
    let len = (size * 4.5).max(10.0);
    (len, len * 0.8)
}

/// Signed distance to a convex polygon (negative inside).
fn polygon_sd(pts: &[(f64, f64)], x: f64, y: f64) -> f64 {
    let mut best = f64::MIN;
    let n = pts.len();
    // Orientation-independent: compute area sign.
    let area: f64 = (0..n).map(|i| {
        let (a, b) = (pts[i], pts[(i + 1) % n]);
        a.0 * b.1 - b.0 * a.1
    }).sum();
    let sign = if area >= 0.0 { 1.0 } else { -1.0 };
    for i in 0..n {
        let (a, b) = (pts[i], pts[(i + 1) % n]);
        let (ex, ey) = (b.0 - a.0, b.1 - a.1);
        let len = (ex * ex + ey * ey).sqrt().max(1e-9);
        // Outward normal for a counter-clockwise (area > 0) polygon.
        let (nx, ny) = (ey / len * sign, -ex / len * sign);
        let d = (x - a.0) * nx + (y - a.1) * ny;
        best = best.max(d);
    }
    best
}

fn draw_stroke(raw: &mut [u8], pw: u32, ph: u32, obj: &Value, zoom: f64) {
    let pts: Vec<(f64, f64)> = obj
        .get("points")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().map(|p| (num(p.get(0)).unwrap_or(0.0) * zoom, num(p.get(1)).unwrap_or(0.0) * zoom)).collect())
        .unwrap_or_default();
    if pts.is_empty() {
        return;
    }
    let tool = obj.get("tool").and_then(|v| v.as_str()).unwrap_or("brush");
    let r = (f(obj, "size") * zoom / 2.0).max(0.5);
    let (soft, opacity) = match tool {
        "brush" => ((r * 0.5).max(1.0), 1.0),
        "highlighter" => (1.0, 0.4),
        _ => (1.0, 1.0),
    };
    let color = color_of(obj, "color", [229, 57, 53, 255]);
    let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for &(x, y) in &pts {
        x0 = x0.min(x);
        y0 = y0.min(y);
        x1 = x1.max(x);
        y1 = y1.max(y);
    }
    let pad = r + soft + 1.0;
    let Some(mut m) = Mask::new(x0 - pad, y0 - pad, x1 + pad, y1 + pad, pw, ph) else {
        return;
    };
    if pts.len() == 1 {
        m.capsule(pts[0].0, pts[0].1, pts[0].0, pts[0].1, r, soft);
    }
    for seg in pts.windows(2) {
        m.capsule(seg[0].0, seg[0].1, seg[1].0, seg[1].1, r, soft);
    }
    m.paint(raw, pw, color, opacity);
}

fn draw_shape(raw: &mut [u8], pw: u32, ph: u32, obj: &Value, zoom: f64) {
    let shape = obj.get("shape").and_then(|v| v.as_str()).unwrap_or("line");
    let (x1, y1, x2, y2) = (f(obj, "x1") * zoom, f(obj, "y1") * zoom, f(obj, "x2") * zoom, f(obj, "y2") * zoom);
    let size = (f(obj, "size") * zoom).max(1.0);
    let r = size / 2.0;
    let color = color_of(obj, "color", [229, 57, 53, 255]);
    let fill = bool_of(obj, "fill");
    let (hl, hw) = arrow_head(size);
    let pad = r.max(hw) + 2.0;
    let Some(mut m) = Mask::new(x1.min(x2) - pad, y1.min(y2) - pad, x1.max(x2) + pad, y1.max(y2) + pad, pw, ph) else {
        return;
    };
    match shape {
        "line" => m.capsule(x1, y1, x2, y2, r, 1.0),
        "arrow" => {
            let (dx, dy) = (x2 - x1, y2 - y1);
            let len = (dx * dx + dy * dy).sqrt();
            if len < 1e-6 {
                m.capsule(x1, y1, x1, y1, r, 1.0);
            } else {
                let (ux, uy) = (dx / len, dy / len);
                let head = hl.min(len);
                // The shaft stops inside the head so its round cap is hidden.
                let (sx, sy) = (x2 - ux * head * 0.6, y2 - uy * head * 0.6);
                m.capsule(x1, y1, sx, sy, r, 1.0);
                let (bx, by) = (x2 - ux * head, y2 - uy * head);
                let (nx, ny) = (-uy * hw / 2.0, ux * hw / 2.0);
                let tri = [(x2, y2), (bx + nx, by + ny), (bx - nx, by - ny)];
                m.region(|x, y| polygon_sd(&tri, x, y));
            }
        }
        "rectangle" => {
            let (cx, cy) = ((x1 + x2) / 2.0, (y1 + y2) / 2.0);
            let (hx, hy) = ((x2 - x1).abs() / 2.0, (y2 - y1).abs() / 2.0);
            let sd_box = move |x: f64, y: f64| {
                let qx = (x - cx).abs() - hx;
                let qy = (y - cy).abs() - hy;
                let out = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt();
                out + qx.max(qy).min(0.0)
            };
            if fill {
                m.region(|x, y| sd_box(x, y) - r);
            } else {
                m.region(|x, y| sd_box(x, y).abs() - r);
            }
        }
        "ellipse" => {
            let (cx, cy) = ((x1 + x2) / 2.0, (y1 + y2) / 2.0);
            let (a, b) = (((x2 - x1).abs() / 2.0).max(0.5), ((y2 - y1).abs() / 2.0).max(0.5));
            if fill {
                // First-order distance to the ellipse, good to the pixel.
                m.region(|x, y| {
                    let (u, v) = ((x - cx) / a, (y - cy) / b);
                    let k = (u * u + v * v).sqrt();
                    let gx = u / a;
                    let gy = v / b;
                    let g = (gx * gx + gy * gy).sqrt().max(1e-9);
                    (k * k - 1.0) / (2.0 * g) - r
                });
            } else {
                let n = 128;
                let pts: Vec<(f64, f64)> = (0..=n)
                    .map(|i| {
                        let t = i as f64 / n as f64 * std::f64::consts::TAU;
                        (cx + a * t.cos(), cy + b * t.sin())
                    })
                    .collect();
                for seg in pts.windows(2) {
                    m.capsule(seg[0].0, seg[0].1, seg[1].0, seg[1].1, r, 1.0);
                }
            }
        }
        _ => {}
    }
    m.paint(raw, pw, color, 1.0);
}

/// Dilate a coverage buffer by a disc of radius `r` (outline).
fn dilate(src: &[f32], w: usize, h: usize, r: f64) -> Vec<f32> {
    let ri = r.ceil() as i64;
    let mut offsets = Vec::new();
    for dy in -ri..=ri {
        for dx in -ri..=ri {
            let d = ((dx * dx + dy * dy) as f64).sqrt();
            let wgt = (r + 0.5 - d).clamp(0.0, 1.0) as f32;
            if wgt > 0.0 {
                offsets.push((dx, dy, wgt));
            }
        }
    }
    let mut out = vec![0f32; w * h];
    for y in 0..h as i64 {
        for x in 0..w as i64 {
            let mut best = 0f32;
            for &(dx, dy, wgt) in &offsets {
                let (sx, sy) = (x + dx, y + dy);
                if sx < 0 || sy < 0 || sx >= w as i64 || sy >= h as i64 {
                    continue;
                }
                let v = src[(sy as usize) * w + sx as usize] * wgt;
                if v > best {
                    best = v;
                    if best >= 1.0 {
                        break;
                    }
                }
            }
            out[(y as usize) * w + x as usize] = best;
        }
    }
    out
}

/// Box blur (three passes ≈ gaussian) of a coverage buffer.
fn blur(src: &[f32], w: usize, h: usize, r: usize) -> Vec<f32> {
    if r == 0 {
        return src.to_vec();
    }
    let mut a = src.to_vec();
    let mut b = vec![0f32; w * h];
    let norm = 1.0 / (2 * r + 1) as f32;
    for _ in 0..3 {
        for y in 0..h {
            for x in 0..w {
                let mut s = 0f32;
                for k in x.saturating_sub(r)..(x + r + 1).min(w) {
                    s += a[y * w + k];
                }
                b[y * w + x] = s * norm;
            }
        }
        for y in 0..h {
            for x in 0..w {
                let mut s = 0f32;
                for k in y.saturating_sub(r)..(y + r + 1).min(h) {
                    s += b[k * w + x];
                }
                a[y * w + x] = s * norm;
            }
        }
    }
    a
}

fn draw_text(raw: &mut [u8], pw: u32, ph: u32, obj: &Value, zoom: f64) {
    let Some(l) = layout(obj, zoom) else { return };
    let size = l.scale.x as f64;
    let shadow = bool_of(obj, "shadow");
    let outline = bool_of(obj, "outline");
    let ow = if outline { (size * 0.08).clamp(1.0, 24.0) } else { 0.0 };
    let soff = if shadow { (size * 0.05).max(1.0) } else { 0.0 };
    let sblur = if shadow { (size * 0.04).round().max(1.0) as usize } else { 0 };
    let pad = (ow + soff + sblur as f64 * 3.0 + 2.0).ceil();
    let (bx, by) = (f(obj, "x") * zoom, f(obj, "y") * zoom);
    // Glyph coverage over the box plus padding, in local coordinates.
    let mw = (l.box_w + 2.0 * pad).ceil() as usize + 1;
    let mh = (l.box_h + 2.0 * pad).ceil() as usize + 1;
    if mw * mh > 64_000_000 {
        return;
    }
    let mut glyphs = vec![0f32; mw * mh];
    let align = obj.get("align").and_then(|v| v.as_str()).unwrap_or("left");
    // Sub-pixel origin: glyphs are placed at the exact fraction of the box.
    let (fx, fy) = (bx - bx.floor(), by - by.floor());
    for (i, (line, lw)) in l.lines.iter().enumerate() {
        let lx = match align {
            "center" => (l.box_w - lw) / 2.0,
            "right" => l.box_w - lw,
            _ => 0.0,
        };
        let origin = point((pad + fx + lx) as f32, (pad + fy + l.ascent + l.line_h * i as f64) as f32);
        for g in l.font.layout(line, l.scale, origin) {
            if let Some(bb) = g.pixel_bounding_box() {
                g.draw(|gx, gy, v| {
                    let x = bb.min.x + gx as i32;
                    let y = bb.min.y + gy as i32;
                    if x >= 0 && y >= 0 && (x as usize) < mw && (y as usize) < mh {
                        let i = y as usize * mw + x as usize;
                        glyphs[i] = (glyphs[i] + v).min(1.0);
                    }
                });
            }
        }
    }
    let ox = bx.floor() as i64 - pad as i64;
    let oy = by.floor() as i64 - pad as i64;
    let paint = |raw: &mut [u8], cov: &[f32], dx: i64, dy: i64, color: [u8; 4], opacity: f64| {
        let alpha = opacity * color[3] as f64 / 255.0;
        for y in 0..mh {
            let py = oy + dy + y as i64;
            if py < 0 || py >= ph as i64 {
                continue;
            }
            for x in 0..mw {
                let c = cov[y * mw + x] as f64 * alpha;
                if c <= 0.0 {
                    continue;
                }
                let px = ox + dx + x as i64;
                if px < 0 || px >= pw as i64 {
                    continue;
                }
                let o = ((py as usize) * pw as usize + px as usize) * 4;
                blend(&mut raw[o..o + 4], color, c);
            }
        }
    };
    let outlined = if outline { Some(dilate(&glyphs, mw, mh, ow)) } else { None };
    if shadow {
        let base = outlined.as_deref().unwrap_or(&glyphs);
        let soft = blur(base, mw, mh, sblur);
        let so = soff.round() as i64;
        paint(raw, &soft, so, so, [0, 0, 0, 255], 0.6);
    }
    if let Some(o) = &outlined {
        paint(raw, o, 0, 0, color_of(obj, "outline_color", [0, 0, 0, 255]), 1.0);
    }
    paint(raw, &glyphs, 0, 0, color_of(obj, "color", [255, 255, 255, 255]), 1.0);
}

/// Draw every object onto straight RGBA pixels of a `w`×`h` picture.
/// `zoom` scales object coordinates (1 for the full picture, < 1 for the
/// reduced dial-drag preview).
pub fn render(raw: &mut [u8], w: u32, h: u32, objects: &[Value], zoom: f64) {
    if raw.len() < (w as usize) * (h as usize) * 4 {
        return;
    }
    for obj in objects {
        match obj.get("kind").and_then(|v| v.as_str()) {
            Some("text") => draw_text(raw, w, h, obj, zoom),
            Some("stroke") => draw_stroke(raw, w, h, obj, zoom),
            Some("shape") => draw_shape(raw, w, h, obj, zoom),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn canvas(w: u32, h: u32) -> Vec<u8> {
        [255u8, 255, 255, 255].repeat((w * h) as usize)
    }

    fn at(raw: &[u8], w: u32, x: u32, y: u32) -> [u8; 4] {
        let o = ((y * w + x) * 4) as usize;
        [raw[o], raw[o + 1], raw[o + 2], raw[o + 3]]
    }

    #[test]
    fn colours_parse_in_every_spelling() {
        assert_eq!(parse_color("#f00"), Some([255, 0, 0, 255]));
        assert_eq!(parse_color("#00ff0080"), Some([0, 255, 0, 128]));
        assert_eq!(parse_color("white"), Some([255, 255, 255, 255]));
        assert_eq!(parse_color("nope"), None);
    }

    #[test]
    fn a_marker_stroke_paints_its_path_and_nothing_else() {
        let mut raw = canvas(40, 20);
        let obj = stroke_object(&json!({"tool": "marker", "color": "#000000", "size": 4, "points": [[5, 10], [35, 10]]}), "o1", 40, 20).unwrap();
        render(&mut raw, 40, 20, &[obj], 1.0);
        assert_eq!(at(&raw, 40, 20, 10), [0, 0, 0, 255]);
        assert_eq!(at(&raw, 40, 20, 2), [255, 255, 255, 255]);
    }

    #[test]
    fn a_highlighter_is_translucent_and_does_not_darken_where_it_overlaps_itself() {
        let mut raw = canvas(40, 40);
        let obj = stroke_object(
            &json!({"tool": "highlighter", "color": "#000000", "size": 10, "points": [[5, 20], [35, 20], [5, 20]]}),
            "o1", 40, 40,
        )
        .unwrap();
        render(&mut raw, 40, 40, &[obj], 1.0);
        let p = at(&raw, 40, 20, 20);
        assert!(p[0] > 140 && p[0] < 170, "{p:?}");
    }

    #[test]
    fn shapes_draw_outlines_and_fills() {
        let mut raw = canvas(50, 50);
        let rect = shape_object(&json!({"x1": 10, "y1": 10, "x2": 40, "y2": 40, "color": "#000", "size": 2}), "rectangle", "o1", 50, 50).unwrap();
        render(&mut raw, 50, 50, std::slice::from_ref(&rect), 1.0);
        assert_eq!(at(&raw, 50, 10, 25)[0], 0, "edge painted");
        assert_eq!(at(&raw, 50, 25, 25)[0], 255, "outline only");
        let mut filled = rect;
        filled["fill"] = json!(true);
        render(&mut raw, 50, 50, &[filled], 1.0);
        assert_eq!(at(&raw, 50, 25, 25)[0], 0, "filled");
        let mut raw = canvas(60, 20);
        let arrow = shape_object(&json!({"x1": 5, "y1": 10, "x2": 55, "y2": 10, "color": "#000", "size": 2}), "arrow", "o2", 60, 20).unwrap();
        render(&mut raw, 60, 20, &[arrow], 1.0);
        assert!(at(&raw, 60, 47, 12)[0] < 50, "the head is wider than the shaft");
        assert_eq!(at(&raw, 60, 20, 12)[0], 255);
    }

    #[test]
    fn objects_follow_a_geometry_map() {
        let mut stroke = stroke_object(&json!({"points": [[10, 10]], "size": 4}), "o1", 100, 100).unwrap();
        let half = Affine { a: 0.5, b: 0.0, c: 0.0, d: 0.0, e: 0.5, f: 0.0 };
        transform(&mut stroke, &half);
        assert_eq!(stroke["points"][0], json!([5.0, 5.0]));
        assert_eq!(stroke["size"], json!(2.0));
        let mut shape = shape_object(&json!({"x1": 0, "y1": 0, "x2": 10, "y2": 20}), "rectangle", "o2", 100, 100).unwrap();
        translate(&mut shape, 5.0, 5.0);
        assert_eq!((shape["x1"].as_f64(), shape["y2"].as_f64()), (Some(5.0), Some(25.0)));
    }

    #[test]
    fn text_renders_when_a_font_is_installed() {
        if crate::editor::fonts::default_name().is_none() {
            return; // no fonts on this machine
        }
        let mut raw = canvas(200, 80);
        let obj = text_object(&json!({"text": "Hi", "x": 10, "y": 10, "size": 40, "color": "#000000"}), "t1", 200, 80).unwrap();
        let b = bbox(&obj);
        assert!(b[2] > 10.0 && b[3] > 30.0, "{b:?}");
        render(&mut raw, 200, 80, std::slice::from_ref(&obj), 1.0);
        assert!(raw.chunks(4).any(|p| p[0] < 50), "glyphs painted");
        // Outline and shadow add pixels around the glyphs.
        let mut plain = canvas(200, 80);
        render(&mut plain, 200, 80, std::slice::from_ref(&obj), 1.0);
        let mut styled = canvas(200, 80);
        let mut o2 = obj;
        o2["outline"] = json!(true);
        o2["outline_color"] = json!("#ff0000");
        o2["shadow"] = json!(true);
        render(&mut styled, 200, 80, &[o2], 1.0);
        let changed = |r: &[u8]| r.chunks(4).filter(|p| p[0] != 255 || p[1] != 255).count();
        assert!(changed(&styled) > changed(&plain));
        // Positions by preset land inside the picture.
        let pos = text_object(&json!({"text": "Caption", "position": "bottom"}), "t2", 400, 300).unwrap();
        let b = bbox(&pos);
        assert!(b[1] + b[3] <= 300.0 && b[1] > 150.0, "{b:?}");
    }
}
