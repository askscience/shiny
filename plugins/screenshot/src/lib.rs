//! Screenshot: capture the X11 screen (whole, a region or one LiteAura
//! window), annotate the shot (crop, arrows, boxes, highlighter, pen, text,
//! pixelate) and copy, save or open it.
//!
//! - `grab.rs`: one still frame of the X screen (the approach Capture uses,
//!   reduced to a single `GetImage`).
//! - `render.rs`: the annotation model and its rasteriser; the window draws
//!   the same model on a canvas, every export goes through this code.
//! - `store.rs`: the history (SQLite rows plus PNG files in the app's data
//!   folder) and saving into `~/Pictures/Screenshots`.
//! - `clipboard.rs`: an image on the X clipboard through `xclip`.
//! - `routes.rs` / `tools/`: the window's API and the `screenshot_*` tools.

pub mod clipboard;
pub mod grab;
pub mod plugin;
pub mod render;
pub mod routes;
pub mod store;
pub mod tools;

pub use plugin::ScreenshotPlugin;

/// An axis-aligned rectangle in pixels.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

impl Rect {
    pub const fn new(x: i32, y: i32, w: u32, h: u32) -> Self {
        Self { x, y, w, h }
    }

    pub fn right(&self) -> i32 {
        self.x + self.w as i32
    }

    pub fn bottom(&self) -> i32 {
        self.y + self.h as i32
    }

    pub fn is_empty(&self) -> bool {
        self.w == 0 || self.h == 0
    }

    pub fn intersect(&self, o: &Rect) -> Rect {
        let x0 = self.x.max(o.x);
        let y0 = self.y.max(o.y);
        let x1 = self.right().min(o.right());
        let y1 = self.bottom().min(o.bottom());
        if x1 <= x0 || y1 <= y0 {
            return Rect::default();
        }
        Rect::new(x0, y0, (x1 - x0) as u32, (y1 - y0) as u32)
    }

    /// Read `{x, y, w, h}` (or `width`/`height`) from JSON, rounding numbers.
    pub fn from_json(v: &serde_json::Value) -> Option<Rect> {
        let n = |k: &str, alt: &str| v.get(k).or_else(|| v.get(alt)).and_then(|x| x.as_f64());
        let (x, y, w, h) = (n("x", "left")?, n("y", "top")?, n("w", "width")?, n("h", "height")?);
        if !(w.is_finite() && h.is_finite() && x.is_finite() && y.is_finite()) || w < 1.0 || h < 1.0 {
            return None;
        }
        Some(Rect::new(x.round() as i32, y.round() as i32, w.round() as u32, h.round() as u32))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn intersect_clips_and_empties() {
        let a = Rect::new(0, 0, 10, 10);
        assert_eq!(a.intersect(&Rect::new(5, 5, 10, 10)), Rect::new(5, 5, 5, 5));
        assert!(a.intersect(&Rect::new(20, 20, 1, 1)).is_empty());
    }

    #[test]
    fn rect_from_json_accepts_both_spellings() {
        let r = Rect::from_json(&serde_json::json!({ "x": 1.4, "y": 2, "width": 30, "height": 40.6 })).unwrap();
        assert_eq!(r, Rect::new(1, 2, 30, 41));
        assert!(Rect::from_json(&serde_json::json!({ "x": 0, "y": 0, "w": 0, "h": 5 })).is_none());
    }
}
