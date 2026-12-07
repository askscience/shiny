//! Pixel operations — the tone, colour, filter and look ops of the shared
//! engine, as `photon-rs` calls. `history.rs` runs every edit (window and
//! agent alike) through [`apply_pixel_op`], `geometry.rs` and `overlay.rs`,
//! so the window, the export and the AI always produce the same pixels.

use photon_rs::transform::SamplingFilter;
use photon_rs::PhotonImage;
use serde_json::Value;

use shiny_plugin_sdk::errors::AppError;

/// Hard ceiling for any layer/document dimension the server will allocate.
/// Matches the document resize cap; keeps an RGBA buffer bounded at
/// 8192² × 4 = 256 MiB and stops absurd `width`/`height` values from reaching
/// `vec![0; …]`, where a failed allocation aborts the whole host process.
pub const MAX_LAYER_DIM: u32 = 8192;

/// Validate a layer/document size and return its RGBA byte length. All math is
/// checked, so no `u32` pair can overflow `usize` before the allocation.
pub fn checked_layer_len(w: u32, h: u32) -> Result<usize, AppError> {
    if w == 0 || h == 0 {
        return Err(AppError::BadRequest(
            "layer width and height must be positive".into(),
        ));
    }
    if w > MAX_LAYER_DIM || h > MAX_LAYER_DIM {
        return Err(AppError::BadRequest(format!(
            "layer dimensions may not exceed {MAX_LAYER_DIM}×{MAX_LAYER_DIM}"
        )));
    }
    (w as usize)
        .checked_mul(h as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| AppError::BadRequest("layer dimensions overflow".into()))
}

/// photon-rs convolutions sample a 3×3 neighbourhood; on 1–2 px images they
/// index past the raw buffer and panic (`conv.rs`). Skip them instead.
pub fn convolution_safe(img: &PhotonImage) -> bool {
    img.get_width() >= 3 && img.get_height() >= 3
}

/// Read only the declared dimensions from the header, before the decoder
/// allocates a full pixel buffer. A 32 MiB PNG can still declare a
/// 100000×100000 canvas; decoding first would abort on allocation failure.
fn declared_dimensions(bytes: &[u8]) -> Result<(u32, u32), AppError> {
    use std::io::Cursor;
    let reader = image::io::Reader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| AppError::BadRequest(format!("couldn't read that image ({e})")))?;
    reader
        .into_dimensions()
        .map_err(|e| AppError::BadRequest(format!("couldn't read that image ({e})")))
}

/// Decode image bytes (PNG/JPEG/GIF/WebP/BMP/…) into a `PhotonImage`.
pub fn decode(bytes: &[u8]) -> Result<PhotonImage, AppError> {
    let (w, h) = declared_dimensions(bytes)?;
    if w == 0 || h == 0 {
        return Err(AppError::BadRequest("empty image".into()));
    }
    if w > MAX_LAYER_DIM || h > MAX_LAYER_DIM {
        return Err(AppError::BadRequest(format!(
            "image is too large (max {MAX_LAYER_DIM} px per side)"
        )));
    }
    photon_rs::native::open_image_from_bytes(bytes).map_err(|e| {
        AppError::BadRequest(format!(
            "couldn't read that image ({e}); PNG, JPEG, GIF, WebP and BMP are supported"
        ))
    })
}

/// Resize so the longest side is at most `max_dim` (only ever shrinks).
pub fn fit(img: &mut PhotonImage, max_dim: u32) {
    let (w, h) = (img.get_width(), img.get_height());
    let longest = w.max(h);
    if longest > max_dim {
        let scale = max_dim as f64 / longest as f64;
        let nw = ((w as f64) * scale).round().max(1.0) as u32;
        let nh = ((h as f64) * scale).round().max(1.0) as u32;
        *img = photon_rs::transform::resize(img, nw, nh, SamplingFilter::Lanczos3);
    }
}

fn f64_param(op: &Value, key: &str, default: f64) -> f64 {
    op.get(key).and_then(|v| v.as_f64()).unwrap_or(default)
}

