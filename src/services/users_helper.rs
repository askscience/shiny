//! Client for `shiny-users-helper`, the root helper behind Settings > Users
//! (`crates/shiny-users-helper`).
//!
//! The helper decides everything from this process's uid (`SO_PEERCRED`):
//! who is asking, whether they are an administrator, and checks their
//! password itself. This client only carries requests and answers; it never
//! logs a request, because requests carry passwords.

use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

/// The helper's answer: `code` is `success` or why not (see the helper's
/// `protocol.rs`).
#[derive(Debug, Clone)]
pub struct Answer {
    pub ok: bool,
    pub code: String,
    pub message: String,
    pub data: Value,
}

impl Answer {
    fn unavailable(message: impl Into<String>) -> Self {
        Self { ok: false, code: "unavailable".into(), message: message.into(), data: Value::Null }
    }
}

/// Send one request. Removing a big home folder can take minutes, so the
/// timeout is generous for changes and short for reads.
pub async fn call(sock: &str, request: &Value) -> Answer {
    let op = request.get("op").and_then(Value::as_str).unwrap_or("");
    let limit = if matches!(
        op,
        "whoami" | "list" | "ping" | "family-get" | "family-tick" | "family-usage" | "family-trophies" | "family-event"
            | "family-share" | "family-seen"
    ) {
        5
    } else {
        600
    };
    match tokio::time::timeout(Duration::from_secs(limit), roundtrip(sock, &request.to_string())).await {
        Ok(Ok(v)) => Answer {
            ok: v.get("ok").and_then(Value::as_bool).unwrap_or(false),
            code: v.get("code").and_then(Value::as_str).unwrap_or("failed").to_string(),
            message: v.get("message").and_then(Value::as_str).unwrap_or("").to_string(),
            data: v.get("data").cloned().unwrap_or(Value::Null),
        },
        Ok(Err(e)) => {
            tracing::debug!("users helper unavailable: {e}");
            Answer::unavailable("account management is not installed on this computer")
        }
        Err(_) => {
            tracing::warn!("users helper timed out ({op})");
            Answer::unavailable("account management did not answer")
        }
    }
}

async fn roundtrip(sock: &str, line: &str) -> std::io::Result<Value> {
    let stream = UnixStream::connect(sock).await?;
    let (read_half, mut write_half) = stream.into_split();
    write_half.write_all(line.as_bytes()).await?;
    write_half.write_all(b"\n").await?;
    write_half.flush().await?;
    let mut reader = BufReader::new(read_half);
    let mut buf = String::new();
    reader.read_line(&mut buf).await?;
    serde_json::from_str(buf.trim()).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
}
