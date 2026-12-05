//! Editor plugin: a plain text and code editor for files in the user's home.
//!
//! The window (`web/`) does the editing; this crate reads and writes the files
//! inside the home sandbox, keeps the recent-files list and the open-tab
//! session (with drafts of unsaved buffers), and gives the assistant the same
//! abilities as tools (`editor_open`, `editor_read`, `editor_write`,
//! `editor_patch`, `editor_find`, `editor_list_open`).

pub mod edits;
pub mod fsx;
pub mod plugin;
pub mod routes;
pub mod store;
pub mod tools;

pub use plugin::EditorPlugin;
