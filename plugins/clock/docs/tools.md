# Clock tools

The tools share the store with the window, so a change made by the
assistant shows up in the window and in the ringer at once. The skill
(`skills/clock.md`) maps requests like "svegliami alle 7", "timer 10 minuti"
or "che ore sono a Tokyo?" to these tools.

## clock_alarm

`{ action: "create"|"list"|"delete"|"toggle"|"update", time?, in_minutes?, days?, label?, sound?, snooze_minutes?, enabled?, alarm? }`

- `create` needs `time` (`"07:00"`, `"7am"`) or `in_minutes`. `days` defaults to once.
- `delete`, `toggle` and `update` find the alarm with `alarm`: its id, label or time.
  `toggle` turns the alarm on or off, unless `enabled` is given.
- Returns the alarm with `rings_at` and `rings_in` (for example "7 h 12 min").

## clock_timer

`{ action: "start"|"list"|"cancel"|"pause"|"resume"|"extend", duration?, hours?, minutes?, seconds?, label?, preset?, timer?, all? }`

- `start` needs a duration or the name of a saved preset. `add` is accepted as `start`.
- `cancel`, `pause`, `resume` and `extend` find the timer with `timer` (its id or
  label). You can leave it out when only one timer exists. `cancel` with
  `all: true` cancels every timer. `extend` adds `duration` (1 minute by default).

## clock_world

`{ action: "add"|"list"|"remove", city? }`

`city` can be any common spelling ("Londra", "Tokio", "New York") or an IANA
zone. `list` returns each city's local time, UTC offset and day/night.

## clock_time_in

`{ city }`. Returns `local_time`, `local_date`, `weekday`, `offset`, `is_day`,
`difference` from here (for example "8 h ahead") and `local_here`.

The text these tools send to the model is in English.
