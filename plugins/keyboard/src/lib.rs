//! Keyboard plugin: a virtual multi-language keyboard bar at the bottom of
//! the screen. It contributes NO skills, tools or persona (the AI never knows
//! it exists); the frontend owns the keyboard UI. The plugin serves the word
//! suggestions the keyboard shows above its keys (`suggest`, `routes`).

pub mod languages;
pub mod plugin;
pub mod prepare;
pub mod routes;
pub mod store;
pub mod suggest;

pub use plugin::KeyboardPlugin;
