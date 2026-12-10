//! Scan & Print: the place to add, manage and test printers and to follow
//! the print queue, and to scan.
//!
//! Printing itself is the core's (`/api/print*`, `crates/shiny-print`), so
//! every window prints with or without this plugin. Here: finding printers
//! on the network ([`discover`]), adding and managing CUPS queues
//! ([`admin`]), a test page ([`testpage`]), and scanning through SANE
//! ([`sane`]) into pages kept until saved ([`pages`], [`scan_routes`]).

pub mod admin;
pub mod discover;
pub mod pages;
pub mod plugin;
pub mod routes;
pub mod sane;
pub mod scan_routes;
pub mod testpage;
pub mod tools;

pub use plugin::ScanPrintPlugin;
