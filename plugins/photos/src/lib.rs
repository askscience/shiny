//! Photos plugin: the photo library. Indexes the Pictures folder, added
//! folders and plugged-in cameras' DCIM (EXIF dates, cameras, GPS), caches
//! thumbnails and video posters, names photo places through OpenStreetMap,
//! and keeps user albums, favourites and a trash shared with Files. Its
//! photo editor (`editor`, formerly the Image plugin) edits pictures
//! non-destructively. Agent tools cover all of it.

pub mod editor;
pub mod library;
pub mod media;
pub mod meta;
pub mod ops;
pub mod paths;
pub mod places;
pub mod plugin;
pub mod routes;
pub mod search;
pub mod store;
pub mod stream;
pub mod thumbs;
pub mod tools;

pub use plugin::PhotosPlugin;
