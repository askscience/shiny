//! Music plugin: the user's local music library, internet radio (Radio
//! Browser) and free legal streaming (Discover: Audius, the Internet Archive,
//! Jamendo with the user's own key) in one player window. It replaces the
//! earlier `radio` plugin (`replaces = ["radio"]` in `plugin.toml`).

pub mod artwork;
pub mod covers;
pub mod discover;
pub mod discover_routes;
pub mod enrich;
pub mod library;
pub mod paths;
pub mod plugin;
pub mod radio_browser;
pub mod radio_routes;
pub mod routes;
pub mod search;
pub mod state;
pub mod store;
pub mod stream;
pub mod tags;
pub mod tools;

pub use plugin::MusicPlugin;
