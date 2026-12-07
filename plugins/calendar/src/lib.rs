//! Calendar plugin: calendars with colours, single, multi-day and recurring
//! events, per-event reminders fired by the plugin process, ICS import and
//! export, and two-way CalDAV sync. The Calendar window has month, week, day
//! and agenda views; agent tools cover the same capabilities.

pub mod caldav;
pub mod crypto;
pub mod date;
pub mod ics;
pub mod plugin;
pub mod reminders;
pub mod routes;
pub mod rrule;
pub mod search;
pub mod store;
pub mod tools;

pub use plugin::CalendarPlugin;
