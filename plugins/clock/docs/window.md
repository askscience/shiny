# Clock window

The window bar holds the view switch (Alarms, Timers, Stopwatch, World clock)
and an add button for the current view. On phones the add button stays in
the window bar as an icon; there is no bottom action bar, and the stopwatch
keeps its Start and Lap buttons in the view. The last tab used is
remembered (`localStorage` key `clock.tab`). The body has no page title: the
selected view in the bar names it, and each view starts with its content.

## Alarms

- Ringing alarms and timers appear at the top with Snooze and Stop.
- Each row shows the time, the label and repeat summary, an on/off toggle and
  an edit button. An enabled alarm says when it rings next ("in 7 h 12 min").
  Clicking a row opens the editor.
- The editor has the time, weekday chips (names come from `Intl`), the label,
  the sound (with a preview button) and the snooze length (5 to 30 minutes),
  plus delete, cancel and save.

## Timers

- Preset chips start a timer with one click: the built-in ones (1, 3, 5, 10, 15,
  30 and 60 min) and the saved ones, which can be removed.
- Each timer card shows the label, the remaining time, a progress bar and buttons for
  pause/resume, +1 min, restart and delete. Several timers can run at once.
- The editor takes hours, minutes and seconds, a name and a sound. It can also save
  the duration as a preset.
- Timers live in the plugin process, so closing the window does not stop
  them. The window only displays them.

## Stopwatch

The stopwatch has start/pause, lap and reset, and a lap list with the split
and total of each lap. Once there are three laps, the fastest and slowest are
marked. Its state (start instant, banked time and laps) is kept in
`localStorage` (`clock.stopwatch`), so it keeps counting across remounts and
window closes. It belongs to this screen only and has no AI tool.

## World clock

- Each city row shows a sun or moon icon (worked out from the sun's elevation when the
  city's coordinates are known), the country, Today/Yesterday/Tomorrow, the
  difference from here, the local time, and buttons to move it up or remove it.
- The add button opens a picker that searches the built-in list of about 230
  cities, accepting Italian and local spellings, as well as every IANA zone.

## Widget

`web/widgets.json` offers one desktop widget, `alarms` ("Alarms & timers"),
drawn by `web/widget.js` with `web/widget.css` (prefix `clock-w-`). Sizes:

| Size | Shows |
|---|---|
| 2x1 | One line: a running timer (countdown and pause), else the running stopwatch, else the next alarm with its switch. |
| 2x2 (default) | The next alarm (big time, label, when it rings, repeat, switch) over the timers and the stopwatch. |
| 4x2 | The alarm on the left, the timers and the stopwatch on the right. |

The alarm on show is the next one to ring (a snooze counts); with none on,
the one just switched off stays, else the earliest by time of day. Timers
list the running ones first (soonest done first), then the paused ones;
finished timers are left out (the ringer handles them), and the rows that do
not fit are dropped. The stopwatch shows only while it runs.

Data: `GET /api/clock/state`, reloaded every minute while the desktop is
visible, on `clock:changed` from the window or the assistant, and when the
ringer's `clock:next` reports a change. Countdowns tick every second while
something runs. The stopwatch is read from `localStorage` (`clock.stopwatch`)
on each tick, since the window writes it on the same page.

Interactions: the switch sends `PUT /api/clock/alarms/:id { enabled }`, the
pause and resume buttons `PUT /api/clock/timers/:id { op }`; both then send
`clock:changed` with `source: 'widget'` so an open window reloads. A tap
opens Clock on the view that was tapped (`plugin:focus` with
`{ view: 'alarms' | 'timers' | 'stopwatch' }`, handled by `onFocus` /
`takePendingView` in `plugin.js`); a tap elsewhere just opens it. Nothing
set: "No alarms or timers". No settings.

## Layout

- Window widths of 700 px or less hide the view switch labels and keep the icons.
- At 520 px or less the numerals get smaller and the presets scroll in a single row.
- The responsive harness (`scripts/test-responsive-ui.mjs clock`) passes.
