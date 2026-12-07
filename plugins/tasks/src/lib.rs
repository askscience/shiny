//! Tasks plugin: to-dos in lists with due dates, priorities, subtasks,
//! repeat rules and reminders, a Tasks window and agent tools over the same
//! data. Reminders are fired by the plugin process (`reminders.rs`) and
//! shown by the plugin's always-loaded `web/hud.js`.

pub mod dates;
pub mod input;
pub mod parse;
pub mod plugin;
pub mod reminders;
pub mod routes;
pub mod search;
pub mod store;
pub mod tools;

pub use plugin::TasksPlugin;
