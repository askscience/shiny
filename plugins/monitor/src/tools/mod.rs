//! Agent tools: the same readings as the window, and ending a process
//! after the user confirms on screen.

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest, UiText};

use crate::guard;
use crate::kill::{self, Sig};
use crate::procs::ProcInfo;
use crate::sampler::{self, Snapshot, SortKey};

const GB: f64 = 1024.0 * 1024.0 * 1024.0;
const MB: f64 = 1024.0 * 1024.0;

fn r1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn gb(v: u64) -> f64 {
    (v as f64 / GB * 100.0).round() / 100.0
}

fn human_bytes(b: u64) -> String {
    if b as f64 >= GB {
        format!("{:.1} GB", b as f64 / GB)
    } else {
        format!("{:.0} MB", b as f64 / MB)
    }
}

/// A compact process row for the model.
fn proc_json(p: &ProcInfo) -> Value {
    let mut v = json!({
        "pid": p.pid,
        "name": p.name,
        "user": p.user,
        "cpu_pct": p.cpu,
        "mem_mb": (p.mem as f64 / MB).round(),
        "mem_pct": r1(p.mem_pct),
    });
    if let Some(k) = p.ai {
        v["local_ai"] = json!(k);
    }
    if let Some(m) = p.gpu_mem {
        v["vram_mb"] = json!((m as f64 / MB).round());
    }
    if let Some(b) = p.gpu_busy {
        v["gpu_pct"] = json!(r1(b));
    }
    if let Some(r) = p.protected {
        v["cannot_end"] = json!(r);
    }
    if p.cmd.len() > p.name.len() {
        let mut cmd = p.cmd.clone();
        if cmd.len() > 120 {
            let mut cut = 120;
            while !cmd.is_char_boundary(cut) {
                cut -= 1;
            }
            cmd.truncate(cut);
            cmd.push_str("...");
        }
        v["cmd"] = json!(cmd);
    }
    v
}

/// Plain observations the model can lead with.
pub fn findings(s: &Snapshot) -> Vec<String> {
    let mut out = Vec::new();
    if s.cpu.usage >= 85.0 {
        out.push(format!("CPU is busy: {:.0}% overall", s.cpu.usage));
    }
    if let Some(t) = s.temp("cpu") {
        if t >= 90.0 {
            out.push(format!("CPU is very hot ({t:.0} C): it is probably throttling"));
        } else if t >= 80.0 {
            out.push(format!("CPU is hot ({t:.0} C)"));
        }
    }
    if let Some(t) = s.temp("gpu") {
        if t >= 85.0 {
            out.push(format!("GPU is hot ({t:.0} C)"));
        }
    }
    if s.memory.percent() >= 90.0 {
        out.push(format!("Memory is nearly full ({:.0}%)", s.memory.percent()));
    }
    if s.memory.swap_total > 0 && s.memory.swap_percent() >= 30.0 {
        out.push(format!("Swap in use ({:.0}%): the system may be paging to disk", s.memory.swap_percent()));
    }
    if let (Some(max), Some(cur)) = (s.cpu.max_mhz, s.cpu.mhz) {
        if s.cpu.usage > 50.0 && cur < max * 0.5 {
            out.push(format!("CPU clock is low under load ({cur:.0} of {max:.0} MHz): thermal or power throttling"));
        }
    }
    for g in &s.gpus {
        if g.busy.unwrap_or(0.0) >= 80.0 {
            out.push(format!("{} is busy ({:.0}%)", g.name, g.busy.unwrap_or(0.0)));
        }
    }
    for p in sampler::heavy_gpu(&s.processes).iter().filter(|p| p.ai.is_some()).take(3) {
        out.push(format!(
            "Local AI process running: {} (pid {}, {})",
            p.name,
            p.pid,
            match p.gpu_mem {
                Some(m) => format!("{} of video memory", human_bytes(m)),
                None => format!("{} of RAM", human_bytes(p.mem)),
            }
        ));
    }
    for m in &s.mounts {
        if m.total > 0 && m.used as f64 / m.total as f64 >= 0.95 {
            out.push(format!("Disk {} is almost full", m.mount));
        }
    }
    for b in &s.batteries {
        if b.status == "Discharging" && b.percent <= 15.0 {
            out.push(format!("Battery low ({:.0}%)", b.percent));
        }
    }
    let fans: Vec<u64> = s.fans.iter().map(|f| f.rpm).filter(|r| *r > 0).collect();
    if let Some(max) = fans.iter().max() {
        if *max >= 5000 {
            out.push(format!("Fans are loud ({max} rpm)"));
        }
    }
    out
}

