# Calendar: window surface

[`web/plugin.js`](../web/plugin.js) with layout in
[`web/plugin.css`](../web/plugin.css) (loaded by the module, scoped to
`calendar-*`) on top of the core month styles in `web/css/tiles.css`. Pure
logic lives in [`web/model.js`](../web/model.js) (tested by
`model.test.mjs`).

```js
export default {
  name: 'calendar',
  icon: 'ui/calendar',
  mount: mountCalendarTile,
  unmount: unmountCalendarTile,
  getElement: getCalendarTileElement,
  wireEvents: wireCalendarEvents,
  contextMenu: calendarContextMenu,
};
```

## Bar

`div.calendar-bar[data-window-bar]`, laid out like every window (see
`docs/core/ui-components.md`, Window layout): the view switch first, as the
window's sections (`segmented`, icons `ui/grid`, `ui/arranger`,
`ui/calendar`, `ui/list`, `data-foldable`), then the title
(`.calendar-month-label`, the dates shown), then the actions: New event
(`ui/plus`, the one labelled button), previous/next (`toolButton`s that move
by a month, a week or three days, a day, or 30 days depending on the view),
Today (`ui/history`) and Calendars (`ui/layers`), both `toolButton`s. On a
phone the bar folds to icons, with what does not fit (Today, Calendars,
then the view switch, whole) in its More menu, so New event and the arrows
stay in reach; there is no bottom action bar. The chosen view is kept in
`localStorage` (`calendar.view`).

Only the Month view shows the large month title (with the year, no count);
Week, Day and Agenda name their dates in the bar's title. The day detail's
head is the date alone.

## Views

The tile carries `data-view` (`month` | `week` | `day` | `agenda`); each view
loads its span from `GET /api/calendar/range`.

- **Month**: the editorial grid (large title handed to the bar on scroll,
  weekday labels in the locale's week order, mono numerals, today as an ink
  pill). Events are coloured dot lines; multi-day ones are tinted bars across
  their days. The selected day's events are hairline rows in the detail pane
  (a `paneStack` pane: under the grid when wide, sliding over it when narrow
  or on a phone). Double-click a day for a new event.
- **Week** and **Day**: a time grid (44 px per hour, opens at 07:00) with an
  all-day strip for all-day and day-spanning events. Overlapping events sit
  side by side; an event crossing midnight is drawn on both days; a red line
  marks now. Week shows seven days, or three in a window narrower than
  620 px and on a phone. Click a free slot for a one-hour event there; click
  a day heading in Week to open that Day.
- **Agenda**: the coming days (60 at a time, "Show more days") as hairline
  rows grouped by day, starting today.

## Tasks and birthdays

When the Tasks or Contacts plugin is installed (`refreshPluginCatalog()`),
every load also asks, for the same range and in parallel with the events,
`GET /api/tasks/due?from&to` (clipped to 366 days) and
`GET /api/contacts/birthdays?from&to` (clipped to two years). `model.js`
turns the answers into items with `kind: "task"` (`taskItems`: on the due
day, a 30-minute block at the due time or on the all-day strip without one)
and `kind: "birthday"` (`birthdayItems`: all-day, `age` or `null`), and
`mergeExtras` adds the shown ones to the events, so every view draws them.
The calendar process makes no cross-plugin request.

- A task has a checkbox in its colour (`.calendar-task-check`) in the day
  detail, the agenda, the all-day strip and the time grid; ticking it posts
  `POST /api/tasks/items/:id/complete` (optimistic, rolled back with a toast
  on failure) and sends `tasks:changed`, which reloads this window and the
  Tasks window. A done task is struck through. Month chips show a square dot
  (a task) or a ring (a birthday) and are not interactive.
- Tasks and birthdays cannot be dragged or edited here; a click sends
  `plugin:focus` with `{ name: 'tasks', task_id }` or
  `{ name: 'contacts', contact_id }`.
- The Calendars panel lists them after the calendars as "Tasks" and
  "Birthdays" (from Tasks / from Contacts) with only a visibility tick, kept
  in `localStorage` (`calendar.extras`). A hidden one is not fetched.
- A plugin that is not installed, stopped or failing contributes nothing,
  without a toast; `tasks_*` / `contacts_*` agent actions and `tasks:changed`
  reload the extras.

## Editing

- **Event dialog** (`modal`, wide): title, calendar, all-day, start and end
  (date and time; moving the start keeps the length), repeat (none, daily,
  weekly with weekday chips, monthly on the day or on the weekday of the
  week, yearly, with interval and an end: never, a date or a count; a rule the
  form cannot show appears as "Custom" and is kept), reminders (chips, a
  preset list and a custom amount with a unit), location and notes. Editing
  shows Delete and Export as .ics. Read-only (CalDAV) calendars open
  without Save.
- **Drag**: a month chip onto another day moves the event (keeping its
  length); a week/day block moves in time and across days (15-minute snap);
  its bottom edge resizes it. With touch, drags start after a long press.
- **Recurring events**: every change or delete (dialog or drag) asks for
  the scope with a segmented choice: this event, this and following, all
  events.

## Calendars panel

A modal with the calendars (visibility checkbox in the calendar's colour,
a colour dot that opens `swatches`, rename, export, delete) and tools: new
calendar, import (`pickFiles` with `.ics`), add CalDAV account, sync now.
Each CalDAV account row shows the user, host, last sync or error, with sync,
edit (name, password, interval) and remove.

## Reminders

The window does not poll. Reminders are fired by the plugin process and
shown by `web/hud.js` (see the README).

## Integration

- `wireCalendarEvents` reacts to `calendar_*` agent actions (focus, select
  the touched date, reload), reloads on `tasks_*` / `contacts_*` actions and
  on `tasks:changed`, and registers `onOpenFromFiles('calendar')` so an
  `.ics` opened from Files is imported.
- `calendarContextMenu()`: new event, today, refresh, the four views,
  calendars, import, sync now.
- The core clock popover keeps reading `/api/calendar/events?month=`; see
  [routes.md](routes.md).

## Widget

`web/widgets.json` offers one desktop widget, `today` ("Today"), drawn by
`web/widget.js` with `web/widget.css` (prefix `calendar-w-`). Sizes:

| Size | Shows |
|---|---|
| 2x2 (default) | Today's events; the head counts them. |
| 2x3 | Today and the next six days, grouped under Today, Tomorrow and the weekday. |
| 4x3 | The same list beside a mini month: today highlighted, a dot in the first event's calendar colour on each busy day. |

Each event has its calendar's colour bar, the title and a line with the
time (start, or start to end at 4x3; "All day"; `→` for multi-day) and
the place. Today's events that are over are dimmed, and are the first to
go when the card is full; the rows that still do not fit are counted as
`+N` in the head. A tap on an event opens the window on it through the
`plugin:focus` hand-off (`{ event_id, date }`, the day of that occurrence),
the rest of the card opens the window. Empty: "Nothing today" (2x2) or
"Nothing in the next days".

It reads `GET /api/calendar/range` (from today, or from the mini month's
first cell, to the last day shown) once a minute while the desktop is
visible, and again when the assistant changes something.

## Development

The app serves the installed copy of the plugin's `web/`; copy or reinstall
after editing. `scripts/test-responsive-ui.mjs calendar` checks the window
at phone and desktop sizes.
