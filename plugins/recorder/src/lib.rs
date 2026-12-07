//! Recorder: voice memos. The window (`web/plugin.js`) records the
//! microphone with MediaRecorder (Opus in WebM) and uploads a chunk every
//! second, so a crash loses at most the last second. Recordings are plain
//! files in the user's home (`~/Recordings` by default) with their metadata,
//! peaks and transcript in SQLite. Transcripts come from the desktop's
//! Faster Whisper sidecar; trimming and conversion use ffmpeg when present.

pub mod files;
pub mod media;
pub mod ops;
pub mod plugin;
pub mod routes;
pub mod search;
pub mod store;
pub mod tools;
pub mod transcribe;
pub mod transcript;
pub mod whisper;

pub use plugin::RecorderPlugin;
