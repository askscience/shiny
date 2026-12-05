//! Files plugin cdylib entry — see `plugin.rs` for the trait implementation.

pub mod archive;
pub mod bookmarks;
pub mod fs_util;
pub mod plugin;
pub mod preview;
pub mod routes;
pub mod share;
pub mod tools;
pub mod volumes;

pub use plugin::FilesPlugin;
