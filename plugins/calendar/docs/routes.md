# Calendar: REST routes

All routes are `auth`, registered in [`src/plugin.rs`](../src/plugin.rs) and
handled in [`src/routes.rs`](../src/routes.rs). Responses use
`{ "success": true, "data": ... }`. Path params arrive via the
`x-shiny-path-params` header (see
[runtime & ABI](../../../docs/plugins/runtime-abi.md)).

## Reading

| Method | Path | Query | Returns |
|---|---|---|---|
| `GET` | `/api/calendar/range` | `from`, `to` (or `month`, `date`), `calendars` (comma list of ids), `include_hidden`, `q`, `limit` (default 2000) | `{ from, to, items, count, calendars }` |
| `GET` | `/api/calendar/events` | same, plus `split=day` (default) or `split=none` | `{ from, to, events, count }` |
| `GET` | `/api/calendar/events/:id` | | the stored event (`overrides` for a series) |

`range` is the window's source and the designed extension point. Every item
is one **occurrence** with a `kind` (`"event"` today) so another plugin's items
(for example tasks with a due date, `kind: "task"`) can join the same list
without changing its shape. Item fields: `event_id`, `occurrence_date` (the
date that identifies this occurrence in a series), `title`, `date`,
`end_date`, `start_time`, `end_time`, `all_day`, `multi_day`, `recurring`,
`exception` (an edited occurrence), `rrule`, `reminders`, `calendar_id`,
`calendar_name`, `color`, `read_only`, `location`, `description`, `uid`.
Hidden calendars are left out unless `include_hidden=1`.

`events` keeps the original contract used by the core clock popover
(`?month=YYYY-MM&limit=1000`, grouped by `ev.date`): with the default
`split=day` a multi-day occurrence appears once **per day it covers**, each
entry with that day as `date` (plus `span_start`/`span_end`); the first day
keeps the start time, the middle days are all-day, the last day runs from
00:00 to the end time. So recurring and multi-day events show in the clock
with no core change.

## Changing events

| Method | Path | Body / query | Purpose |
|---|---|---|---|
| `POST` | `/api/calendar/events` | `{ title, date, end_date?, start_time?, end_time?, all_day?, rrule? \| recurrence?, reminders?, calendar_id?, location?, description? }` | Create. |
| `PUT` | `/api/calendar/events/:id` | partial fields plus `scope` (`this` \| `following` \| `all`) and `occurrence_date` | Update one occurrence, this and the following ones, or the series. |
| `DELETE` | `/api/calendar/events/:id` | `?scope=&occurrence_date=` | Delete with the same scopes. |

`recurrence` takes `{ freq, interval?, byday?, bymonthday?, bymonth?,
bysetpos?, until?, count? }` or an RRULE string; `null` or `""` stops a
series. `reminders` takes minutes (`[0, 10, 1440]`) or strings (`"1h"`).

## Calendars, files, accounts

| Method | Path | Body / query | Purpose |
|---|---|---|---|
| `GET` | `/api/calendar/calendars` | | `{ calendars, accounts }` |
| `POST` | `/api/calendar/calendars` | `{ name, color? }` | Create a calendar. |
| `PUT` | `/api/calendar/calendars/:id` | `{ name?, color?, hidden? }` | Rename, recolour, hide. |
| `DELETE` | `/api/calendar/calendars/:id` | | Delete with its events (not the default). |
| `POST` | `/api/calendar/import` | raw ICS body with `?calendar_id=`, or JSON `{ ics, calendar_id? }` (32 MB max) | `{ created, updated, skipped, calendar_id }` |
| `GET` | `/api/calendar/export` | `?event_id=` or `?calendar_id=` | `{ filename, ics, count }` |
| `GET` | `/api/calendar/accounts` | | `{ accounts }` (never the password) |
| `POST` | `/api/calendar/accounts` | `{ url, username, password, name?, sync_minutes? }` | Connect and run the first sync; nothing is kept on failure. Returns `{ account, sync }`. |
| `PUT` | `/api/calendar/accounts/:id` | `{ name?, password?, sync_minutes? }` | Edit. |
| `DELETE` | `/api/calendar/accounts/:id` | | Remove the account and its local calendars. |
| `POST` | `/api/calendar/accounts/:id/sync` | | Sync one account: `{ calendars, pushed, pulled, removed, errors, ok }`. |
| `POST` | `/api/calendar/sync` | | Sync every account of the user. |
| `GET` | `/api/calendar/reminders/due` | | `{ reminders, count }`: reminders the process fired and the desktop has not shown yet; they are marked delivered. Used by `web/hud.js`. |
