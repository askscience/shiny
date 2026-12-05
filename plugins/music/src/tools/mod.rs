//! The Music plugin's agent tools. Every capability of the window is here
//! too: the radio (`radio.rs`), Discover streaming and downloads
//! (`discover.rs`) and the local library, playback control,
//! queue, favourites, playlists, lookups and tag writing (`library.rs`).
//!
//! Playback happens in the window's `<audio>` element, so the playback tools
//! return what to play (track ids, a command) and the window, listening to
//! the `agent:actions` event, does it.

mod discover;
mod library;
mod radio;

use std::sync::Arc;

use shiny_plugin_sdk::tools::Tool;

pub use discover::{Discover, Download};
pub use library::*;
pub use radio::*;

/// Every tool, in the order the model reads them.
pub fn all() -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(Play),
        Arc::new(Control),
        Arc::new(Stop),
        Arc::new(QueueAdd),
        Arc::new(NowPlaying),
        Arc::new(Search),
        Arc::new(Browse),
        Arc::new(Favorite),
        Arc::new(Playlists),
        Arc::new(PlaylistCreate),
        Arc::new(PlaylistEdit),
        Arc::new(LibraryTool),
        Arc::new(Lookup),
        Arc::new(WriteTags),
        Arc::new(Discover),
        Arc::new(Download),
        Arc::new(RadioSearch),
        Arc::new(RadioPlay),
        Arc::new(RadioStations),
        Arc::new(RadioFavorite),
    ]
}
