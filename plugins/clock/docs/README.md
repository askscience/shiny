# Clock: alarms, timers, stopwatch and world clock

The `clock` plugin is LiteAura's Clock app. It has four tabs: Alarms, Timers,
Stopwatch and World clock. Alarms and timers belong to the plugin process. Its
scheduler fires them on time even when the Clock window is closed, and the
desktop rings them through the plugin's HUD module (`web/hud.js`).

| | |
|---|---|
| Plugin name | `clock` |
| Category | `System` |
| Runtime | `process` (binary `shiny-plugin-clock`, crate `shiny-clock-plugin`) |
| Idle stop | none: the scheduler must keep running while alarms or timers are set |
| Database tables | `clock_alarms`, `clock_timers`, `clock_presets`, `clock_cities`, `clock_rings` |
| Web surface | `web/plugin.js` (window), `web/hud.js` (ringer), `web/plugin.css` (prefix `clock-*`), `web/widget.js` + `web/widget.css` (desktop widget, prefix `clock-w-`) |

## What it adds

- The `clock_*` agent tools ([tools.md](tools.md)) and the skill `skills/clock.md`.
- The `/api/clock/*` routes ([routes.md](routes.md)).
- The Clock window ([window.md](window.md)).
- **Desktop widget** "Alarms & timers": the next alarm with its switch,
  running timers with pause and the stopwatch ([window.md](window.md#widget)).
- A HUD module that rings alarms and timers on any screen. It adds no top bar
  chip, because the core clock chip (`web/js/clockMenu.js`) already shows the time.

## How ringing works

1. The scheduler (`src/scheduler.rs`) runs in the plugin process from `on_load`.
   It calls `store::process_due` and sleeps until the next due instant (at
   most 30 s). Every change made through a route or a tool wakes it at once.
2. When an alarm, a snooze or a timer is due, `process_due` writes a row in
   `clock_rings` (state `ringing`). A one-time alarm turns itself off, and a
   repeating one moves on to its next day. Anything more than 15 minutes late
   (for example because the machine was asleep) is recorded as `missed` and
   does not ring.
3. On a server with push (`plugin-notify` in `/api/system/version`, see
   [docs/plugins/process-plugins.md](../../../docs/plugins/process-plugins.md#host-calls-push-notifications)),
   the scheduler pushes each new ring with `host::notify` the moment it starts
   (kind `alarm` or `timer`, the ring's sound, dedupe key `ring:<id>`).
4. `web/hud.js` is loaded for every installed plugin, whether or not the window
   is open. It reads `GET /api/clock/next` and for each ring plays the chosen
   tone with WebAudio and shows a sticky notification with Snooze (alarms),
   +1 min (timers) and Stop. Closing the banner counts as Stop. With push it
   takes the pushed notice (`plugin:notify`, so core does not draw its own
   banner), reads the route at once, and does not poll for the next due time;
   it still checks every 10 s while something rings (Stop on another screen)
   and catches up when the page becomes visible or the push stream reconnects.
   Without push it sleeps until the next due time and polls at least every
   two minutes, as before.
5. Stop and Snooze go to `POST /api/clock/rings/:id`. A ring nobody answers
   ends as `missed` after 30 minutes. Ring history is kept for 7 days.

Alarm times use the server's local time zone. A time that falls in a
daylight saving gap moves one hour forward; an ambiguous time takes the first
occurrence.

## Sounds

`classic`, `chime`, `digital`, `gentle` and `bell` are made with WebAudio in
`web/sounds.js` (no audio files). The volume ramps up over the first seconds.
Alarms ring for up to 2 minutes and timers for 45 seconds on each screen.

## Source layout

```
plugins/clock/
├── plugin.toml
├── skills/clock.md
├── migrations/001_init.sql
├── src/
│   ├── main.rs        process entry (idle_stop: None)
│   ├── plugin.rs      plugin, persona, tools, on_load
│   ├── scheduler.rs   the due loop
│   ├── store.rs       alarms, timers, presets, cities, rings
│   ├── time.rs        time and duration parsing, weekday masks, next_fire
│   ├── cities.rs      built-in city list, search, day/night
│   ├── input.rs       shared JSON input parsing for routes and tools
│   ├── routes.rs
│   └── tools/mod.rs
└── web/
    ├── plugin.js, plugin.css, model.js, sounds.js, hud.js, icon.svg
    ├── model.test.mjs
    └── i18n/*.json
```

## Tests

- `cargo test -p shiny-clock-plugin`: parsing, scheduling (DST included),
  `process_due`, city search and the tool helpers.
- `node plugins/clock/web/model.test.mjs`: the window's pure logic.
- `node plugins/clock/web/widget.test.mjs`: the desktop widget (DOM shim).
- `node scripts/test-responsive-ui.mjs clock`: the window at phone and narrow sizes.
