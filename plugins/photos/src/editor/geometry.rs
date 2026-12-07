//! Geometry: crop (with a straighten angle), resize, rotate and flip.
//!
//! Every operation returns the new pixels **and** the affine map from old
//! picture coordinates to new ones, so the overlay objects (text, strokes,
//! shapes) follow the picture: a text box stays on the face it labels after a
//! crop, an arrow keeps pointing at the same thing after a rotate.
//!
//! Angles are in degrees, positive = clockwise on screen (y grows down), the
//! same sense as CSS `rotate()` and the canvas `rotate()` the window previews
//! with.

use photon_rs::transform::SamplingFilter;
use photon_rs::PhotonImage;
use serde_json::Value;

use shiny_plugin_sdk::errors::AppError;

use crate::editor::ops::{checked_layer_len, MAX_LAYER_DIM};

/// Largest picture a resize may produce, in pixels (40 MP).
pub const MAX_PIXELS: u64 = 40_000_000;

/// `x' = a·x + b·y + c`, `y' = d·x + e·y + f`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Affine {
    pub a: f64,
    pub b: f64,
    pub c: f64,
    pub d: f64,
    pub e: f64,
    pub f: f64,
}

impl Affine {
    pub const IDENTITY: Affine = Affine { a: 1.0, b: 0.0, c: 0.0, d: 0.0, e: 1.0, f: 0.0 };

    pub fn apply(&self, x: f64, y: f64) -> (f64, f64) {
        (self.a * x + self.b * y + self.c, self.d * x + self.e * y + self.f)
    }

    /// The factor lengths (stroke widths, text sizes) scale by.
    pub fn scale(&self) -> f64 {
        (self.a * self.e - self.b * self.d).abs().sqrt()
    }

    /// True when axis-aligned boxes stay axis-aligned (90° turns, flips,
    /// crops, resizes), so a rectangle can map its corners.
    pub fn axis_aligned(&self) -> bool {
        (self.b.abs() < 1e-9 && self.d.abs() < 1e-9) || (self.a.abs() < 1e-9 && self.e.abs() < 1e-9)
    }
}

/// Rotation about `(cx, cy)` then a move to `(nx, ny)`: the map of a picture
/// turned by `deg` whose centre lands at `(nx, ny)`.
fn rotation(deg: f64, cx: f64, cy: f64, nx: f64, ny: f64) -> Affine {
    let (s, c) = deg.to_radians().sin_cos();
    Affine {
        a: c,
        b: -s,
        c: nx - (c * cx - s * cy),
        d: s,
        e: c,
        f: ny - (s * cx + c * cy),
    }
}

fn f64_of(v: Option<&Value>) -> Option<f64> {
    v.and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())))
}

/* ── Exact quarter turns and flips ─────────────────────────────── */

fn quarter_turns(img: &PhotonImage, turns: u32) -> (PhotonImage, Affine) {
    let (w, h) = (img.get_width() as usize, img.get_height() as usize);
    let src = img.get_raw_pixels();
    let (wf, hf) = (w as f64, h as f64);
    match turns % 4 {
        0 => (img.clone(), Affine::IDENTITY),
        2 => {
            let mut out = vec![0u8; src.len()];
            for y in 0..h {
                for x in 0..w {
                    let s = (y * w + x) * 4;
                    let d = ((h - 1 - y) * w + (w - 1 - x)) * 4;
                    out[d..d + 4].copy_from_slice(&src[s..s + 4]);
                }
            }
            (
                PhotonImage::new(out, w as u32, h as u32),
                Affine { a: -1.0, b: 0.0, c: wf, d: 0.0, e: -1.0, f: hf },
            )
        }
        t => {
            // New size is h × w. Clockwise: (x, y) → (h-1-y, x).
            let mut out = vec![0u8; src.len()];
            for y in 0..h {
                for x in 0..w {
                    let s = (y * w + x) * 4;
                    let (nx, ny) = if t == 1 { (h - 1 - y, x) } else { (y, w - 1 - x) };
                    let d = (ny * h + nx) * 4;
                    out[d..d + 4].copy_from_slice(&src[s..s + 4]);
                }
            }
            let map = if t == 1 {
                Affine { a: 0.0, b: -1.0, c: hf, d: 1.0, e: 0.0, f: 0.0 }
            } else {
                Affine { a: 0.0, b: 1.0, c: 0.0, d: -1.0, e: 0.0, f: wf }
            };
            (PhotonImage::new(out, h as u32, w as u32), map)
        }
    }
}

