//! File bytes for the viewer's `<img>` and `<video>`, with HTTP Range
//! support (a video element seeks with ranged requests). One bounded window
//! is read per request and returned as bytes: a body stream opened on the
//! plugin runtime cannot be polled by the host (PLUGINS.md §15), the same
//! reason Music and Files read windows.

use std::path::Path;

use axum::body::Body;
use axum::http::header::{ACCEPT_RANGES, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE};
use axum::http::StatusCode;
use axum::response::Response;

use shiny_plugin_sdk::errors::AppError;

pub const RANGE_CHUNK: u64 = 4 * 1024 * 1024;
const MAX_WHOLE: u64 = 96 * 1024 * 1024;

pub fn parse_range(header: &str, len: u64) -> Option<(u64, u64)> {
    if len == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?.split(',').next()?.trim();
    let (a, b) = spec.split_once('-')?;
    let (start, end) = if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        if n == 0 {
            return None;
        }
        (len.saturating_sub(n), len - 1)
    } else {
        let start: u64 = a.parse().ok()?;
        let end = if b.is_empty() { len - 1 } else { b.parse::<u64>().ok()?.min(len - 1) };
        (start, end)
    };
    if start > end || start >= len {
        return None;
    }
    Some((start, end))
}

/// `attachment` with an ASCII fallback and the UTF-8 name (RFC 6266).
pub fn attachment(name: &str) -> String {
    let ascii: String = name
        .chars()
        .map(|c| if (c.is_ascii_graphic() && c != '"' && c != '\\') || c == ' ' { c } else { '_' })
        .collect();
    format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{}", shiny_plugin_sdk::services::percent_encode(name))
}

pub async fn serve(path: &Path, content_type: &str, range: Option<&str>, download: Option<&str>) -> Result<Response, AppError> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let meta = tokio::fs::metadata(path).await.map_err(|_| AppError::NotFound("file not found".into()))?;
    if !meta.is_file() {
        return Err(AppError::NotFound("file not found".into()));
    }
    let len = meta.len();
    let build = |status: StatusCode| {
        let mut b = Response::builder()
            .status(status)
            .header(CONTENT_TYPE, content_type)
            .header(ACCEPT_RANGES, "bytes")
            .header(CACHE_CONTROL, "private, max-age=3600");
        if let Some(name) = download {
            b = b.header(CONTENT_DISPOSITION, attachment(name));
        }
        b
    };
    let range = match range {
        Some(r) => Some(r.to_string()),
        None if len > MAX_WHOLE && download.is_none() => Some("bytes=0-".to_string()),
        None => None,
    };
    if let Some(header) = range {
        let Some((start, end)) = parse_range(&header, len) else {
            return build(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(CONTENT_RANGE, format!("bytes */{len}"))
                .body(Body::empty())
                .map_err(|e| AppError::Internal(e.to_string()));
        };
        let end = end.min(start + RANGE_CHUNK - 1);
        let mut file = tokio::fs::File::open(path).await?;
        file.seek(std::io::SeekFrom::Start(start)).await?;
        let mut buf = vec![0u8; (end - start + 1) as usize];
        file.read_exact(&mut buf).await?;
        return build(StatusCode::PARTIAL_CONTENT)
            .header(CONTENT_LENGTH, buf.len().to_string())
            .header(CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
            .body(Body::from(buf))
            .map_err(|e| AppError::Internal(e.to_string()));
    }
    if len > 1024 * 1024 * 1024 {
        return Err(AppError::BadRequest("file too large to download in one piece".into()));
    }
    let bytes = tokio::fs::read(path).await?;
    build(StatusCode::OK)
        .header(CONTENT_LENGTH, bytes.len().to_string())
        .body(Body::from(bytes))
        .map_err(|e| AppError::Internal(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-", 1000), Some((0, 999)));
        assert_eq!(parse_range("bytes=100-199", 1000), Some((100, 199)));
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=1000-", 1000), None);
        assert_eq!(parse_range("items=0-1", 1000), None);
    }

    #[tokio::test]
    async fn ranged_and_whole_responses() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("v.mp4");
        let data: Vec<u8> = (0..5000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&p, &data).unwrap();
        let r = serve(&p, "video/mp4", Some("bytes=10-19"), None).await.unwrap();
        assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(r.headers()[CONTENT_RANGE], "bytes 10-19/5000");
        let r = serve(&p, "video/mp4", None, Some("v.mp4")).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        assert!(r.headers()[CONTENT_DISPOSITION].to_str().unwrap().starts_with("attachment"));
        assert!(serve(&dir.path().join("none"), "x", None, None).await.is_err());
    }
}
