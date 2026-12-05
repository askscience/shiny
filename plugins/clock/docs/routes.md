# Clock routes

All routes are per user and answer `{ "success": true, "data": ... }`.
Times are epoch milliseconds. Each change wakes the scheduler.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/clock/state` | Everything the window needs: `alarms`, `timers`, `presets`, `cities`, `next`, `now`, `sounds` |
| GET | `/api/clock/next` | What is ringing and what is due next (used by `hud.js`) |
| POST | `/api/clock/alarms` | Create an alarm |
| PUT | `/api/clock/alarms/:id` | Edit an alarm (only the fields given) |
| DELETE | `/api/clock/alarms/:id` | Delete an alarm |
| POST | `/api/clock/timers` | Start a timer |
| PUT | `/api/clock/timers/:id` | `{ op: "pause"\|"resume"\|"restart"\|"extend"\|"rename", ms?, label? }` |
| DELETE | `/api/clock/timers/:id` | Cancel a timer |
| POST | `/api/clock/presets` | Save a timer preset `{ label, duration_ms }` |
| DELETE | `/api/clock/presets/:id` | Delete a preset |
| GET | `/api/clock/cities/search?q=` | Search the built-in city list and the IANA zones |
| POST | `/api/clock/cities` | Add a city: `{ tz, name, country?, lat?, lon? }` or `{ query }` |
| PUT | `/api/clock/cities/:id` | Move a city: `{ move: -1 \| 1 }` |
| DELETE | `/api/clock/cities/:id` | Remove a city |
| POST | `/api/clock/rings/:id` | Answer a ring: `{ op: "dismiss"\|"stop"\|"snooze" }` |

## Alarm body

```json
{ "time": "07:30", "days": "weekdays", "label": "Work", "sound": "classic",
  "snooze_minutes": 10, "enabled": true }
```

`time` accepts `7`, `07:30`, `7.30`, `7h30`, `7am`. You can also send
`hour` and `minute`. `days` accepts `once`, `daily`, `weekdays`, `weekends`,
an array of day names (English or Italian), or the Monday-first bitmask
(bit 0 = Monday, bit 6 = Sunday, 0 = once). `PUT` also takes
`cancel_snooze: true`. Turning an alarm off or changing its time drops any snooze.

## Timer body

`{ "duration": "10m", "label": "Pasta", "sound": "chime" }`. The duration can also
be `duration_ms` or `hours` / `minutes` / `seconds`. `duration` accepts `10m`,
`1h30`, `90s`, `1:30`, and Italian or German units. A bare number means minutes.
The maximum is 99 hours.

## GET /api/clock/next

```json
{ "now": 1796465062567,
  "next": { "kind": "alarm", "id": "...", "at": 1796500800000 },
  "next_alarm": { "kind": "alarm", "id": "...", "label": "Work", "at": 1796500800000,
                  "time": "07:00", "repeat": "weekdays" },
  "ringing": [ { "id": "...", "kind": "timer", "ref_id": "...", "label": "Pasta",
                 "sound": "chime", "fired_at": 1796465064567, "snooze_minutes": 0 } ] }
```

`next` is the next scheduled ring of any kind (an alarm, a snooze or a timer).
`next_alarm` is the next enabled alarm or snooze, or `null`. The core HUD clock
chip could show it (for example a small bell with "07:00") without
duplicating anything; the core does not use it yet.
