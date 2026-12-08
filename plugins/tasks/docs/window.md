# Tasks: window

`web/plugin.js` (window), `web/model.js` (pure helpers, tested by
`web/model.test.mjs`), `web/plugin.css` (layout, scoped under
`.tasks-tile`), `web/hud.js` (reminders, always loaded).

## Layout

The window bar follows the shared window layout
(`docs/core/ui-components.md`): the search (`searchBar`, titles and notes),
then New task (the one labelled, primary action) and New list (an icon).
The sections stay in the rail, nested with the lists, so the bar has no
section switch. Below it, a `paneStack` of three panes:

1. **Rail**: the smart views (Today, Upcoming, Overdue, Completed), then
   the lists with colour and icon. Each shows its open count as a `badge`
   (Overdue in the error tone), none when zero.
2. **Stage**: no page title. It starts with the quick-add field, then the
   tasks grouped by day (date views), by completion day (Completed) or in
   the list's own order (lists, completed ones after the open ones when
   shown). In a list, icon buttons to show completed tasks, edit the list
   and delete it sit at the end of the quick-add row.
3. **Detail** (when a task is selected): title, notes, due date and time,
   priority (`segmented`), list (`selectControl`), repeat and "every N",
   reminder toggle with a date and time, and the checklist. Edits save on
   their own after a short pause.

A row shows the check ring
(its colour and weight follow the priority), the title, and chips for the
due date (red when overdue), reminder, repeat, checklist progress, notes
and list.

## Phone layout

Under 760px the stack is compact: one pane at a time, opening on the stage.
The back button goes from detail to stage to rail. The stacked stage's
pane bar holds Back, the name of the view or list and, in a list, its
icon buttons. The search, New task and New list stay in the window bar
(the actions as icons), there is no bottom action bar and no title bar. Moving a task
to another list uses the List field of the detail pane, since HTML5 drag
and drop does not work on touch. Touch targets around the check are larger
on coarse pointers.

## Quick add

Typing in the field asks `POST /api/tasks/parse` (debounced) and shows the
parsed parts as chips under it (date and time, priority, list, repeat,
reminder). Enter adds the task to the current list, or to the Inbox from a
view. In Today the task is due today unless the text names a date or
time; a `#list` in the text wins over the current list.

## Drag and drop, keyboard

- Drag a row onto another row to reorder it (lists keep a manual order).
- Drop on a list in the rail to move the task there, on Today to make it
  due today, on Completed to complete it.
- Alt+Up / Alt+Down moves the focused task within its list; Enter or
  Space on a row opens it.

## Undo

Completing a task shows a bar with an Undo button for six seconds. Undoing a completed repeating task also removes the occurrence
that completion created.

## Refresh

The window reloads on `agent:actions` for `tasks_*` tools, on
`tasks:changed` (sent by `hud.js` after a notification action), and every
60 seconds so Today and Overdue stay right.

## Opening a task from elsewhere

`plugin:focus` with `{ name: 'tasks', task_id }` selects that task and shows
its detail, switching to its list when the current view does not hold it.
A request made before the window mounts (the event, or core's
`window.__pendingPluginFocus` from a clicked notification) is applied once
the window has loaded.

## Reminders (hud.js)

See [README.md](README.md#reminders). The module adds nothing to the top
bar; it collects fired reminders (when pushed, or by polling on servers
without push), shows them with `notify()` and handles their actions.

## Widget

`web/widgets.json` offers one desktop widget, `todo` ("To do"), drawn by
`web/widget.js` with `web/widget.css` (prefix `tasks-w-`). Sizes:

| Size | Shows |
|---|---|
| 2x2 (default) | A checklist, one line per task; overdue titles in red. |
| 2x4 | The same with the due date under each title. |
| 4x2 | Two columns (one on a narrow phone card), the due date at the end of each line. |

Open tasks come due first (by date and time), then the undated ones in
their order; the head shows the list's name and how many are open, and
the rows that do not fit are left out. The rounded box completes the
task with `POST /api/tasks/items/:id/complete` and sends `tasks:changed`
(so the window and Calendar refresh); the row stays ticked for a moment
and a second tap in that time reopens it. A tap on the title opens the
task in the window (`plugin:focus` with `{ task_id }`). The widget's
settings (edit mode or its context menu) pick "All lists" or one list,
saved in the widget's `config.list`. Empty: "Nothing to do", with a
button that opens Tasks.

It reads `GET /api/tasks/items?view=all` (with `list=` for one list) and
`GET /api/tasks/lists` once a minute while the desktop is visible, and on
`tasks:changed` or a `tasks_*` assistant action.
