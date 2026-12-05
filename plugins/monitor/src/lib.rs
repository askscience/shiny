//! Monitor plugin: CPU, memory, GPU, temperatures, disks, network, battery
//! and processes, read from `/proc` and `/sys` only while someone looks.

pub mod gpu;
pub mod guard;
pub mod kill;
pub mod plugin;
pub mod procs;
pub mod routes;
pub mod sampler;
pub mod sys;
pub mod tools;

pub use plugin::MonitorPlugin;
