//! Notes: markdown notes with checklists, #tags, pinned notes, an archive, a
//! trash, pictures stored with the note and SQLite FTS5 full-text search.
//! The window (`web/plugin.js`) and the `notes_*` agent tools share one
//! store (`store.rs`).

pub mod plugin;
pub mod routes;
pub mod search;
pub mod store;
pub mod text;
pub mod tools;

pub use plugin::NotesPlugin;
