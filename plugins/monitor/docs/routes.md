# Monitor: REST routes

All routes need a signed-in user; they are registered in
[`src/plugin.rs`](../src/plugin.rs) and served by
[`src/routes.rs`](../src/routes.rs). Every reading goes through the
sampler: requests closer than 800 ms share one reading.

| Method | Path | Body / query | Purpose |
|---|---|---|---|
| `GET` | `/api/monitor/overview` | none | Everything but the full process list (below). |
| `GET` | `/api/monitor/processes` | `q?`, `sort?` (`cpu`, `mem`, `gpu`, `name`, `pid`, `user`), `limit?` (default 600, max 5000) | The process list: `{ at, total, cpu_count, mem_total, processes }`. |
| `POST` | `/api/monitor/kill` | `{ pid, start?, signal?: "term"\|"kill" }` or `{ token }` | End a process after the guard. |

## Overview

```json
{
  "at": 1765000000000, "interval_ms": 1003,
  "cpu": { "model": "...", "usage": 11.6, "cores": [{ "usage": 10.0, "mhz": 4456.0 }],
           "mhz": 4010.0, "max_mhz": 5000.0, "load": [2.78, 1.95, 1.55], "uptime": 9720.5 },
  "memory": { "total": 0, "used": 0, "available": 0, "cached": 0, "swap_total": 0, "swap_used": 0 },
  "temps": [{ "chip": "coretemp", "label": "Package id 0", "category": "cpu", "celsius": 72.0, "primary": true }],
  "fans": [{ "chip": "macsmc_hwmon", "label": "Fan 0", "rpm": 5595 }],
  "gpus": [{ "card": "card2", "driver": "amdgpu", "name": "AMD Radeon", "busy": 3.0, "busy_estimated": false,
             "vram_used": 0, "vram_total": 0, "temp": 72.0, "freq_mhz": 1450.0, "power_w": 15.0 }],
  "mounts": [{ "device": "/dev/nvme0n1p2", "mount": "/", "fs": "ext4", "total": 0, "used": 0, "free": 0 }],
  "disks": [{ "name": "nvme0n1", "rx": 0.0, "tx": 0.0 }],
  "net": [{ "name": "wlan0", "rx": 31334.0, "tx": 66867.0, "up": true }],
  "batteries": [{ "name": "macsmc-battery", "percent": 98.0, "status": "Not charging",
                  "watts": null, "minutes_left": null, "health": 75.0 }],
  "history": { "cpu": [], "mem": [], "gpu": [], "cpu_temp": [], "net_rx": [], "net_tx": [], "disk_read": [], "disk_write": [] },
  "process_count": 348,
  "top": [ /* five processes by CPU */ ],
  "heavy_gpu": [ /* local AI runtimes and processes with 256 MB or more of video memory */ ]
}
```

Sizes are bytes, rates bytes per second (`rx` is read or received, `tx`
written or sent). A history holds up to 90 readings (one per request) and
restarts after ten seconds without one. `busy_estimated` is true for Intel
cards, whose busy time is summed from the visible processes' DRM counters.

A process row:

```json
{ "pid": 1958, "ppid": 1934, "name": "tts-server", "cmd": "...", "user": "eev", "uid": 1000,
  "state": "sleeping", "cpu": 0.0, "mem": 96468992, "mem_pct": 0.3, "threads": 9, "start": 4521,
  "ai": "TTS", "gpu_mem": 1771044864, "gpu_busy": 0.0, "protected": null }
```

`cpu` is a share of one core (top's convention). `start` is the start
time in clock ticks: with the pid it names one process. `protected` is the
guard's reason code when the process cannot be ended (`system`, `kernel`,
`liteaura`, `session`, `root`, `other_user`); absent otherwise.

## Kill

With `pid` (the window) the server re-reads the process, checks `start`
when given, runs the guard and signals. With `token` (the assistant's
request, confirmed by the user in `web/hud.js`) the pid, start and signal
come from the parked request: a token is single-use, belongs to the user
who asked, and expires after three minutes.

Success: `{ "pid": 4242, "name": "firefox", "signal": "term" }`.
Refused: HTTP 403 `{ "success": false, "error": "...", "data": { "reason": "<code>" } }`
with the guard codes above, `gone` (exited, or the pid now names another
process) or `denied` (the kernel refused).
