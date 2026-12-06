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

## Layout

- Window widths of 700 px or less hide the view switch labels and keep the icons.
- At 520 px or less the numerals get smaller and the presets scroll in a single row.
- The responsive harness (`scripts/test-responsive-ui.mjs clock`) passes.
