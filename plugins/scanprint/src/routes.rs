//! HTTP routes for the Scan & Print window. Listing printers, printing and
//! the queue are the core's (`/api/print*`); these add what only this window
//! does: look for printers, add and manage them, print a test page.

use std::sync::Arc;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, os_identity_from_request, take_path, user_id, RouteHandler};
use shiny_plugin_sdk::services::PluginCtx;
use shiny_print::{Cups, PrintOptions};

use crate::admin::{self, AdminError};
use crate::discover;

pub fn handle(_ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    match tag {
        "discover" => Some(discover_route()),
        "add" => Some(add_route()),
        "remove" => Some(simple(|q| Box::pin(async move { admin::remove(&q).await }))),
        "default" => Some(simple(|q| Box::pin(async move { admin::make_default(&q).await }))),
        "pause" => Some(simple(|q| Box::pin(async move { admin::pause(&q).await }))),
        "resume" => Some(simple(|q| Box::pin(async move { admin::resume(&q).await }))),
        "details" => Some(details_route()),
        "test" => Some(test_route()),
        other => crate::scan_routes::handle(other),
    }
}

/// The name CUPS knows the caller by.
fn cups_user(req: &axum::extract::Request) -> String {
    os_identity_from_request(req)
        .map(|i| i.user)
        .or_else(|| std::env::var("USER").ok())
        .unwrap_or_else(|| "liteaura".into())
}

fn refused(e: AdminError) -> Response {
    let status = if e == AdminError::NotAllowed { StatusCode::FORBIDDEN } else { StatusCode::BAD_REQUEST };
    (status, axum::Json(json!({ "success": false, "error": e.message(), "data": { "reason": e.code() } }))).into_response()
}

async fn body<T: serde::de::DeserializeOwned>(req: axum::extract::Request) -> Result<T, AppError> {
    let bytes = axum::body::to_bytes(req.into_body(), 16 * 1024)
        .await
        .map_err(|e| AppError::BadRequest(format!("could not read body: {e}")))?;
    serde_json::from_slice(&bytes).map_err(|e| AppError::BadRequest(format!("invalid body: {e}")))
}

/// GET /api/scanprint/discover — `{found}`: printers announcing themselves
/// that no queue prints to yet. Takes a few seconds.
fn discover_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        user_id(&req)?;
        let user = cups_user(&req);
        let found = tokio::task::spawn_blocking(move || {
            let found = discover::browse()?;
            let queues: Vec<String> = Cups::new(&user)
                .printers()
                .unwrap_or_default()
                .into_iter()
                .filter_map(|p| p.device_uri)
                .collect();
            Ok::<_, String>(discover::not_added(found, &queues))
        })
        .await
        .map_err(|e| AppError::Internal(e.to_string()))?
        .map_err(AppError::Internal)?;
        Ok(ok(json!({ "found": found })))
    })
}

#[derive(Deserialize)]
struct AddBody {
    uri: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    location: String,
}

/// POST /api/scanprint/printers — `{uri, name, location?}` → `{queue}`.
fn add_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        user_id(&req)?;
        let user = cups_user(&req);
        let b: AddBody = body(req).await?;
        let taken: Vec<String> = {
            let user = user.clone();
            tokio::task::spawn_blocking(move || Cups::new(&user).printers().unwrap_or_default().into_iter().map(|p| p.name).collect())
                .await
                .map_err(|e| AppError::Internal(e.to_string()))?
        };
        let label = if b.name.trim().is_empty() { "Printer".to_string() } else { b.name.trim().to_string() };
        let queue = admin::queue_name(&label, &taken);
        match admin::add(&queue, &b.uri, &label, &b.location).await {
            Ok(()) => Ok(ok(json!({ "queue": queue }))),
            Err(e) => Ok(refused(e)),
        }
    })
}

type Op = fn(String) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), AdminError>> + Send>>;

/// A route that runs one admin tool on the `:name` queue.
fn simple(op: Op) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        user_id(&req)?;
        let queue = take_path(&req)?;
        match op(queue.clone()).await {
            Ok(()) => Ok(ok(json!({ "queue": queue }))),
            Err(e) => Ok(refused(e)),
        }
    })
}

#[derive(Deserialize)]
struct DetailsBody {
    info: String,
    #[serde(default)]
    location: String,
}

/// POST /api/scanprint/printers/:name/details — `{info, location}`.
fn details_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        user_id(&req)?;
        let queue = take_path(&req)?;
        let b: DetailsBody = body(req).await?;
        match admin::details(&queue, &b.info, &b.location).await {
            Ok(()) => Ok(ok(json!({ "queue": queue }))),
            Err(e) => Ok(refused(e)),
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct TestBody {
    /// The time, as the window shows it in the user's language.
    when: String,
}

/// POST /api/scanprint/printers/:name/test — `{when}` → `{job}`: one A4
/// test page ([`crate::testpage`]).
fn test_route() -> RouteHandler {
    bridged_route(|req: axum::extract::Request| async move {
        user_id(&req)?;
        let queue = take_path(&req)?;
        if !shiny_print::valid_printer_name(&queue) {
            return Err(AppError::NotFound("no such printer".into()));
        }
        let user = cups_user(&req);
        let b: TestBody = body(req).await.unwrap_or_default();
        let job = tokio::task::spawn_blocking(move || {
            let cups = Cups::new(&user);
            let printer = cups.printer(&queue)?;
            let shown = if printer.info.trim().is_empty() { printer.name.clone() } else { printer.info.clone() };
            let pdf = crate::testpage::pdf(&shown, &b.when);
            let opts = PrintOptions { title: "Test page".into(), copies: 1, ..Default::default() };
            cups.print_bytes(&queue, &pdf, "application/pdf", &opts)
        })
        .await
        .map_err(|e| AppError::Internal(e.to_string()))?
        .map_err(|e| match e {
            shiny_print::Error::NotFound => AppError::NotFound("no such printer".into()),
            shiny_print::Error::Unavailable => AppError::BadRequest("the print service (CUPS) is not running".into()),
            other => AppError::BadRequest(other.to_string()),
        })?;
        Ok(ok(json!({ "job": job })))
    })
}
