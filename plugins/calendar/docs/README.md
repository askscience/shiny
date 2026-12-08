# Calendar plugin

A calendar with recurring and multi-day events, several coloured calendars,
reminders fired by the plugin process, ICS import/export and two-way CalDAV
sync. Month, week, day and agenda views; fifteen agent tools.

| | |
|---|---|
| Plugin name | `calendar` |
| Category | `Office` |
| Runtime | `process` (not idle-stopped: it fires reminders and syncs) |
| Crate | `shiny-calendar-plugin` |
| Database tables | `calendar_events`, `calendar_calendars`, `calendar_accounts`, `calendar_tombstones`, `calendar_reminders_fired` |
| Web surface | `web/plugin.js` (window), `web/hud.js` (reminder banners), `web/widget.js` (desktop widget, prefix `calendar-w-*`), prefix `calendar-*` |

## What it adds

- The `calendar_*` tools ([tools.md](tools.md)).
- The `/api/calendar/*` routes ([routes.md](routes.md)).
- The Calendar window ([window.md](window.md)).
- The "Today" desktop widget: today's events, the next days and a mini
  month ([window.md](window.md#widget)).
- Reminder notifications, with or without the window open (below).
- The Tasks plugin's tasks (checkable) and Contacts' birthdays in every
  view, as hideable "Tasks" and "Birthdays" pseudo-calendars, when those
  plugins are installed. The window fetches them itself
  ([window.md](window.md#tasks-and-birthdays)); the tools and routes cover
  calendar events only.

## Data model

- **Calendars** (`calendar_calendars`): name, colour, hidden flag, position.
  Every user has a default calendar, "Personal", created on first use; older
  events are assigned to it. A calendar may belong to a CalDAV account
  (`account_id`, `remote_url`, `ctag`, `read_only`).
- **Events** (`calendar_events`): `date` and `end_date` (always set; equal for
  single-day events), `start_time`/`end_time` (HH:MM) or `all_day`, title,
  location, notes, `reminders` (JSON list of minutes before the start), `uid`
  and `sequence` (iCalendar identity), and for CalDAV `href`, `etag`, `dirty`.
- **Recurrence** is stored RRULE-compatible: a series master carries `rrule`
  (`FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;UNTIL=20270630`) and `exdates`. An
  edited occurrence is an override row with `parent_id` and `recurrence_id`
  (the original date), the iCalendar model. `src/rrule.rs` parses, writes and
  expands rules at day level: FREQ DAILY/WEEKLY/MONTHLY/YEARLY, INTERVAL,
  COUNT, UNTIL, BYDAY (with ordinals such as `2TU`, `-1FR`), BYMONTHDAY,
  BYMONTH, BYSETPOS, WKST. Other parts (BYYEARDAY, BYWEEKNO, BYHOUR...) are
  kept in the stored rule but ignored when expanding.
- Edits to a series take a scope: `this` writes an override, `following`
  ends the series the day before (UNTIL) and starts a new one with a new UID,
  `all` changes the master (a date change shifts the series, its weekday
  rules, exceptions and overrides by the same number of days).
- Times are local wall-clock times. Imports convert UTC and VTIMEZONE times
  to the local zone; exports write `TZID` times with a generated VTIMEZONE.

## Reminders

`src/reminders.rs`. The background loop started in `plugin.rs` `on_load`
scans every 30 seconds, expands the occurrences that may need a reminder and
records each due one once per (event, occurrence, lead) in
`calendar_reminders_fired`. Hidden calendars stay quiet; all-day events
count from 09:00. A reminder missed while the process was down is still
delivered up to 10 minutes after the later of its fire time and the start.
`main.rs` runs the process without `idle_stop` so the loop keeps running.

`web/hud.js` (loaded whenever the plugin is installed) collects the
recorded reminders from `GET /api/calendar/reminders/due` and shows each
with `notify()` and an Open action. On a server with push (`plugin-notify`,
see [process-plugins.md](../../../docs/plugins/process-plugins.md#host-calls-push-notifications))
the loop pushes each new reminder with `host::notify` (kind `reminder`,
dedupe key `event:<id>:<occurrence>:<lead>`); the module takes the pushed
notice, collects at once and does not poll (it also collects when the page
becomes visible and when the push stream reconnects). On an older server it
polls every 30 seconds while the page is visible. The decision of what fires
and when is entirely in the process.

## ICS

`src/ics.rs` reads VCALENDAR files (line unfolding, VEVENT, VALARM triggers,
RRULE/EXDATE/RECURRENCE-ID, VTIMEZONE with RRULE or RDATE onsets, cancelled
occurrences become exdates) and writes RFC 5545 output folded at 75 octets.
Re-importing a file updates events with the same UID instead of duplicating.
The window imports through the shared file picker and accepts `.ics` files
opened from Files (`onOpenFromFiles('calendar')`); exports go through
`saveOrDownload`.

## CalDAV

`src/caldav.rs`, passwords encrypted with `src/crypto.rs` (AES-256-GCM, the
same scheme as Mail; key in `data/calendar.key` or
`SHINY_CALENDAR_KEY_FILE`).

- **Discovery**: the given URL, then `/.well-known/caldav`, then
  `current-user-principal`, then `calendar-home-set`, then the calendars in
  it (only those that hold VEVENTs; write privilege decides `read_only`).
- **Sync** (per calendar, on "Sync now" and every `sync_minutes`, default 15,
  5 to 1440): local deletions become `DELETE` with `If-Match`; local changes
  (`dirty`) become `PUT` with `If-Match` or `If-None-Match: *`; then, unless
  the CTag is unchanged, the ETags are listed and changed resources fetched
  with `calendar-multiget` (GET as a fallback); resources gone from the
  server are deleted locally. Calendars gone from the server are removed.
- **Limits**: Basic authentication only (no OAuth, so Google Calendar does
  not work; iCloud needs an app password); no `sync-collection` tokens, so
  each changed calendar is compared by a full ETag listing; on a conflict
  (`412`) the server's version wins and the local edit is dropped; VTODO and
  VJOURNAL are ignored; a `TZID` without a VTIMEZONE in the file is read as
  local time; reminders travel as VALARMs (read on import and sync, written
  on export and push), so other clients may alert as well; attendees and attachments are
  not modelled and are lost when an event edited here is pushed back.

## Desktop search

Calendar takes part in the launcher's search (`search = "titles"` in
`plugin.toml`, see [desktop-search.md](../../../docs/core/desktop-search.md)).
`src/search.rs` turns each event into an item keyed by its id. A recurring
series is one item (its master row); an occurrence edited on its own belongs
to its series and is not an item, unless its series is gone. The title is
the event's title, the subtitle its date, time, "↻" for a series and
the calendar's name, the body its location and description (kept only when
the user allows contents for Calendar). `open` is
`{ "event_id": id, "date": "YYYY-MM-DD" }`.

The store sends each change as it is written: `create_event`,
`update_event` and `delete_event` refresh the ids they touched (a split
series adds its new master), `write_resources` sends one batch for an ICS
import or a CalDAV pull, `update_calendar` refreshes a renamed calendar's
events and `delete_calendar` removes them. In `caldav.rs`, removing an
account, a calendar the server dropped, resources gone from the server and
stale UIDs of a pulled resource are removed from the index too. The full
list (`all`, at most 20000 events, most recently changed first) answers a
rebuild. The window opens an event handed to it from the launcher
(`showEvent`, from `plugin:focus` or `window.__pendingPluginFocus`): it goes
to the event's day and opens the event's dialog.

## Source layout

```
plugins/calendar/
├── plugin.toml
├── skills/calendar.md
├── migrations/001_init.sql, 002_calendars_recurrence_sync.sql
├── src/lib.rs, main.rs, plugin.rs   process entry, routes, background loop
├── src/store.rs                     calendars, events, occurrences, scopes
├── src/rrule.rs, date.rs            recurrence engine, date helpers
├── src/reminders.rs                 reminder scan and delivery
├── src/ics.rs                       iCalendar read/write
├── src/caldav.rs, crypto.rs         CalDAV accounts and sync
├── src/search.rs                    desktop search items
├── src/routes.rs, tools/mod.rs      REST routes, agent tools
└── web/plugin.js, plugin.css, model.js, hud.js, widget.js, widget.css, widgets.json, i18n/
```

## Tests

`cargo test -p shiny-calendar-plugin` (rrule, store scopes, reminders, ICS
round trips and time zones, and a two-way sync against a mock CalDAV server)
and `node plugins/calendar/web/model.test.mjs` (the window's date, layout,
drag and recurrence-form logic, and the task/birthday items).

## Related

[tools](tools.md) · [routes](routes.md) · [window](window.md) ·
[plugin system](../../../docs/plugins/README.md).
