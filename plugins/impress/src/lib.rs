//! Impress plugin — presentation builder for open .odp slide decks.

pub mod model;
pub mod odpx;
pub mod package;
pub mod plugin;
pub mod pptx;
pub mod routes;
pub mod search;
pub mod store;
pub mod tools;

pub use plugin::ImpressPlugin;
