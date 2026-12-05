# Contacts agent tools

The skill in `skills/contacts.md` tells the assistant to look people up with
`contacts_search` before it writes to them. For example, "scrivi a Marco"
becomes `contacts_search`, then `mail_send` to the email it found. If several
contacts match, the assistant asks which one; if none does, it asks for the
address.

Contacts can be named by `contact_id` or by a name that matches exactly one
contact. An ambiguous name returns an error listing the candidates.

| Tool | Params | Does |
|---|---|---|
| `contacts_search` | `query?`, `group?`, `favorites?`, `limit?` (10) | Finds contacts (accent-insensitive, every word must match). Returns `contact_id`, `name`, `emails`, `phones`, `company`, `groups`, `birthday` |
| `contacts_get` | `contact_id` | Every field of one contact. Opens it in the window |
| `contacts_create` | contact fields, `account?`, `photo_path?` | Adds a contact. Needs a name, company, email or phone |
| `contacts_update` | `contact_id` and fields; `add_emails`, `add_phones`, `add_groups`; `favorite`; `photo_path` or `remove_photo`; `account` | Changes only what is passed. A list replaces the stored list |
| `contacts_delete` | `contact_id` or `contact_ids`, `confirm: true` | Deletes permanently, on the CardDAV server too |
| `contacts_import` | `path` (a .vcf in the home) or `vcf` text, `account?` | Imports cards. A known UID updates the contact |
| `contacts_export` | `contact_ids?`, `query?`, `group?`, `version?`, `path?` | Writes a .vcf (default `Documents/<name>.vcf`, never overwrites). Returns a home-relative `path` usable as a `mail_send` attachment |
| `contacts_birthdays` | `from?`, `to?`, `days?` (30) | Birthdays in a range, with the age reached |
| `contacts_groups` | `action` list/add/remove/rename/delete, `group`, `to`, `contact_ids` | Manages groups |
| `contacts_duplicates` | | Groups of likely duplicates, with a reason |
| `contacts_merge` | `contact_ids` (two or more, the first is kept) | Merges them |
| `contacts_sync` | `account?` | Syncs CardDAV accounts. Accounts are added only in the window, so passwords never go through the chat |
| `contacts_settings` | `birthday_reminders?`, `sort_order?` | Reads or changes the preferences |

Field names and their aliases are accepted loosely:
- `email`, `phone` and `url` for a single value;
- `first_name`, `last_name`, `surname`, `organization`, `job_title`, `note`
  and `full_name`.

Emails, phones and URLs can be plain strings or `{label, value}` objects.
Birthdays accept `YYYY-MM-DD`, `--MM-DD`, `DD/MM/YYYY` and ISO date-times.

After `contacts_get`, `contacts_create`, `contacts_update` and
`contacts_merge`, the window reloads and opens the contact. After the other
tools that change data, it reloads the list.
