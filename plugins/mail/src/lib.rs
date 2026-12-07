//! Mail plugin — mail client backed by pimalaya `io-email` (IMAP + SMTP).

pub mod attach;
pub mod cache;
pub mod compose;
pub mod crypto;
pub mod drafts;
pub mod imap;
pub mod mail;
pub mod plugin;
pub mod routes;
pub mod search;
pub mod session;
pub mod sync;
pub mod tools;

pub use plugin::MailPlugin;
