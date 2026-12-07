//! What Contacts offers to the desktop search (`shiny_plugin_sdk::search`):
//! one item per contact, the display name as the title, the organisation (or
//! the first email, or phone) as the subtitle, and the emails, phones,
//! addresses, websites, groups and notes as the body. The host keeps the body
//! only when the user allows contents for Contacts.
//!
//! The store calls [`changed`] and [`gone`] after each single write; bulk
//! writers (vCard import, CardDAV sync, group edits, account removal) use the
//! store's quiet variants and send one batch with [`changed_many`]. [`all`]
//! is the full list for a rebuild.

use std::sync::Arc;

use serde_json::json;
use shiny_plugin_sdk::search::{put_soon, remove_soon, SearchItem};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::AppError;

use crate::model::Contact;

/// The most contacts offered to a rebuild.
const LIMIT: usize = 20_000;

/// `updated_at` ("YYYY-MM-DD HH:MM:SS", UTC) as Unix seconds; now when empty.
fn secs(updated_at: &str) -> i64 {
    chrono::NaiveDateTime::parse_from_str(updated_at, "%Y-%m-%d %H:%M:%S")
        .map(|t| t.and_utc().timestamp())
        .unwrap_or_else(|_| chrono::Utc::now().timestamp())
}

fn subtitle(c: &Contact) -> String {
    let org = [c.title.as_str(), c.company.as_str()]
        .iter()
        .filter(|s| !s.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(", ");
    if !org.is_empty() {
        return org;
    }
    if let Some(e) = c.emails.first() {
        return e.value.clone();
    }
    c.phones
        .first()
        .map(|p| p.value.clone())
        .unwrap_or_default()
}

fn body(c: &Contact) -> String {
    let mut lines: Vec<String> = Vec::new();
    if !c.nickname.is_empty() {
        lines.push(c.nickname.clone());
    }
    if !c.department.is_empty() {
        lines.push(c.department.clone());
    }
    lines.extend(c.emails.iter().map(|e| e.value.clone()));
    lines.extend(c.phones.iter().map(|p| p.value.clone()));
    lines.extend(c.addresses.iter().map(|a| a.one_line()));
    lines.extend(c.urls.iter().map(|u| u.value.clone()));
    if !c.groups.is_empty() {
        lines.push(c.groups.join(", "));
    }
    if !c.birthday.is_empty() {
        lines.push(c.birthday.clone());
    }
    if !c.notes.is_empty() {
        lines.push(c.notes.clone());
    }
    lines.join("\n")
}

pub fn item(c: &Contact) -> SearchItem {
    SearchItem::new(&c.id, "contact", c.display_name())
        .subtitle(subtitle(c))
        .body(body(c))
        .open(json!({ "contact_id": c.id }))
        .updated(secs(&c.updated_at))
}

/// One contact was written.
pub fn changed(uid: &str, c: &Contact) {
    changed_many(uid, std::slice::from_ref(c));
}

/// Several contacts were written (an import, a sync): one update.
pub fn changed_many(uid: &str, contacts: &[Contact]) {
    if contacts.is_empty() {
        return;
    }
    put_soon(uid, contacts.iter().map(item).collect());
}

/// Contacts deleted.
pub fn gone(uid: &str, ids: Vec<String>) {
    if !ids.is_empty() {
        remove_soon(uid, ids);
    }
}

/// Every contact of one user, the most recently changed first.
pub async fn all(ctx: Arc<PluginCtx>, uid: String) -> Result<Vec<SearchItem>, AppError> {
    let mut contacts = crate::store::list(ctx.db(), &uid)?;
    contacts.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    contacts.truncate(LIMIT);
    Ok(contacts.iter().map(item).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Address, ContactInput, Labeled};

    #[test]
    fn a_contact_becomes_an_item_that_opens_it() {
        let db = crate::store::testdb::open("search-item");
        let mut c = Contact::default();
        c.apply(ContactInput {
            given_name: Some("Mario".into()),
            family_name: Some("Rossi".into()),
            company: Some("ACME".into()),
            notes: Some("Met at the fair".into()),
            emails: Some(vec![Labeled {
                label: "work".into(),
                value: "mario@acme.it".into(),
            }]),
            phones: Some(vec![Labeled {
                label: "mobile".into(),
                value: "+39 333 1234567".into(),
            }]),
            addresses: Some(vec![Address {
                city: "Roma".into(),
                street: "Via Roma 1".into(),
                ..Default::default()
            }]),
            ..Default::default()
        })
        .unwrap();
        crate::store::insert_quiet(&db, "u1", &mut c).unwrap();
        let stored = crate::store::require(&db, "u1", &c.id).unwrap();
        let it = item(&stored);
        assert_eq!(it.kind, "contact");
        assert_eq!(it.title, "Mario Rossi");
        assert_eq!(it.subtitle, "ACME");
        for part in [
            "mario@acme.it",
            "+39 333 1234567",
            "Via Roma 1, Roma",
            "Met at the fair",
        ] {
            assert!(it.body.contains(part), "body lacks {part}: {}", it.body);
        }
        assert_eq!(it.open, json!({ "contact_id": stored.id }));
        assert!(it.updated > 0);

        // Without an organisation the subtitle is the email.
        let mut bare = stored.clone();
        bare.company.clear();
        assert_eq!(subtitle(&bare), "mario@acme.it");
    }
}