pub fn flip(img: &PhotonImage, horizontal: bool) -> (PhotonImage, Affine) {
    let mut out = img.clone();
    let (w, h) = (img.get_width() as f64, img.get_height() as f64);
    if horizontal {
        photon_rs::transform::fliph(&mut out);
        (out, Affine { a: -1.0, b: 0.0, c: w, d: 0.0, e: 1.0, f: 0.0 })
    } else {
        photon_rs::transform::flipv(&mut out);
        (out, Affine { a: 1.0, b: 0.0, c: 0.0, d: 0.0, e: -1.0, f: h })
    }
}

/* ── Sampling ───────────────────────────────────────────────────── */

/// Bilinear sample at continuous coordinates (pixel centres at +0.5), on
/// premultiplied values so transparent edges do not bleed dark fringes.
/// `clamp` repeats the edge pixels outside the picture; otherwise outside is
/// transparent.
fn sample(src: &[u8], w: usize, h: usize, x: f64, y: f64, clamp: bool) -> [u8; 4] {
    let fx = x - 0.5;
    let fy = y - 0.5;
    let x0 = fx.floor();
    let y0 = fy.floor();
    let tx = fx - x0;
    let ty = fy - y0;
    let mut acc = [0f64; 4];
    for (dy, wy) in [(0.0, 1.0 - ty), (1.0, ty)] {
        for (dx, wx) in [(0.0, 1.0 - tx), (1.0, tx)] {
            let wgt = wx * wy;
            if wgt <= 0.0 {
                continue;
            }
            let mut sx = x0 + dx;
            let mut sy = y0 + dy;
            if clamp {
                sx = sx.clamp(0.0, (w - 1) as f64);
                sy = sy.clamp(0.0, (h - 1) as f64);
            } else if sx < 0.0 || sy < 0.0 || sx >= w as f64 || sy >= h as f64 {
                continue;
            }
            let i = (sy as usize * w + sx as usize) * 4;
            let a = src[i + 3] as f64 / 255.0;
            acc[0] += src[i] as f64 * a * wgt;
            acc[1] += src[i + 1] as f64 * a * wgt;
            acc[2] += src[i + 2] as f64 * a * wgt;
            acc[3] += a * wgt;
        }
    }
    if acc[3] <= 1e-6 {
        return [0, 0, 0, 0];
    }
    let to = |v: f64| v.round().clamp(0.0, 255.0) as u8;
    [to(acc[0] / acc[3]), to(acc[1] / acc[3]), to(acc[2] / acc[3]), to(acc[3] * 255.0)]
}

/// Fill a `nw`×`nh` picture by sampling the source through the inverse of
/// `map` (new → old).
fn resample(img: &PhotonImage, nw: u32, nh: u32, map: &Affine, clamp: bool) -> Result<PhotonImage, AppError> {
    let len = checked_layer_len(nw, nh)?;
    let (w, h) = (img.get_width() as usize, img.get_height() as usize);
    let src = img.get_raw_pixels();
    let det = map.a * map.e - map.b * map.d;
    if det.abs() < 1e-12 {
        return Err(AppError::BadRequest("degenerate transform".into()));
    }
    // Inverse of the linear part.
    let (ia, ib, id, ie) = (map.e / det, -map.b / det, -map.d / det, map.a / det);
    let mut out = vec![0u8; len];
    for v in 0..nh as usize {
        for u in 0..nw as usize {
            let px = u as f64 + 0.5 - map.c;
            let py = v as f64 + 0.5 - map.f;
            let sx = ia * px + ib * py;
            let sy = id * px + ie * py;
            let o = (v * nw as usize + u) * 4;
            out[o..o + 4].copy_from_slice(&sample(&src, w, h, sx, sy, clamp));
        }
    }
    Ok(PhotonImage::new(out, nw, nh))
}

/* ── Rotate ─────────────────────────────────────────────────────── */

/// Rotate by any angle. Quarter turns are exact; other angles grow the canvas
/// to hold the whole turned picture, with transparent corners.
pub fn rotate(img: &PhotonImage, deg: f64) -> Result<(PhotonImage, Affine), AppError> {
    let deg = deg.rem_euclid(360.0);
    let quarters = deg / 90.0;
    if (quarters - quarters.round()).abs() < 1e-6 {
        return Ok(quarter_turns(img, quarters.round() as u32));
    }
    let (w, h) = (img.get_width() as f64, img.get_height() as f64);
    let (s, c) = deg.to_radians().sin_cos();
    let nw = (w * c.abs() + h * s.abs()).ceil().max(1.0) as u32;
    let nh = (w * s.abs() + h * c.abs()).ceil().max(1.0) as u32;
    let map = rotation(deg, w / 2.0, h / 2.0, nw as f64 / 2.0, nh as f64 / 2.0);
    Ok((resample(img, nw, nh, &map, false)?, map))
}

