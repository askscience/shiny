# Calendar: agent tools

Defined in [`src/tools/mod.rs`](../src/tools/mod.rs) (`tools::all()`), each
with aliases, a step label and a doc fragment. Every window capability has a
tool. Text returned to the model is English.

| Tool | Params | Does |
|---|---|---|
| `calendar_create` | `title`, `date`, `end_date?`, `start_time?`, `end_time?`, `all_day?`, `recurrence?`, `reminders?`, `calendar?`, `location?`, `description?` | Schedule an event (single, multi-day or recurring). |
| `calendar_list` | `month?` \| `from?`/`to?` \| `date?`, `calendar?`, `query?`, `include_hidden?`, `limit?` | Occurrences in a period, recurring events expanded. |
| `calendar_get` | `date` \| `event_id` | One day, or one event's stored record with its overrides. |
| `calendar_update` | `event_id`, `occurrence_date?`, `scope?`, any event field | Change one occurrence, this and following, or all. |
| `calendar_delete` | `event_id`, `confirm`, `occurrence_date?`, `scope?` | Delete with the same scopes. |
| `calendar_calendars` | none | Calendars and CalDAV accounts. |
| `calendar_calendar_create` | `name`, `color?` | New calendar. |
| `calendar_calendar_update` | `calendar`, `new_name?`, `color?`, `hidden?` | Rename, recolour, hide or show. |
| `calendar_calendar_delete` | `calendar`, `confirm` | Delete a calendar and its events. |
| `calendar_import` | `path` (in the user's home) \| `ics`, `calendar?` | Import an iCalendar file; same UID updates. |
| `calendar_export` | `event_id` \| `calendar`, `path?` | Write an .ics file (default `Documents/<name>.ics`). |
| `calendar_account_add` | `url`, `username`, `password`, `name?`, `sync_minutes?` | Connect a CalDAV account and sync. |
| `calendar_account_update` | `account`, `name?`, `password?`, `sync_minutes?` | Edit an account. |
| `calendar_account_remove` | `account`, `confirm` | Disconnect (the server keeps its data). |
| `calendar_sync` | `account?` | Sync now. |

Import and export paths are resolved inside the user's home (the request's
`os_home`, else `$HOME/.shiny/home/<user>`); paths that leave it are refused.

## Rules (from [`skills/calendar.md`](../skills/calendar.md))

- Always capture a title and a real date; never invent one.
- Repeating events use `recurrence`, never copies.
- Pass `event_id` (and `occurrence_date` for one occurrence) when changing or
  deleting; ask which occurrences when that is unclear.
- Deleting events, calendars or accounts needs an explicit request and
  `confirm:true`. Passwords are never repeated back.

## Registration

`plugin.rs` registers `crate::tools::all()` with the plugin builder.
