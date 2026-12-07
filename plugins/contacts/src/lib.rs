//! Contacts plugin: the address book. Contacts with name parts, photos,
//! labelled emails/phones/addresses, groups and favourites; accent-insensitive
//! search; duplicate merging; vCard import/export; birthdays; optional CardDAV
//! sync; agent tools for all of it.

pub mod announcer;
pub mod birthdays;
pub mod carddav;
pub mod crypto;
pub mod dupes;
pub mod home;
pub mod model;
pub mod ops;
pub mod photo;
pub mod plugin;
pub mod routes;
pub mod search;
pub mod store;
pub mod text;
pub mod tools;
pub mod vcard;

pub use plugin::ContactsPlugin;