fn i64_param(op: &Value, key: &str, default: i64) -> i64 {
    // The dials send floats (`30.0`): `as_i64` alone read those as absent,
    // so the brightness dial rendered nothing.
    op.get(key)
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f.round() as i64)))
        .unwrap_or(default)
}

/// Apply one pixel operation in place (`idx` numbers it in error messages).
pub fn apply_pixel_op(img: &mut PhotonImage, op: &Value, idx: usize) -> Result<(), AppError> {
    let name = op.get("op").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
    let err = |m: String| AppError::BadRequest(format!("operation {idx} (\"{name}\"): {m}"));

    // Adjustment and filter engines first; each returns Ok(false) when it does
    // not own the name so the next engine can try.
    if crate::editor::adjust::apply(img, &name, op).map_err(&err)? {
        return Ok(());
    }
    if crate::editor::filter::apply(img, &name, op).map_err(&err)? {
        return Ok(());
    }

    match name.as_str() {
        "grayscale" | "greyscale" => photon_rs::monochrome::grayscale(img),
        "sepia" => photon_rs::monochrome::sepia(img),
        "invert" => photon_rs::channels::invert(img),
        "brightness" => {
            let a = i64_param(op, "amount", 0).clamp(-255, 255) as i16;
            photon_rs::effects::adjust_brightness(img, a);
        }
        "contrast" => {
            let a = f64_param(op, "amount", 0.0).clamp(-255.0, 255.0) as f32;
            photon_rs::effects::adjust_contrast(img, a);
        }
        "look" => {
            let n = op.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if n.trim().is_empty() {
                return Err(err("name required: pass {\"op\":\"look\",\"name\":\"portra\"}".into()));
            }
            crate::editor::looks::apply(img, n).map_err(&err)?;
        }
        other => return Err(err(format!("unknown operation \"{other}\""))),
    }
    Ok(())
}

/// Encode raw RGBA pixels to a PNG byte vector (used only when serving or
/// downloading — never on the edit hot path).
pub fn encode_png(raw: &[u8], w: u32, h: u32) -> Vec<u8> {
    PhotonImage::new(raw.to_vec(), w, h).get_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checked_layer_len_bounds_dimensions() {
        // zero sides rejected
        assert!(checked_layer_len(0, 10).is_err());
        assert!(checked_layer_len(10, 0).is_err());
        // absurd sides rejected before any allocation could be attempted
        assert!(checked_layer_len(1_000_000_000, 1_000_000_000).is_err());
        assert!(checked_layer_len(MAX_LAYER_DIM + 1, 1).is_err());
        // the ceiling itself is allowed and the byte count is exact
        assert_eq!(
            checked_layer_len(MAX_LAYER_DIM, 1).unwrap(),
            MAX_LAYER_DIM as usize * 4
        );
        assert_eq!(checked_layer_len(4, 3).unwrap(), 48);
    }

    #[test]
    fn convolution_skips_tiny_images() {
        for (w, h, safe) in [(1u32, 1u32, false), (2, 2, false), (2, 8, false), (3, 3, true), (8, 1, false)] {
            let img = PhotonImage::new(vec![0u8; (w * h * 4) as usize], w, h);
            assert_eq!(convolution_safe(&img), safe, "{w}×{h}");
        }
    }

    #[test]
    fn blur_on_one_pixel_image_is_a_noop_not_a_panic() {
        let mut img = PhotonImage::new(vec![10, 20, 30, 255], 1, 1);
        apply_pixel_op(&mut img, &serde_json::json!({"op": "blur", "radius": 2}), 0)
            .expect("blur on a 1×1 image must not error or panic");
        assert_eq!(img.get_raw_pixels(), vec![10, 20, 30, 255]);
    }

    #[test]
    fn an_unknown_op_names_itself() {
        let mut img = PhotonImage::new(vec![1, 2, 3, 255], 1, 1);
        let e = apply_pixel_op(&mut img, &serde_json::json!({"op": "sparkle"}), 3).unwrap_err();
        assert!(e.to_string().contains("operation 3"), "{e}");
    }
}
