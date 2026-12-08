# Tasks plugin

To-dos with due dates, reminders, repeats and lists. A process plugin
(`runtime = "process"`), in the plugin catalogue.

## Features

- **Lists.** The built-in Inbox (virtual id `inbox`, cannot be renamed or
  deleted) plus user lists with a colour (red, orange, yellow, green, teal,
  blue, purple, pink, gray) and a catalogue icon. Deleting a list moves its
  tasks to the Inbox, or deletes them on request.
- **Tasks.** Title, notes, due date and optional time, priority (none, low,
  medium, high), a checklist of subtasks, and a repeat rule (daily, weekly,
  monthly, yearly, every N).
- **Completion with undo.** Completing a repeating task creates the next
  occurrence (its due date moved on until it is no longer in the past, the
  reminder shifted by the same step, the checklist unchecked). Undo reopens
  the task and removes that occurrence.
- **Smart views.** Today (due today plus overdue), Upcoming (due after
  today), Overdue (past dates, and today's tasks whose time has passed),
  Completed (by day of completion). Search covers titles and notes.
- **Reminders** as desktop notifications with Done and "In 10 minutes".
- **Quick add** in English and Italian (grammar below).
- **Drag to reorder**, and drag onto a list to move a task.
- **Calendar integration route** `GET /api/tasks/due` (see
  [routes.md](routes.md)). The window opens a task when another app asks
  (`plugin:focus` with `{ name: 'tasks', task_id }`, sent by Calendar and by
  a clicked reminder), switching to the task's list, also when the window
  was closed.
- **Desktop widget** "To do": the open tasks, due first, ticked off in
  place; one list or all ([window.md](window.md#widget)).
- **AI tools** and a skill, see [tools.md](tools.md).

## Manifest and process

`plugin.toml`: `runtime = "process"`, `migrations_dir = "migrations"`,
`skills_dir = "skills"`, `web_dir = "web"`, category Office.

`src/main.rs` runs the plugin with `Options { idle_stop: None }`. The
reminder scheduler lives in the plugin process, so an idle stop would
silence pending reminders until the next request. With no idle stop the
host keeps the process running and restarts it after a crash.

## Storage

`migrations/001_init.sql` (append-only): `tasks_lists`, `tasks_items`,
`tasks_subtasks`, all keyed by `user_id`. Dates and times are local wall
clock text: `YYYY-MM-DD`, `HH:MM`, and `YYYY-MM-DDTHH:MM` for `remind_at`.

## Reminders

1. `src/reminders.rs` starts one loop on load. It marks due reminders as
   fired (`reminder_fired = 1`), then sleeps until the next reminder, at
   most 15 seconds. Reminders more than 24 hours late (the machine was off)
   are fired silently instead of flooding the desktop.
2. On a server with push (`plugin-notify`, see
   [process-plugins.md](../../../docs/plugins/process-plugins.md#host-calls-push-notifications)),
   the loop also pushes each fired, not yet shown reminder with
   `host::notify` (kind `reminder`, dedupe key `task:<id>:<remind_at>`,
   clicking opens the task).
3. `web/hud.js` is loaded by core's `pluginHud.js` on every desktop where
   the plugin is installed, window open or not. It reads
   `GET /api/tasks/reminders/pending`, shows each reminder with `notify()`,
   and acknowledges them with `POST /api/tasks/reminders/ack` so no other
   desktop shows them again. With push it does that when a notice arrives
   (it takes the `plugin:notify` event, so core draws no second banner),
   when the page becomes visible and when the push stream reconnects, and
   does not poll. Without push it polls every 15 seconds while the page is
   visible.
4. A notification's Done or "In 10 minutes" action completes or snoozes
   the task through the routes and dispatches `tasks:changed`.

Defaults: a task with a time reminds at that time; a task with only a date
reminds only when asked (`remind`), at 09:00. An "at due" reminder follows
the due time when it changes; changing a reminder resets its fired state.

## Quick add grammar

`src/parse.rs` (`parse_quick`), shared by the window, the `/parse` preview
and the tools' `quick` parameter. Everything that is not recognised stays
in the title.

| Part | English | Italian |
|---|---|---|
| Day | today, tomorrow, day after tomorrow, monday, next friday, in 3 days, in 2 weeks, next week, next month, 25/12 (day first), 2026-12-25, dec 25, weekend, end of month | oggi, domani, dopodomani, lunedì, venerdì prossimo, tra 3 giorni, fra 2 settimane, la settimana prossima, 25/12, 25 dicembre, fine mese |
| Time | at 9, 9am, 5:30pm, 17:00 | alle 9, alle 17.30 |
| Daypart | morning, afternoon, evening, tonight, noon, midnight | mattina, pomeriggio, sera, stasera, mezzogiorno, mezzanotte |
| Priority | `!`, `!!`, `!!!`, `!low`, `!medium`, `!high`, `!urgent` | `!bassa`, `!media`, `!alta`, `!urgente` |
| List | `#shopping`, `#work_stuff` (underscore = space) | same |
| Repeat | every day, daily, weekly, every 2 weeks, every monday | ogni giorno, ogni settimana, ogni 2 mesi, tutti i giorni, ogni lunedì |
| Reminder | remind me, remind me to … | ricordami di … |

A bare number is a time only after "at"/"alle" or before "am"/"pm", so
"buy 2 apples" keeps its number.

Example: `buy milk tomorrow 9am !high #shopping` gives the title "buy
milk", due tomorrow at 09:00, high priority, in the Shopping list (created
if missing), reminding at 09:00.

## Desktop search

Tasks takes part in the launcher's search (`search = "titles"` in
`plugin.toml`, see [desktop-search.md](../../../docs/core/desktop-search.md)).
`src/search.rs` turns every task, open or done, into an item of kind `task`:
its title, the list name and the due date (and time) as the subtitle, the
notes and the subtask titles as the body (kept only when the user allows
contents for Tasks) and `{ "task_id": id }` to open it. The store sends each
change as it is written, so routes and agent tools share the hooks:
`create_task`, `update_task`, `set_completed` (with the next occurrence of a
repeating task, or its removal on reopen), `delete_task`, and the list
writes that change a task's subtitle (`update_list` on a rename,
`delete_list`, `reorder` into another list). The full list (the 20000 most
recently changed tasks) answers a rebuild. The window opens a task handed
to it from the launcher through `focusTask`, from `plugin:focus` or
`window.__pendingPluginFocus`, the same path Calendar and pushed reminders
use.

## Build and test

```
cargo build -p shiny-tasks-plugin
cargo test -p shiny-tasks-plugin
cargo clippy -p shiny-tasks-plugin --all-targets
node plugins/tasks/web/model.test.mjs
```

## Docs

- [routes.md](routes.md): HTTP routes, including the calendar route.
- [tools.md](tools.md): AI tools.
- [window.md](window.md): the window, phone layout, drag and drop.
