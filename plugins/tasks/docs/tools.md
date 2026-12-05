# Tasks: agent tools

| Tool | Params | Returns / behaviour |
|---|---|---|
| `tasks_add` | `{ title, notes?, due?, time?, priority?, list?, repeat?, repeat_interval?, remind?, remind_at?, subtasks? }`, or `{ quick }`, or `{ tasks: [...] }` | Adds one or several tasks; returns them with `task_id`. `quick` parses the user's words (English or Italian), explicit fields override it. Shared fields apply to each item of `tasks`. Aliases: `add_task`, `create_task`, `new_task`, `todo_add`, `add_todo`, `remind_me`, `add_reminder`. |
| `tasks_list` | `{ view?, list?, from?, to?, date?, query?, include_completed?, limit? }` | `view` today (with overdue), upcoming, overdue, completed or all (default). Returns `tasks`, `count`, `today`. `limit` 100 by default. |
| `tasks_complete` | `{ task_id \| task_ids, undo? }` | Marks done, or reopens with `undo:true`. A repeating task returns its next occurrence as `next`. |
| `tasks_update` | `{ task_id, title?, notes?, due?, time?, priority?, list?, repeat?, repeat_interval?, remind?, remind_at?, subtasks?, add_subtasks?, check_subtasks?, uncheck_subtasks?, snooze_minutes?, position? }` | Only the fields passed change; `""` clears a field, `repeat:"none"` stops repeating, `remind:false` removes the reminder. `list` moves the task. |
| `tasks_delete` | `{ task_id, confirm: true }` | Permanently deletes a task. |
| `tasks_lists` | `{ action?, list?, name?, new_name?, color?, icon?, delete_tasks?, confirm?, order? }` | `list` (default), `create`, `update`, `delete` (needs `confirm:true`; tasks move to the Inbox unless `delete_tasks:true`), `reorder`. |

`task_id` accepts the UUID, the exact title, or a part of the title that
matches a single open task. Text returned to the model is English.

All tools share `store.rs` and `input.rs` with the routes, so the assistant
can do everything the window can.

## Rules (from [`skills/tasks.md`](../skills/tasks.md))

- Use Tasks for to-dos and reminders ("remind me to…", "ricordami di…");
  events at a time and place belong to Calendar.
- "Remind me at 5" is a task with that time: the reminder follows it.
- Compute real dates from `today`; never guess one the user did not imply.
- When the user did something, complete the task; delete only when asked,
  always with `confirm:true`.
- Pass the `task_id`; never re-create a task to change it.

## Registration

The six tools are registered in [`src/plugin.rs`](../src/plugin.rs); the
skill is embedded with `include_str!` and also shipped in `skills/`.