/* ── Crop ───────────────────────────────────────────────────────── */

/// The largest scale `k` such that a `k·w`×`k·h` box centred on a `w`×`h`
/// picture turned by `deg` holds only picture (the straighten crop).
pub fn straighten_scale(w: f64, h: f64, deg: f64) -> f64 {
    let (s, c) = deg.to_radians().sin_cos();
    let (s, c) = (s.abs(), c.abs());
    let k1 = w / (w * c + h * s);
    let k2 = h / (w * s + h * c);
    k1.min(k2).min(1.0)
}

/// A crop rectangle in the coordinates of the picture turned by `angle`
/// about its centre (same canvas size).
#[derive(Clone, Copy, Debug)]
pub struct CropRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub angle: f64,
}

/// Read and clamp a crop request against a `w`×`h` picture. Missing fields
/// default to the whole picture; a `ratio` ("16:9", 1.5) with no size picks
/// the largest centred box of that shape.
pub fn crop_rect(op: &Value, w: u32, h: u32) -> Result<CropRect, String> {
    let (wf, hf) = (w as f64, h as f64);
    let angle = f64_of(op.get("angle")).unwrap_or(0.0);
    if !angle.is_finite() || angle.abs() > 45.0 {
        return Err("angle must be between -45 and 45 degrees".into());
    }
    let mut cw = f64_of(op.get("width"));
    let mut ch = f64_of(op.get("height"));
    let mut cx = f64_of(op.get("x"));
    let mut cy = f64_of(op.get("y"));
    if cw.is_none() && ch.is_none() {
        // Valid area of the straightened picture.
        let k = straighten_scale(wf, hf, angle);
        let (vw, vh) = (wf * k, hf * k);
        let ratio = match op.get("ratio") {
            // "original" keeps the picture's own shape (useful with an angle).
            Some(Value::String(r)) if r.trim().eq_ignore_ascii_case("original") => Some(wf / hf),
            Some(v) => parse_ratio(v),
            None => None,
        };
        let (bw, bh) = match ratio {
            Some(r) if r > 0.0 => {
                if vw / vh > r {
                    (vh * r, vh)
                } else {
                    (vw, vw / r)
                }
            }
            _ => (vw, vh),
        };
        cw = Some(bw);
        ch = Some(bh);
        if cx.is_none() {
            cx = Some((wf - bw) / 2.0);
        }
        if cy.is_none() {
            cy = Some((hf - bh) / 2.0);
        }
    }
    let cw = cw.unwrap_or(wf);
    let ch = ch.unwrap_or(hf);
    if !(cw.is_finite() && ch.is_finite()) || cw < 1.0 || ch < 1.0 {
        return Err("crop width and height must be at least 1 pixel".into());
    }
    let x = cx.unwrap_or(0.0).round().clamp(0.0, wf - 1.0);
    let y = cy.unwrap_or(0.0).round().clamp(0.0, hf - 1.0);
    let cw = cw.round().clamp(1.0, wf - x);
    let ch = ch.round().clamp(1.0, hf - y);
    Ok(CropRect { x, y, w: cw, h: ch, angle })
}

/// "16:9", "4/3", "1.5", 1.5 → width / height.
pub fn parse_ratio(v: &Value) -> Option<f64> {
    if let Some(n) = v.as_f64() {
        return (n > 0.0).then_some(n);
    }
    let s = v.as_str()?.trim();
    if let Some((a, b)) = s.split_once([':', '/', 'x']) {
        let a: f64 = a.trim().parse().ok()?;
        let b: f64 = b.trim().parse().ok()?;
        return (a > 0.0 && b > 0.0).then_some(a / b);
    }
    s.parse::<f64>().ok().filter(|n| *n > 0.0)
}

pub fn crop(img: &PhotonImage, r: CropRect) -> Result<(PhotonImage, Affine), AppError> {
    let (w, h) = (img.get_width() as f64, img.get_height() as f64);
    let (nw, nh) = (r.w as u32, r.h as u32);
    if r.angle.abs() < 1e-9 {
        let (x0, y0) = (r.x as u32, r.y as u32);
        let out = photon_rs::transform::crop(img, x0, y0, x0 + nw, y0 + nh);
        let map = Affine { a: 1.0, b: 0.0, c: -r.x, d: 0.0, e: 1.0, f: -r.y };
        return Ok((out, map));
    }
    // Turn about the centre (same canvas), then take the box.
    let map = rotation(r.angle, w / 2.0, h / 2.0, w / 2.0 - r.x, h / 2.0 - r.y);
    Ok((resample(img, nw, nh, &map, true)?, map))
}

