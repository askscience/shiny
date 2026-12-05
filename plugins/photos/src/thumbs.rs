//! Thumbnails and previews, cached on disk as JPEG.
//!
//! The approach is the Files plugin's (decode on the server, downscale,
//! cache under the user's `~/.cache`), tuned for a photo library: JPEGs are
//! decoded at a reduced DCT scale (an 8x faster decode for a grid
//! thumbnail), the EXIF orientation and the user's rotation are applied, and
//! the result is a small JPEG rather than a PNG. Videos get a poster frame
//! from ffmpeg; HEIC/HEIF/AVIF go through libheif's CLI or ffmpeg when one
//! is installed. Without a decoder the route answers 404 and the window draws
//! a placeholder.
//!
//! A cache file is named by the item id, the file's mtime, the rotation and
//! the size, so a changed or rotated photo never shows a stale thumbnail.

use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use image::imageops::FilterType;
use image::DynamicImage;
use shiny_plugin_sdk::errors::AppError;
use tokio::sync::Semaphore;

use crate::media;

/// The sizes the cache keeps (long edge, px). A request is snapped up to
/// the next one.
pub const SIZES: [u32; 4] = [256, 512, 1024, 2048];

pub fn snap_size(requested: u32) -> u32 {
    SIZES.iter().copied().find(|s| *s >= requested).unwrap_or(SIZES[SIZES.len() - 1])
}

/// What a thumbnail is made from.
#[derive(Debug, Clone)]
pub struct Source {
    pub id: i64,
    pub path: PathBuf,
    pub ext: String,
    pub kind: media::Kind,
    pub mtime: i64,
    pub orientation: i64,
    pub rotation: i64,
    pub duration_ms: i64,
}

pub fn cache_path(dir: &Path, s: &Source, size: u32) -> PathBuf {
    dir.join(format!("{}", s.id % 256)).join(format!("{}-{}-{}-{}-{}.jpg", s.id, s.mtime, s.orientation, s.rotation, size))
}

/// At most one decode per CPU at a time: a grid asks for fifty at once.
fn permits() -> &'static Semaphore {
    static S: OnceLock<Semaphore> = OnceLock::new();
    S.get_or_init(|| Semaphore::new(std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(1, 8)))
}

