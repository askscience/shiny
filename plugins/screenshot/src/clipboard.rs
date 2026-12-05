//! Put a PNG on the X clipboard.
//!
//! The app's clipboard service (web/js/clipboard.js) only carries text, and
//! a kiosk webview may refuse the async Clipboard API's image write, so the
//! local copy goes through `xclip`: it takes the bytes on stdin, forks into
//! the background and serves the CLIPBOARD selection as `image/png` until
//! something else is copied. The window falls back to the browser API when
//! this is not possible (no xclip, a remote client).

use std::io::Write;
use std::process::{Command, Stdio};

/// Is `xclip` on the PATH?
pub fn available() -> bool {
    which("xclip")
}

fn which(bin: &str) -> bool {
    std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).any(|d| d.join(bin).is_file()))
        .unwrap_or(false)
}

/// Copy `png` to the CLIPBOARD selection of the session's X display.
pub fn copy_png(png: &[u8]) -> Result<(), String> {
    if !available() {
        return Err("xclip is not installed".into());
    }
    let display = crate::grab::display_name().ok_or(crate::grab::UNSUPPORTED)?;
    let mut child = Command::new("xclip")
        .args(["-selection", "clipboard", "-t", "image/png", "-i"])
        .env("DISPLAY", display)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        // Not piped: the forked selection server keeps its copy of the
        // descriptors open, so reading a pipe to its end would block here.
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("cannot run xclip: {e}"))?;
    child
        .stdin
        .take()
        .ok_or("xclip has no stdin")?
        .write_all(png)
        .map_err(|e| format!("xclip: {e}"))?;
    // xclip exits once it has forked its selection server.
    let status = child.wait().map_err(|e| format!("xclip: {e}"))?;
    if !status.success() {
        return Err(format!("xclip failed ({status})"));
    }
    Ok(())
}
