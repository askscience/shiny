//! Clock: alarms, timers, a stopwatch and a world clock.
//!
//! Alarms and timers live in the plugin's tables and are fired by a
//! background scheduler in the plugin process ([`scheduler`]), so they go off
//! with the window closed; the top-bar module (`web/hud.js`) rings them.

pub mod cities;
pub mod input;
pub mod plugin;
pub mod routes;
pub mod scheduler;
pub mod store;
pub mod time;
pub mod tools;

pub use plugin::ClockPlugin;