/// The cached thumbnail, made first if needed. `Ok(None)` when no decoder
/// can read the file (HEIC without libheif/ffmpeg, a video without ffmpeg).
pub async fn get(dir: &Path, s: Source, size: u32) -> Result<Option<Vec<u8>>, AppError> {
    let size = snap_size(size);
    let path = cache_path(dir, &s, size);
    if let Ok(bytes) = tokio::fs::read(&path).await {
        return Ok(Some(bytes));
    }
    let _permit = permits().acquire().await.map_err(|e| AppError::Internal(e.to_string()))?;
    // Another request may have made it while this one waited.
    if let Ok(bytes) = tokio::fs::read(&path).await {
        return Ok(Some(bytes));
    }
    let made = tokio::task::spawn_blocking(move || -> Result<Option<Vec<u8>>, AppError> {
        let Some(bytes) = render(&s, size)? else { return Ok(None) };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let tmp = path.with_extension("tmp");
        if std::fs::write(&tmp, &bytes).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
        Ok(Some(bytes))
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;
    Ok(made)
}

/// Remove every cached size of an item (after a rotation, or deletion).
pub fn forget(dir: &Path, id: i64) {
    let sub = dir.join(format!("{}", id % 256));
    let prefix = format!("{id}-");
    if let Ok(entries) = std::fs::read_dir(&sub) {
        for e in entries.flatten() {
            if e.file_name().to_string_lossy().starts_with(&prefix) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

const MAX_SOURCE_PIXELS: u64 = 400_000_000;

/// Decode a JPEG at the smallest DCT scale that still covers `size`.
fn decode_jpeg_scaled(bytes: &[u8], size: u32) -> Result<DynamicImage, AppError> {
    let mut dec = image::codecs::jpeg::JpegDecoder::new(Cursor::new(bytes))
        .map_err(|e| AppError::BadRequest(format!("cannot decode image: {e}")))?;
    let s = size.min(u16::MAX as u32) as u16;
    let _ = dec.scale(s, s);
    DynamicImage::from_decoder(dec).map_err(|e| AppError::BadRequest(format!("cannot decode image: {e}")))
}

fn decode_any(bytes: &[u8]) -> Result<DynamicImage, AppError> {
    let reader = image::io::Reader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| AppError::BadRequest(format!("cannot decode image: {e}")))?;
    let (w, h) = image::io::Reader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()
        .and_then(|r| r.into_dimensions().ok())
        .unwrap_or((0, 0));
    if u64::from(w) * u64::from(h) > MAX_SOURCE_PIXELS {
        return Err(AppError::BadRequest("image is too large".into()));
    }
    reader.decode().map_err(|e| AppError::BadRequest(format!("cannot decode image: {e}")))
}

/// Apply an EXIF orientation (1..=8).
pub fn orient(img: DynamicImage, o: i64) -> DynamicImage {
    match o {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

fn rotate(img: DynamicImage, degrees: i64) -> DynamicImage {
    match degrees.rem_euclid(360) {
        90 => img.rotate90(),
        180 => img.rotate180(),
        270 => img.rotate270(),
        _ => img,
    }
}

fn encode(img: &DynamicImage) -> Result<Vec<u8>, AppError> {
    let mut out = Cursor::new(Vec::new());
    DynamicImage::ImageRgb8(img.to_rgb8())
        .write_to(&mut out, image::ImageOutputFormat::Jpeg(82))
        .map_err(|e| AppError::Internal(format!("encode: {e}")))?;
    Ok(out.into_inner())
}

/// Make one thumbnail (blocking).
pub fn render(s: &Source, size: u32) -> Result<Option<Vec<u8>>, AppError> {
    let ext = s.ext.as_str();
    // (decoded image, orientation still to apply)
    let (img, orientation) = match s.kind {
        media::Kind::Video => {
            let Some(jpeg) = media::video_poster(&s.path, s.duration_ms, size) else { return Ok(None) };
            (decode_any(&jpeg)?, 1)
        }
        media::Kind::Photo if media::is_heif(ext) => {
            // libheif and ffmpeg already apply the orientation.
            let Some(jpeg) = media::decode_heif(&s.path) else { return Ok(None) };
            (decode_jpeg_scaled(&jpeg, size)?, 1)
        }
        media::Kind::Photo if media::is_decodable(ext) => {
            let bytes = std::fs::read(&s.path)?;
            let img = if media::is_jpeg(ext) { decode_jpeg_scaled(&bytes, size)? } else { decode_any(&bytes)? };
            (img, s.orientation)
        }
        media::Kind::Photo => return Ok(None),
    };
    let img = if img.width().max(img.height()) > size { img.resize(size, size, FilterType::Triangle) } else { img };
    let img = rotate(orient(img, orientation), s.rotation);
    Ok(Some(encode(&img)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::fixtures;

    #[test]
    fn sizes_snap_up() {
        assert_eq!(snap_size(10), 256);
        assert_eq!(snap_size(300), 512);
        assert_eq!(snap_size(9999), 2048);
    }

    #[tokio::test]
    async fn thumbnails_are_cached_oriented_and_rotated() {
        let dir = tempfile::tempdir().unwrap();
        let photo = dir.path().join("a.jpg");
        fixtures::jpeg(&photo, 600, 300, None);
        let cache = dir.path().join("cache");
        let src = Source {
            id: 7,
            path: photo.clone(),
            ext: "jpg".into(),
            kind: media::Kind::Photo,
            mtime: 1,
            orientation: 1,
            rotation: 90,
            duration_ms: 0,
        };
        let bytes = get(&cache, src.clone(), 256).await.unwrap().unwrap();
        let img = image::load_from_memory(&bytes).unwrap();
        // 600x300 rotated a quarter turn, long edge 256.
        assert_eq!((img.width(), img.height()), (128, 256));
        assert!(cache_path(&cache, &src, 256).exists());
        forget(&cache, 7);
        assert!(!cache_path(&cache, &src, 256).exists());
        // HEIC with no data: no thumbnail, no error.
        let heic = dir.path().join("x.unknown");
        std::fs::write(&heic, b"nope").unwrap();
        let none = Source { path: heic, ext: "raw".into(), ..src };
        assert!(get(&cache, none, 256).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn videos_get_metadata_and_a_poster_when_ffmpeg_exists() {
        if !media::has_ffmpeg() || !media::has_ffprobe() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let clip = dir.path().join("clip.mp4");
        let ok = std::process::Command::new(media::ffmpeg_bin())
            .args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=10", "-t", "2",
                   "-metadata", "creation_time=2024-05-01T10:00:00Z", "-metadata", "location=+41.8902+012.4923/"])
            .arg(&clip)
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !ok {
            return;
        }
        let info = media::video_info(&clip).unwrap();
        assert_eq!((info.width, info.height, info.duration_ms), (320, 240, 2000));
        assert_eq!(info.created.as_deref(), Some("2024-05-01 10:00:00"));
        assert_eq!(info.location, Some((41.8902, 12.4923)));
        let src = Source { id: 1, path: clip, ext: "mp4".into(), kind: media::Kind::Video, mtime: 1, orientation: 1, rotation: 0, duration_ms: 2000 };
        let bytes = get(&dir.path().join("c"), src, 256).await.unwrap().unwrap();
        let img = image::load_from_memory(&bytes).unwrap();
        assert_eq!((img.width(), img.height()), (256, 192));
    }
}
