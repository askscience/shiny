//! Calc plugin — a spreadsheet: workbooks of several sheets with formulas,
//! formats, sorting, filters and charts, `.ods` / `.xlsx` in and out.

pub mod engine;
pub mod numfmt;
pub mod ods_io;
pub mod plugin;
pub mod routes;
pub mod search;
pub mod store;
pub mod tools;
pub mod workbook;
pub mod xlsx;

pub use plugin::CalcPlugin;