pub fn status_json(s: &Snapshot, detail: &str) -> Value {
    let busiest: Vec<Value> = {
        let mut c: Vec<(usize, f64)> = s.cpu.cores.iter().map(|c| c.usage).enumerate().collect();
        c.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        c.into_iter().take(4).map(|(i, u)| json!({ "core": i, "pct": r1(u) })).collect()
    };
    let hottest = s
        .temps
        .iter()
        .max_by(|a, b| a.celsius.partial_cmp(&b.celsius).unwrap_or(std::cmp::Ordering::Equal))
        .map(|t| json!({ "sensor": t.label, "chip": t.chip, "c": r1(t.celsius) }));
    let mut v = json!({
        "cpu": {
            "model": s.cpu.model,
            "usage_pct": r1(s.cpu.usage),
            "cores": s.cpu.cores.len(),
            "busiest_cores": busiest,
            "mhz": s.cpu.mhz.map(|m| m.round()),
            "max_mhz": s.cpu.max_mhz.map(|m| m.round()),
            "load": s.cpu.load,
        },
        "memory": {
            "total_gb": gb(s.memory.total),
            "used_gb": gb(s.memory.used),
            "used_pct": r1(s.memory.percent()),
            "swap_total_gb": gb(s.memory.swap_total),
            "swap_used_gb": gb(s.memory.swap_used),
        },
        "temps_c": {
            "cpu": s.temp("cpu").map(r1),
            "gpu": s.temp("gpu").map(r1),
            "storage": s.temp("storage").map(r1),
            "battery": s.temp("battery").map(r1),
            "hottest": hottest,
        },
        "fans_rpm": s.fans.iter().map(|f| json!({ "fan": f.label, "rpm": f.rpm })).collect::<Vec<_>>(),
        "gpus": s.gpus.iter().map(|g| json!({
            "name": g.name,
            "driver": g.driver,
            "busy_pct": g.busy.map(r1),
            "vram_used_gb": g.vram_used.map(gb),
            "vram_total_gb": g.vram_total.map(gb),
            "temp_c": g.temp.map(r1),
            "power_w": g.power_w.map(r1),
        })).collect::<Vec<_>>(),
        "battery": s.batteries.first().map(|b| json!({
            "pct": b.percent, "status": b.status, "watts": b.watts.map(r1),
            "minutes_left": b.minutes_left.map(|m| m.round()), "health_pct": b.health.map(|h| h.round()),
        })),
        "uptime_h": r1(s.cpu.uptime / 3600.0),
        "processes": s.processes.len(),
        "top_cpu": sampler::select(&s.processes, "", SortKey::Cpu, 5).iter().map(proc_json).collect::<Vec<_>>(),
        "top_memory": sampler::select(&s.processes, "", SortKey::Mem, 5).iter().map(proc_json).collect::<Vec<_>>(),
        "gpu_heavy_or_local_ai": sampler::heavy_gpu(&s.processes).iter().take(8).map(proc_json).collect::<Vec<_>>(),
        "findings": findings(s),
        "note": "cpu_pct of a process is a share of one core (a process on four cores can show 400).",
    });
    let all = detail == "all";
    if all || detail == "temps" {
        v["all_temps"] = json!(s.temps.iter().map(|t| json!({ "chip": t.chip, "sensor": t.label, "kind": t.category, "c": r1(t.celsius) })).collect::<Vec<_>>());
        v["all_cores"] = json!(s.cpu.cores.iter().map(|c| json!({ "pct": r1(c.usage), "mhz": c.mhz.map(|m| m.round()) })).collect::<Vec<_>>());
    }
    if all || detail == "disks" {
        v["disks"] = json!({
            "mounts": s.mounts.iter().map(|m| json!({ "mount": m.mount, "fs": m.fs, "total_gb": gb(m.total), "used_gb": gb(m.used), "free_gb": gb(m.free) })).collect::<Vec<_>>(),
            "io": s.disks.iter().map(|d| json!({ "disk": d.name, "read_mb_s": r1(d.rx / MB), "write_mb_s": r1(d.tx / MB) })).collect::<Vec<_>>(),
        });
    }
    if all || detail == "network" {
        v["network"] = json!(s.net.iter().filter(|n| n.up.unwrap_or(false) || n.rx > 0.0 || n.tx > 0.0).map(|n| json!({ "iface": n.name, "down_kb_s": r1(n.rx / 1024.0), "up_kb_s": r1(n.tx / 1024.0) })).collect::<Vec<_>>());
    }
    v
}

