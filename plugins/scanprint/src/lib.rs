//! Scan & Print: the place to add, manage and test printers and to follow
//! the print queue (and, later, to scan).
//!
//! Printing itself is the core's (`/api/print*`, `crates/shiny-print`), so
//! every window prints with or without this plugin. Here: finding printers
//! on the network ([`discover`]), adding and managing CUPS queues
//! ([`admin`]), and a test page ([`testpage`]).

pub mod admin;
pub mod discover;
pub mod plugin;
pub mod routes;
pub mod testpage;

pub use plugin::ScanPrintPlugin;
