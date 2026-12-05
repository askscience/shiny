//! Audio bytes for the window's `<audio>` element, with HTTP Range support.
//!
//! A ranged request (every media element sends one, which is what makes
//! seeking work) is answered `206 Partial Content` with one bounded window
//! of the file. The window is read here and returned as bytes rather than as
//! a file stream: a body stream opened on the plugin runtime cannot be polled
//! by the host (see the Files plugin's `raw` route and PLUGINS.md §15).

use std::path::Path;

use axum::body::Body;
use axum::http::header::{ACCEPT_RANGES, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE};
use axum::http::StatusCode;
use axum::response::Response;

use shiny_plugin_sdk::errors::AppError;

/// Largest window per ranged request; the player asks for the next one.
pub const RANGE_CHUNK: u64 = 2 * 1024 * 1024;
/// A request without `Range` gets the whole file only below this size.
const MAX_WHOLE: u64 = 64 * 1024 * 1024;

/// `bytes=a-b`, `bytes=a-`, `bytes=-n` against a file of `len` bytes, as an
/// inclusive `(start, end)`; `None` when unsatisfiable or not understood.
pub fn parse_range(header: &str, len: u64) -> Option<(u64, u64)> {
    if len == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    // Only the first range of a multi-range request is served.
    let spec = spec.split(',').next()?.trim();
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

/// Serve `path` as `content_type`, honouring `range`.
pub async fn serve(path: &Path, content_type: &str, range: Option<&str>) -> Result<Response, AppError> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let meta = tokio::fs::metadata(path)
        .await
        .map_err(|_| AppError::NotFound("file not found".into()))?;
    if !meta.is_file() {
        return Err(AppError::NotFound("file not found".into()));
    }
    let len = meta.len();
    let build = |status: StatusCode| {
        Response::builder()
            .status(status)
            .header(CONTENT_TYPE, content_type)
            .header(ACCEPT_RANGES, "bytes")
            .header(CACHE_CONTROL, "private, max-age=3600")
    };
    if let Some(header) = range {
        let Some((start, end)) = parse_range(header, len) else {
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
    if len > MAX_WHOLE {
        // Too big to send whole in one buffer: answer with the first window,
        // which every player accepts and continues from.
        return Box::pin(serve(path, content_type, Some("bytes=0-"))).await;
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
    fn ranges_parse_like_browsers_send_them() {
        assert_eq!(parse_range("bytes=0-", 1000), Some((0, 999)));
        assert_eq!(parse_range("bytes=100-199", 1000), Some((100, 199)));
        assert_eq!(parse_range("bytes=900-5000", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=0-1, 5-9", 1000), Some((0, 1)));
        assert_eq!(parse_range("bytes=1000-", 1000), None);
        assert_eq!(parse_range("bytes=5-1", 1000), None);
        assert_eq!(parse_range("bytes=-0", 1000), None);
        assert_eq!(parse_range("items=0-1", 1000), None);
        assert_eq!(parse_range("bytes=0-", 0), None);
    }

    async fn body(resp: Response) -> Vec<u8> {
        axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap().to_vec()
    }

    #[tokio::test]
    async fn a_range_request_gets_206_with_the_window() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.mp3");
        let data: Vec<u8> = (0..10_000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&path, &data).unwrap();

        let resp = serve(&path, "audio/mpeg", Some("bytes=100-199")).await.unwrap();
        assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(resp.headers()[CONTENT_RANGE], "bytes 100-199/10000");
        assert_eq!(resp.headers()[CONTENT_LENGTH], "100");
        assert_eq!(resp.headers()[ACCEPT_RANGES], "bytes");
        assert_eq!(resp.headers()[CONTENT_TYPE], "audio/mpeg");
        assert_eq!(body(resp).await, data[100..200].to_vec());

        let resp = serve(&path, "audio/mpeg", Some("bytes=-10")).await.unwrap();
        assert_eq!(resp.headers()[CONTENT_RANGE], "bytes 9990-9999/10000");
        assert_eq!(body(resp).await, data[9990..].to_vec());

        let resp = serve(&path, "audio/mpeg", Some("bytes=20000-")).await.unwrap();
        assert_eq!(resp.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(resp.headers()[CONTENT_RANGE], "bytes */10000");

        let resp = serve(&path, "audio/mpeg", None).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(body(resp).await, data);

        assert!(serve(&dir.path().join("missing.mp3"), "audio/mpeg", None).await.is_err());
    }

    #[tokio::test]
    async fn an_open_range_is_capped_to_one_window() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.flac");
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(RANGE_CHUNK * 3).unwrap();
        let resp = serve(&path, "audio/flac", Some("bytes=10-")).await.unwrap();
        assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);
        let end = 10 + RANGE_CHUNK - 1;
        assert_eq!(resp.headers()[CONTENT_RANGE], format!("bytes 10-{end}/{}", RANGE_CHUNK * 3).as_str());
    }
}