/* ── Resize ─────────────────────────────────────────────────────── */

/// The target size of a resize request: `percent`, or `width` and/or
/// `height` (aspect kept unless `keep_ratio: false` with both given).
pub fn resize_target(op: &Value, w: u32, h: u32) -> Result<(u32, u32), String> {
    let (wf, hf) = (w as f64, h as f64);
    let keep = op.get("keep_ratio").and_then(|v| v.as_bool()).unwrap_or(true);
    let pct = f64_of(op.get("percent")).or_else(|| f64_of(op.get("scale")).map(|s| s * 100.0));
    let tw = f64_of(op.get("width"));
    let th = f64_of(op.get("height"));
    let (nw, nh) = if let Some(p) = pct {
        if !(p.is_finite() && p > 0.0) {
            return Err("percent must be positive".into());
        }
        (wf * p / 100.0, hf * p / 100.0)
    } else {
        match (tw, th) {
            (Some(a), Some(b)) if !keep => (a, b),
            (Some(a), Some(b)) => {
                let s = (a / wf).min(b / hf);
                (wf * s, hf * s)
            }
            (Some(a), None) => (a, hf * a / wf),
            (None, Some(b)) => (wf * b / hf, b),
            (None, None) => return Err("resize needs width, height or percent".into()),
        }
    };
    if !(nw.is_finite() && nh.is_finite()) {
        return Err("invalid size".into());
    }
    let nw = nw.round().max(1.0);
    let nh = nh.round().max(1.0);
    if nw > MAX_LAYER_DIM as f64 || nh > MAX_LAYER_DIM as f64 {
        return Err(format!("the result may not exceed {MAX_LAYER_DIM} pixels per side"));
    }
    if (nw as u64) * (nh as u64) > MAX_PIXELS {
        return Err("the result may not exceed 40 megapixels".into());
    }
    Ok((nw as u32, nh as u32))
}

/// Lanczos resampling to an exact size.
pub fn resize(img: &PhotonImage, nw: u32, nh: u32) -> Result<(PhotonImage, Affine), AppError> {
    checked_layer_len(nw, nh)?;
    let (w, h) = (img.get_width(), img.get_height());
    let map = Affine {
        a: nw as f64 / w as f64,
        b: 0.0,
        c: 0.0,
        d: 0.0,
        e: nh as f64 / h as f64,
        f: 0.0,
    };
    if (nw, nh) == (w, h) {
        return Ok((img.clone(), map));
    }
    Ok((photon_rs::transform::resize(img, nw, nh, SamplingFilter::Lanczos3), map))
}

/// Run one geometry op by name. `Ok(None)` when the name is not geometry.
pub fn apply(img: &PhotonImage, name: &str, op: &Value) -> Result<Option<(PhotonImage, Affine)>, String> {
    let (w, h) = (img.get_width(), img.get_height());
    let r = match name {
        "rotate" => {
            let angle = f64_of(op.get("angle")).unwrap_or(0.0);
            if !angle.is_finite() {
                return Err("angle must be a number".into());
            }
            rotate(img, angle)
        }
        "flip_h" | "fliph" => Ok(flip(img, true)),
        "flip_v" | "flipv" => Ok(flip(img, false)),
        "crop" => crop(img, crop_rect(op, w, h)?),
        "straighten" => {
            let angle = f64_of(op.get("angle")).unwrap_or(0.0);
            let mut req = serde_json::json!({ "angle": angle });
            if let Some(r) = op.get("ratio") {
                req["ratio"] = r.clone();
            }
            crop(img, crop_rect(&req, w, h)?)
        }
        "resize" => {
            let (nw, nh) = resize_target(op, w, h)?;
            resize(img, nw, nh)
        }
        _ => return Ok(None),
    };
    r.map(Some).map_err(|e| e.to_string())
}

