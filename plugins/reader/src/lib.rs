//! Reader: an e-book reader. EPUB 2/3 (parsed here: OPF, NCX and nav,
//! chapters sanitized server-side), plain text, markdown and CBZ comics; PDFs
//! found in the library open in the PDF app. The window (`web/plugin.js`)
//! and the `reader_*` agent tools share one store (`store.rs`).

pub mod book;
pub mod css;
pub mod discover;
pub mod epub_write;
pub mod html;
pub mod library;
pub mod markdown;
pub mod paths;
pub mod plugin;
pub mod reading;
pub mod reflow;
pub mod routes;
pub mod routes_discover;
pub mod search;
pub mod store;
pub mod tools;

pub use plugin::ReaderPlugin;
