# Monitor: CPU, memory, GPU and processes

The `monitor` plugin is LiteAura's system monitor. It reads `/proc` and
`/sys` directly (no `sysinfo` crate, no helper programs except
`nvidia-smi` when it is installed) and shows CPU, memory, GPUs,
temperatures, fans, disks, network, battery and processes, with live
sparklines. It runs on Linux first and shows only what a machine exposes:
a missing file means a missing card, never an error.

| | |
|---|---|
| Plugin name | `monitor` |
| Category | `System` |
| Version / API level | `0.1.3` / `1` |
| Runtime | `process` (`bin/shiny-plugin-monitor`), idle-stopped after ten minutes |
| Crate | `shiny-monitor-plugin` |
| Database | none (sort, view and tree preferences live in the window's `localStorage`) |
| Web surface | `web/plugin.js` (prefix `monitor-*`), `web/hud.js` (the assistant's kill confirmations), `web/plugin.css`, `web/widget.js` (desktop widget, prefix `monitor-w-*`) |

## What it adds

- The window: Overview and Processes ([window.md](window.md)).
- The "System" desktop widget: CPU and memory with a short history, plus
  disk, temperature, network and battery at the large size
  ([window.md](window.md#widget)).
- The `/api/monitor/*` routes ([routes.md](routes.md)).
- The `monitor_status`, `monitor_processes` and `monitor_kill` tools and
  the "why is the PC slow or hot?" skill ([tools.md](tools.md),
  [`skills/monitor.md`](../skills/monitor.md)).

## No background cost

Nothing samples on a timer. A reading is taken when the window asks (it
polls about once a second, only while it is mounted, on screen and not
paused), when the desktop widget asks (every three seconds while the
desktop is visible) or when a tool asks. Calls closer than 800 ms share one reading.
After more than ten seconds without a request the history restarts and the
first reading takes a 300 ms baseline, so rates are never averaged over a
long pause. DRM client scans and `nvidia-smi` run at most every 2.5 s.

## What is read

| Area | Source |
|---|---|
| CPU use, per core | `/proc/stat` (busy and total jiffies between two readings) |
| CPU clock | `/sys/devices/system/cpu/cpu*/cpufreq/scaling_cur_freq`, else `/proc/cpuinfo` |
| Load, uptime, model | `/proc/loadavg`, `/proc/uptime`, `/proc/cpuinfo` |
| Memory, swap | `/proc/meminfo` (used = total minus available) |
| Temperatures | every `hwmon` `temp*_input` with its label, plus thermal zones no hwmon chip covers. Each is classified (cpu, gpu, storage, battery, skin, board, other) and one per category is marked primary: `coretemp` Package, `k10temp` Tctl, `amdgpu` edge, `nvme` Composite; on Apple SMC (T2 Macs) the hottest of the category |
| Fans | `hwmon` `fan*_input` (a GPU reporting 0 rpm for a fan it does not drive is skipped) |
| GPUs | `/sys/class/drm/card*`: amdgpu `gpu_busy_percent`, `mem_info_vram_*`, `pp_dpm_sclk`, hwmon temperature and power; Intel (i915/xe) clock from `gt_cur_freq_mhz`, busy time summed from DRM `fdinfo`; NVIDIA through `nvidia-smi` |
| GPU per process | `/proc/<pid>/fdinfo` of every `/dev/dri` descriptor (`drm-engine-*`, `drm-memory-vram`), one client per card and client id; `nvidia-smi --query-compute-apps` |
| Disks | `/proc/mounts` + `statvfs` for space, `/proc/diskstats` for whole disks' read and write rates |
| Network | `/proc/net/dev` (no loopback), `operstate` |
| Battery | `/sys/class/power_supply/*` of type Battery (not device batteries) |
| Processes | `/proc/<pid>/stat`, `cmdline`, `exe`, owner uid, `/etc/passwd` |

## Local AI

A process is marked `ai` when its name is a known runtime (ollama,
llama.cpp, llamafile, koboldcpp, LM Studio, LocalAI, vLLM, whisper, piper,
TTS servers, ComfyUI, InvokeAI, bitty, ...), when its command line loads a
model file (`.gguf`, `.safetensors`, `.ggml`, `.onnx`), or when it is a
Python program whose command line names a model stack (torch,
transformers, diffusers, whisper, ...). The overview's "Local AI and heavy
GPU use" card lists these and every process holding 256 MB or more of
video memory.

## Ending processes

`POST /api/monitor/kill` sends SIGTERM (End) or SIGKILL (Force quit) after
a server-side guard ([`src/guard.rs`](../src/guard.rs)) that refuses:

- PID 1, PID 2 and kernel threads;
- root's and other users' processes (the caller's uid is the OS identity
  the core binds to the request, else the server's own);
- the monitor itself and every ancestor of it (the LiteAura server, the
  session script, the user's systemd), and the session leader;
- LiteAura's own programs wherever they run: the server executable
  (`SHINY_HOST_EXE`), `liteaura*` shells, `shiny*` programs and every
  `shiny-plugin-*` process;
- display and session services (Xorg, Xwayland, compositors, display
  managers, dbus, logind, sshd, ...).

A pid comes with its start time, so a reused pid is never signalled.
The window greys out what the guard refuses; the guard decides.

## Source layout

| File | What it does |
|---|---|
| `src/sys.rs` | CPU, memory, sensors, disks, network, battery readers and parsers |
| `src/procs.rs` | process scan, names, users, local AI detection |
| `src/gpu.rs` | DRM cards, `fdinfo` clients, `nvidia-smi` |
| `src/sampler.rs` | on-demand readings, rates, history, sorting, heavy GPU users |
| `src/guard.rs` | which processes may be ended |
| `src/kill.rs` | signalling, the assistant's one-time confirmation tokens |
| `src/routes.rs`, `src/tools/mod.rs` | HTTP routes and agent tools |
| `web/plugin.js`, `web/model.js`, `web/hud.js`, `web/plugin.css` | the window, its pure helpers, the confirmation, layout |
| `web/widgets.json`, `web/widget.js`, `web/widget.css` | the desktop widget |

## Tests

```sh
cargo test -p shiny-monitor-plugin           # parsers, guard, tokens, a live reading, killing a child
cargo test -p shiny-monitor-plugin -- --ignored --nocapture print_status   # what the assistant reads here
node plugins/monitor/web/model.test.mjs      # formatting, sparklines, sort, filter, tree
```