/// True for the op names [`apply`] owns.
pub fn is_geometry(name: &str) -> bool {
    matches!(name, "rotate" | "flip_h" | "fliph" | "flip_v" | "flipv" | "crop" | "straighten" | "resize")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn img(w: u32, h: u32) -> PhotonImage {
        let mut px = Vec::new();
        for y in 0..h {
            for x in 0..w {
                px.extend_from_slice(&[x as u8 * 10, y as u8 * 10, 0, 255]);
            }
        }
        PhotonImage::new(px, w, h)
    }

    fn px(i: &PhotonImage, x: u32, y: u32) -> [u8; 4] {
        let r = i.get_raw_pixels();
        let o = ((y * i.get_width() + x) * 4) as usize;
        [r[o], r[o + 1], r[o + 2], r[o + 3]]
    }

    #[test]
    fn a_quarter_turn_moves_pixels_and_maps_points_the_same_way() {
        let src = img(3, 2);
        let (out, map) = rotate(&src, 90.0).unwrap();
        assert_eq!((out.get_width(), out.get_height()), (2, 3));
        // Top-left pixel lands top-right after a clockwise turn.
        assert_eq!(px(&out, 1, 0), px(&src, 0, 0));
        let (x, y) = map.apply(0.5, 0.5);
        assert_eq!((x, y), (1.5, 0.5));
        let (out, _) = rotate(&src, -90.0).unwrap();
        assert_eq!(px(&out, 0, 2), px(&src, 0, 0));
    }

    #[test]
    fn crop_without_angle_is_exact_and_clamped() {
        let src = img(10, 8);
        let r = crop_rect(&json!({"x": 2, "y": 3, "width": 4, "height": 100}), 10, 8).unwrap();
        assert_eq!((r.w, r.h), (4.0, 5.0));
        let (out, map) = crop(&src, r).unwrap();
        assert_eq!((out.get_width(), out.get_height()), (4, 5));
        assert_eq!(px(&out, 0, 0), px(&src, 2, 3));
        assert_eq!(map.apply(2.0, 3.0), (0.0, 0.0));
    }

    #[test]
    fn a_ratio_crop_picks_the_largest_centred_box() {
        let r = crop_rect(&json!({"ratio": "1:1"}), 400, 200).unwrap();
        assert_eq!((r.x, r.y, r.w, r.h), (100.0, 0.0, 200.0, 200.0));
        let r = crop_rect(&json!({"ratio": "16:9"}), 1600, 1600).unwrap();
        assert_eq!((r.w, r.h), (1600.0, 900.0));
        // "original" keeps the picture's shape inside a straightened frame.
        let r = crop_rect(&json!({"ratio": "original", "angle": 5}), 400, 200).unwrap();
        assert!(r.w < 400.0 && (r.w / r.h - 2.0).abs() < 0.02, "{} {}", r.w, r.h);
    }

    #[test]
    fn straighten_shrinks_to_picture_only() {
        assert!((straighten_scale(100.0, 100.0, 0.0) - 1.0).abs() < 1e-9);
        let k = straighten_scale(100.0, 50.0, 10.0);
        assert!(k < 1.0 && k > 0.6, "{k}");
        let src = img(20, 10);
        let (out, _) = apply(&src, "straighten", &json!({"angle": 5})).unwrap().unwrap();
        assert!(out.get_width() < 20 && out.get_height() < 10);
        // No transparent pixel survives a straighten.
        assert!(out.get_raw_pixels().chunks(4).all(|p| p[3] == 255));
    }

    #[test]
    fn resize_keeps_the_ratio_by_default() {
        assert_eq!(resize_target(&json!({"width": 50}), 100, 80).unwrap(), (50, 40));
        assert_eq!(resize_target(&json!({"percent": 25}), 100, 80).unwrap(), (25, 20));
        assert_eq!(resize_target(&json!({"width": 50, "height": 50}), 100, 80).unwrap(), (50, 40));
        assert_eq!(resize_target(&json!({"width": 50, "height": 50, "keep_ratio": false}), 100, 80).unwrap(), (50, 50));
        assert!(resize_target(&json!({"width": 100000}), 100, 80).is_err());
        let (out, map) = resize(&img(10, 10), 5, 5).unwrap();
        assert_eq!((out.get_width(), out.get_height()), (5, 5));
        assert!((map.scale() - 0.5).abs() < 1e-9);
    }

    #[test]
    fn rotating_by_an_odd_angle_grows_the_canvas() {
        let (out, map) = rotate(&img(10, 10), 45.0).unwrap();
        assert_eq!((out.get_width(), out.get_height()), (15, 15));
        let (cx, cy) = map.apply(5.0, 5.0);
        assert!((cx - 7.5).abs() < 1e-9 && (cy - 7.5).abs() < 1e-9);
        assert!(!map.axis_aligned());
    }
}