/* ── monitor_status ──────────────────────────────────────────── */

pub struct MonitorStatus;

#[async_trait]
impl Tool for MonitorStatus {
    fn name(&self) -> &str { "monitor_status" }
    fn aliases(&self) -> &[&str] { &["system_status", "system_monitor"] }
    fn step_label(&self) -> &str { "Reading the system…" }
    fn step_ui(&self) -> Option<UiText> { Some(UiText::keyed("steps.status", "Reading the system…")) }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `monitor_status` — Live system summary: CPU use and clock, memory and swap, GPU use and video memory, temperatures (CPU/GPU/SSD/battery and the hottest sensor), fans, battery, the top processes by CPU and memory, local AI processes on the GPU, and `findings` (plain observations such as \"CPU is hot\"). params: `{ detail?: \"temps\"|\"disks\"|\"network\"|\"all\" }` (adds every sensor and core, disk space and I/O, or network rates).")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let cpu = data.pointer("/cpu/usage_pct").and_then(Value::as_f64).unwrap_or(0.0);
        format!("Read the system: CPU {cpu:.0}%")
    }
    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let detail = req.params.param_str("detail").unwrap_or_default();
        let snap = sampler::snapshot().await;
        Ok(ActionOutcome::ok("monitor_status", status_json(&snap, &detail)))
    }
}

/* ── monitor_processes ───────────────────────────────────────── */

pub struct MonitorProcesses;

#[async_trait]
impl Tool for MonitorProcesses {
    fn name(&self) -> &str { "monitor_processes" }
    fn aliases(&self) -> &[&str] { &["list_processes", "top_processes"] }
    fn step_label(&self) -> &str { "Listing processes…" }
    fn step_ui(&self) -> Option<UiText> { Some(UiText::keyed("steps.processes", "Listing processes…")) }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `monitor_processes` — The top processes, sorted. params: `{ sort?: \"cpu\"|\"mem\"|\"gpu\"|\"name\"|\"pid\", limit?: number (default 10, max 100), query?: string (name, command, user or pid) }`. Each row: pid, name, user, cpu_pct (share of one core), mem_mb, vram_mb/gpu_pct when it uses the GPU, local_ai when it is a known model runtime, cannot_end when it is protected.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("processes").and_then(Value::as_array).map(|a| a.len()).unwrap_or(0);
        format!("Listed {n} processes")
    }
    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let sort = SortKey::parse(&req.params.param_str("sort").unwrap_or_default());
        let limit = req.params.param_u32("limit").unwrap_or(10).clamp(1, 100) as usize;
        let query = req.params.param_str("query").unwrap_or_default();
        let snap = sampler::snapshot().await;
        let list = sampler::select(&snap.processes, &query, sort, limit);
        Ok(ActionOutcome::ok(
            "monitor_processes",
            json!({
                "total": snap.processes.len(),
                "cpu_count": snap.cpu.cores.len(),
                "processes": list.iter().map(proc_json).collect::<Vec<_>>(),
            }),
        ))
    }
}

/* ── monitor_kill ────────────────────────────────────────────── */

/// The processes a name points at: exact names first, then partial ones;
/// of a family (a browser's helpers) only the topmost.
pub fn resolve_name<'a>(procs: &'a [ProcInfo], name: &str) -> Vec<&'a ProcInfo> {
    let n = name.trim().to_lowercase();
    if n.is_empty() {
        return Vec::new();
    }
    let mut hits: Vec<&ProcInfo> = procs.iter().filter(|p| p.name.to_lowercase() == n).collect();
    if hits.is_empty() {
        hits = procs.iter().filter(|p| p.name.to_lowercase().contains(&n)).collect();
    }
    let pids: std::collections::HashSet<i32> = hits.iter().map(|p| p.pid).collect();
    hits.into_iter().filter(|p| !pids.contains(&p.ppid)).collect()
}

pub struct MonitorKill;

