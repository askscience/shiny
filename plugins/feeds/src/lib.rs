//! Feeds: news (RSS, Atom, JSON Feed) and podcasts.
//!
//! Subscriptions are fetched by the plugin process in the background
//! (`service`), parsed in pure Rust (`parse`), stored in SQLite with an FTS5
//! index (`store`) and read in the window (`web/plugin.js`) through the REST
//! routes (`routes`) or by the assistant through the `feeds_*` and
//! `podcasts_*` tools (`tools`).

pub mod discover;
pub mod extract;
pub mod fetch;
pub mod html;
pub mod parse;
pub mod plugin;
pub mod routes;
pub mod service;
pub mod store;
pub mod suggest;
pub mod tools;

pub use plugin::FeedsPlugin;
