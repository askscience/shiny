# Monitor: agent tools

Registered in [`src/plugin.rs`](../src/plugin.rs), implemented in
[`src/tools/mod.rs`](../src/tools/mod.rs). The skill the model reads is
[`skills/monitor.md`](../skills/monitor.md) ("why is the PC slow or hot?").

| Tool | Params | Returns |
|---|---|---|
| `monitor_status` | `detail?: "temps"\|"disks"\|"network"\|"all"` | CPU (use, cores, busiest cores, clock and max, load), memory and swap in GB, primary temperatures and the hottest sensor, fans, GPUs (busy, VRAM, temperature, power), battery, uptime, `top_cpu`, `top_memory`, `gpu_heavy_or_local_ai`, `findings`. `detail` adds every sensor and core, disk space and I/O, or network rates. |
| `monitor_processes` | `sort?: "cpu"\|"mem"\|"gpu"\|"name"\|"pid"`, `limit?` (10, max 100), `query?` | `{ total, cpu_count, processes }` |
| `monitor_kill` | `pid?`, `name?`, `signal?: "term"\|"kill"` | `{ pending: true, token, pid, name, user, mem_mb, signal }`, or `{ ambiguous: true, candidates }` |

Aliases: `system_status`, `system_monitor`; `list_processes`,
`top_processes`; `kill_process`, `end_process`.

A process row for the model: `pid`, `name`, `user`, `cpu_pct` (share of
one core), `mem_mb`, `mem_pct`, `cmd` (shortened), and when they apply
`local_ai`, `vram_mb`, `gpu_pct`, `cannot_end` (the guard's reason).

`findings` are plain sentences worked out from the reading: CPU busy or
hot (80 °C, 90 °C), GPU hot or busy, memory nearly full, swap in use, a
low clock under load (throttling), local AI processes and what they hold,
an almost full disk, a low battery, loud fans.

## Confirming `monitor_kill`

The tool never signals. It resolves the target (a `name` picks exact
matches first, then partial ones, and of a family only the topmost
process; several left means `ambiguous`), runs the same guard as the
route, and parks the request under a one-time token. `web/hud.js`, loaded
whenever the plugin is installed, sees the outcome in `agent:actions`,
asks the user with the shared confirmation dialog and, only on "yes",
posts the token to `POST /api/monitor/kill`, which checks everything
again. The model is told to say in one sentence that the user has to
confirm.