#[async_trait]
impl Tool for MonitorKill {
    fn name(&self) -> &str { "monitor_kill" }
    fn aliases(&self) -> &[&str] { &["kill_process", "end_process"] }
    fn step_label(&self) -> &str { "Preparing to end the process…" }
    fn step_ui(&self) -> Option<UiText> { Some(UiText::keyed("steps.kill", "Preparing to end the process…")) }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `monitor_kill` — Ask to end one of the user's processes; the user confirms on screen before anything happens. params: `{ pid?: number, name?: string, signal?: \"term\"|\"kill\" }` (term asks the program to quit and is the default; kill forces it, only when term did not work). LiteAura itself, the session, system and other users' processes are refused.")
    }
    fn humanize(&self, r: &str, data: &Value) -> String {
        if r == "error" {
            return "Could not end the process".into();
        }
        let name = data.get("name").and_then(Value::as_str).unwrap_or("the process");
        format!("Asked the user to confirm ending {name}")
    }
    async fn invoke(&self, _ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        const A: &str = "monitor_kill";
        let Some(sig) = Sig::parse(req.params.param_str("signal").as_deref()) else {
            return Ok(ActionOutcome::error(A, "signal must be \"term\" or \"kill\""));
        };
        let pid = match (req.params.param_u32("pid"), req.params.param_str("name")) {
            (Some(pid), _) => pid as i32,
            (None, Some(name)) => {
                let snap = sampler::snapshot().await;
                let hits = resolve_name(&snap.processes, &name);
                match hits.len() {
                    0 => return Ok(ActionOutcome::error(A, format!("no process is called {name}"))),
                    1 => hits[0].pid,
                    _ => {
                        let list: Vec<Value> = hits.iter().take(10).map(|p| proc_json(p)).collect();
                        return Ok(ActionOutcome::ok(A, json!({
                            "ambiguous": true,
                            "candidates": list,
                            "note": "Several processes match: ask the user which one (or call again with its pid).",
                        })));
                    }
                }
            }
            (None, None) => return Ok(ActionOutcome::error(A, "give a pid or a name")),
        };
        let checked = tokio::task::spawn_blocking(move || kill::inspect(pid, None, None))
            .await
            .map_err(|e| AppError::Internal(e.to_string()))?;
        let c = match checked {
            Ok(c) => c,
            Err(code) => return Ok(ActionOutcome::error(A, format!("pid {pid} cannot be ended: {}", guard::explain(code)))),
        };
        let token = kill::park(req.user_id, c.pid, c.start, sig);
        Ok(ActionOutcome::ok(
            A,
            json!({
                "pending": true,
                "token": token,
                "pid": c.pid,
                "name": c.name,
                "user": c.user,
                "mem_mb": (c.mem as f64 / MB).round(),
                "signal": sig.as_str(),
                "note": "Nothing has been ended yet: the user must confirm on screen. Tell them so in one short sentence.",
            }),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: i32, ppid: i32, name: &str) -> ProcInfo {
        ProcInfo {
            pid, ppid, name: name.into(), cmd: name.into(), user: "eev".into(), uid: 1000, state: "running".into(),
            cpu: 0.0, mem: 0, mem_pct: 0.0, threads: 1, start: 1, ai: None, gpu_mem: None, gpu_busy: None,
            protected: None, session: 0, exe: None, cpu_ticks: 0,
        }
    }

    #[test]
    fn names_resolve_to_the_family_head() {
        let list = vec![p(10, 1, "firefox"), p(11, 10, "firefox"), p(12, 1, "firefox-bin-helper"), p(20, 1, "bash")];
        let hits = resolve_name(&list, "Firefox");
        assert_eq!(hits.iter().map(|p| p.pid).collect::<Vec<_>>(), vec![10]);
        assert_eq!(resolve_name(&list, "helper").len(), 1);
        assert!(resolve_name(&list, "nothing").is_empty());
    }

    #[tokio::test]
    async fn status_summary_has_the_essentials() {
        let snap = sampler::snapshot().await;
        let v = status_json(&snap, "all");
        assert!(v.pointer("/memory/total_gb").and_then(Value::as_f64).unwrap() > 0.0);
        assert!(v.get("top_cpu").and_then(Value::as_array).is_some());
        assert!(v.get("disks").is_some() && v.get("network").is_some() && v.get("all_temps").is_some());
    }
}

/// `cargo test -p shiny-monitor-plugin -- --ignored --nocapture print_status`
/// prints what the assistant would read on this machine, then the
/// window's overview and process list (fixtures for a visual check).
#[cfg(test)]
mod print {
    #[tokio::test]
    #[ignore]
    async fn print_status() {
        let _ = crate::sampler::snapshot().await;
        std::thread::sleep(std::time::Duration::from_millis(1500));
        let snap = crate::sampler::snapshot().await;
        println!("{}", serde_json::to_string_pretty(&super::status_json(&snap, "all")).unwrap());
        println!("{}", serde_json::to_string(&crate::routes::overview_json(&snap)).unwrap());
        println!("{}", serde_json::to_string(&snap.processes).unwrap());
    }
}
