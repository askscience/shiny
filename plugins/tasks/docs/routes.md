# Tasks: HTTP routes

All routes need a signed-in user and return `{ ok, data }`. A task in a
response has this shape:

```json
{
  "task_id": "uuid", "list_id": "inbox", "list_name": "Inbox", "list_color": "",
  "title": "Buy milk", "notes": "",
  "due_date": "2026-12-06", "due_time": "09:00",
  "priority": 3, "priority_label": "high",
  "repeat": { "unit": "weekly", "interval": 1 },
  "remind_at": "2026-12-06T09:00",
  "completed": false, "completed_at": "", "overdue": false,
  "position": 0, "created_at": "…", "updated_at": "…",
  "subtasks": [ { "subtask_id": "uuid", "title": "Eggs", "done": false } ],
  "subtasks_done": 0, "subtasks_total": 1
}
```

`repeat` is `null` for a one-off task; empty strings mean "not set".

## Lists

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/api/tasks/lists` | | `{ lists, counts, colors }`: lists (Inbox first) with `list_id`, `name`, `color`, `icon`, `position`, `builtin`, `open_count`; `counts` for `today`, `upcoming`, `overdue`, `completed` |
| POST | `/api/tasks/lists` | `{ name, color?, icon? }` | the new list |
| POST | `/api/tasks/lists/reorder` | `{ ids: [...] }` | `{ lists, counts, colors }` |
| PUT | `/api/tasks/lists/:id` | `{ name?, color?, icon? }` | the list |
| DELETE | `/api/tasks/lists/:id` | `?tasks=delete` to delete its tasks (default: move them to the Inbox) | `{ list_id, name, deleted, tasks_deleted, tasks_moved }` |

The Inbox cannot be updated or deleted.

## Tasks

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/api/tasks/items` | `view` (today, upcoming, overdue, completed, all), `list` (id or name), `from`, `to`, `q`, `completed` (include completed), `limit` (default 500) | `{ tasks, count }` |
| POST | `/api/tasks/items` | task fields (below) | the task |
| GET | `/api/tasks/items/:id` | | the task |
| PUT | `/api/tasks/items/:id` | task fields; only those present change | the task |
| DELETE | `/api/tasks/items/:id` | | `{ task_id, title, deleted }` |
| POST | `/api/tasks/items/:id/complete` | `{ done: true\|false }` | `{ task, next }` (`next` is the new occurrence of a repeating task) |
| POST | `/api/tasks/items/:id/snooze` | `{ minutes }` (default 10) | the task |
| POST | `/api/tasks/reorder` | `{ ids: [...], list_id? }` | `{ updated }`; with `list_id` the tasks also move to that list |
| POST | `/api/tasks/parse` | `{ text }` | quick-add preview `{ title, due_date, due_time, priority, list, repeat, remind }` |

Task fields (shared with the tools, `src/input.rs`): `title`, `notes`,
`quick`/`text` (parsed first, then the explicit fields override it),
`due` (also `date`, `when`; YYYY-MM-DD, ISO date-time or words), `time`,
`priority` (word or 0 to 3), `repeat` (word or `{ unit, interval }`) and
`repeat_interval`, `remind` (bool) and `remind_at`, `subtasks` (strings or
`{ id?, title, done? }`), `list` / `list_id` (id or name; created if
missing).

## Reminders

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/tasks/reminders/pending` | | `{ reminders: [task, …] }`: fired and not yet shown. Also fires anything due now. |
| POST | `/api/tasks/reminders/ack` | `{ ids: [...] }` | `{ acknowledged }` |

Used by `web/hud.js`, see [README.md](README.md#reminders).

## Calendar integration

`GET /api/tasks/due?from=YYYY-MM-DD&to=YYYY-MM-DD[&completed=false][&limit=N]`

Tasks of the signed-in user due in the inclusive range, ordered by date and
time, so a calendar can draw them next to its events. `from` and `to` are
required and the range spans at most 366 days. Completed tasks are included
unless `completed=false`; `limit` defaults to 1000.

```json
{
  "tasks": [
    {
      "task_id": "uuid", "title": "Pay the electricity bill",
      "date": "2026-12-07", "time": "",
      "completed": false, "overdue": false, "priority": 3,
      "list_id": "uuid", "list_name": "Home", "list_color": "green"
    }
  ],
  "count": 1, "from": "2026-12-01", "to": "2026-12-31"
}
```

`time` is empty for tasks without a time. A client marks a task done with
`POST /api/tasks/items/:id/complete`. Calendar uses both: it draws the due
tasks in its views, ticks them off with this route, and opens a task in this
window with `plugin:focus` (`{ name: 'tasks', task_id }`).
