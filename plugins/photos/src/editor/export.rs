//! Export encoders: the visible picture (objects flattened) as PNG, JPEG or
//! WebP. Exporting never changes the document.

use image::codecs::jpeg::JpegEncoder;
use image::ColorType;

use shiny_plugin_sdk::errors::AppError;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Format {
    Png,
    Jpeg,
    Webp,
}

impl Format {
    pub fn parse(s: &str) -> Option<Format> {
        match s.trim().trim_start_matches('.').to_ascii_lowercase().as_str() {
            "png" => Some(Format::Png),
            "jpg" | "jpeg" => Some(Format::Jpeg),
            "webp" => Some(Format::Webp),
            _ => None,
        }
    }

    pub fn ext(self) -> &'static str {
        match self {
            Format::Png => "png",
            Format::Jpeg => "jpg",
            Format::Webp => "webp",
        }
    }

    pub fn mime(self) -> &'static str {
        match self {
            Format::Png => "image/png",
            Format::Jpeg => "image/jpeg",
            Format::Webp => "image/webp",
        }
    }
}

/// Encode straight RGBA. `quality` (1..=100) applies to JPEG; PNG and WebP
/// are lossless. JPEG has no alpha: transparent areas sit on white.
pub fn encode(raw: &[u8], w: u32, h: u32, format: Format, quality: u8) -> Result<Vec<u8>, AppError> {
    crate::editor::ops::checked_layer_len(w, h)?;
    if raw.len() < (w as usize) * (h as usize) * 4 {
        return Err(AppError::BadRequest("image data is incomplete".into()));
    }
    match format {
        Format::Png => Ok(crate::editor::ops::encode_png(raw, w, h)),
        Format::Jpeg => {
            let mut rgb = Vec::with_capacity((w * h * 3) as usize);
            for px in raw.as_chunks::<4>().0 {
                let a = px[3] as u32;
                for c in &px[..3] {
                    rgb.push(((*c as u32 * a + 255 * (255 - a) + 127) / 255) as u8);
                }
            }
            let mut out = Vec::new();
            JpegEncoder::new_with_quality(&mut out, quality.clamp(1, 100))
                .encode(&rgb, w, h, ColorType::Rgb8)
                .map_err(|e| AppError::Internal(format!("JPEG encoding failed: {e}")))?;
            Ok(out)
        }
        Format::Webp => {
            let mut out = Vec::new();
            image_webp::WebPEncoder::new(&mut out)
                .encode(raw, w, h, image_webp::ColorType::Rgba8)
                .map_err(|e| AppError::Internal(format!("WebP encoding failed: {e}")))?;
            Ok(out)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_format_encodes_and_reads_back() {
        let raw = [200u8, 100, 50, 255].repeat(16);
        for (f, magic) in [(Format::Png, &b"\x89PNG"[..]), (Format::Jpeg, &b"\xff\xd8"[..]), (Format::Webp, &b"RIFF"[..])] {
            let bytes = encode(&raw, 4, 4, f, 90).unwrap();
            assert!(bytes.starts_with(magic), "{f:?}");
            let back = crate::editor::ops::decode(&bytes).unwrap();
            assert_eq!((back.get_width(), back.get_height()), (4, 4));
        }
        assert_eq!(Format::parse("JPG"), Some(Format::Jpeg));
        assert_eq!(Format::parse("gif"), None);
    }
}
