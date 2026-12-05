//! HTTP routes for the Monitor window. Every reading goes through the
//! sampler, so the window's polling is the only thing that keeps it busy.

use std::sync::Arc;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, os_identity_from_request, take_query, user_id, RouteHandler};
use shiny_plugin_sdk::services::PluginCtx;

use crate::kill::{self, Sig};
use crate::sampler::{self, SortKey, Snapshot};

pub fn handle(_ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    match tag {
        "overview" => Some(overview()),
        "processes" => Some(processes()),
        "kill" => Some(kill_route()),
        _ => None,
    }
}

/// Everything but the full process list: the five busiest processes and
/// the heavy GPU users ride along.
pub fn overview_json(s: &Snapshot) -> Value {
    json!({
        "at": s.at,
        "interval_ms": s.interval_ms,
        "cpu": s.cpu,
        "memory": s.memory,
        "temps": s.temps,
        "fans": s.fans,
        "gpus": s.gpus,
        "mounts": s.mounts,
        "disks": s.disks,
        "net": s.net,
        "batteries": s.batteries,
        "history": s.history,
        "process_count": s.processes.len(),
        "top": sampler::select(&s.processes, "", SortKey::Cpu, 5),
        "heavy_gpu": sampler::heavy_gpu(&s.processes),
    })
}

fn overview() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        user_id(&req)?;
        let snap = sampler::snapshot().await;
        Ok(ok(overview_json(&snap)))
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ProcQuery {
    q: String,
    sort: String,
    limit: Option<usize>,
}

fn processes() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        user_id(&req)?;
        let (q, _) = take_query::<ProcQuery>(req).await?;
        let snap = sampler::snapshot().await;
        let limit = q.limit.unwrap_or(600).clamp(1, 5000);
        let list = sampler::select(&snap.processes, &q.q, SortKey::parse(&q.sort), limit);
        Ok(ok(json!({
            "at": snap.at,
            "total": snap.processes.len(),
            "cpu_count": snap.cpu.cores.len(),
            "mem_total": snap.memory.total,
            "processes": list,
        })))
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct KillBody {
    pid: Option<i32>,
    start: Option<u64>,
    signal: Option<String>,
    /// A confirmation the assistant's `monitor_kill` parked.
    token: Option<String>,
}

fn refused(code: &str) -> Response {
    (
        StatusCode::FORBIDDEN,
        axum::Json(json!({ "success": false, "error": crate::guard::explain(code), "data": { "reason": code } })),
    )
        .into_response()
}

fn kill_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        let uid = user_id(&req)?;
        let caller_uid = os_identity_from_request(&req).map(|i| i.uid).filter(|u| *u != 0);
        let (_parts, body) = req.into_parts();
        let bytes = axum::body::to_bytes(body, 16 * 1024)
            .await
            .map_err(|e| AppError::BadRequest(format!("could not read body: {e}")))?;
        let body: KillBody = serde_json::from_slice(&bytes).map_err(|e| AppError::BadRequest(format!("invalid body: {e}")))?;
        let (pid, start, sig) = if let Some(token) = body.token.as_deref() {
            let p = kill::take(token, &uid)
                .ok_or_else(|| AppError::BadRequest("this request has expired: ask again".into()))?;
            (p.pid, Some(p.start), p.sig)
        } else {
            let pid = body.pid.ok_or_else(|| AppError::BadRequest("missing pid".into()))?;
            let sig = Sig::parse(body.signal.as_deref()).ok_or_else(|| AppError::BadRequest("signal is term or kill".into()))?;
            (pid, body.start, sig)
        };
        let result = tokio::task::spawn_blocking(move || kill::signal(pid, start, sig, caller_uid))
            .await
            .map_err(|e| AppError::Internal(e.to_string()))?;
        match result {
            Ok(c) => Ok(ok(json!({ "pid": c.pid, "name": c.name, "signal": sig.as_str() }))),
            Err(code) => Ok(refused(code)),
        }
    })
}
