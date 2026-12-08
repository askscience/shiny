//! Videos plugin: the user's own videos (a library of folders, shows and
//! episodes, resume where you left off) and free, legal streaming (Discover:
//! the Internet Archive, PeerTube, Wikimedia Commons, NASA, TED, video
//! podcasts, and YouTube through its embed player) in one player
//! window. Files the browser engine cannot decode are remuxed or converted
//! with ffmpeg into a cache first (`convert.rs`).

pub mod convert;
pub mod discover;
pub mod discover_routes;
pub mod library;
pub mod media;
pub mod paths;
pub mod plugin;
pub mod podcast_routes;
pub mod routes;
pub mod search;
pub mod state;
pub mod store;
pub mod stream;
pub mod tools;
pub mod youtube_routes;

pub use plugin::VideosPlugin;
