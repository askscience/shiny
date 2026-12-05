//! Tasks REST routes, served through the plugin's `RouteSpec`s. The Tasks
//! window and the reminder HUD use these; the assistant's tools call the
//! same `store` functions. See `docs/routes.md`.

use std::sync::Arc;

use axum::extract::FromRequest;
use serde::Deserialize;
use serde_json::{json, Value as Json};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::routes::{bridged_route, ok, take_path, take_query, user_id, RouteHandler};
use shiny_plugin_sdk::services::PluginCtx;

use crate::dates::{fmt_date, fmt_time, now_local};
use crate::input::{when_from, TaskInput};
use crate::parse::parse_quick;
use crate::store::{self, Filter};

pub fn handle(ctx: &Arc<PluginCtx>, tag: &str) -> Option<RouteHandler> {
    let ctx = ctx.clone();
    Some(match tag {
        "lists_get" => lists_get(ctx),
        "list_create" => list_create(ctx),
        "lists_reorder" => lists_reorder(ctx),
        "list_update" => list_update(ctx),
        "list_delete" => list_delete(ctx),
        "items_get" => items_get(ctx),
        "item_create" => item_create(ctx),
        "items_reorder" => items_reorder(ctx),
        "parse" => parse(ctx),
        "item_get" => item_get(ctx),
        "item_update" => item_update(ctx),
        "item_delete" => item_delete(ctx),
        "item_complete" => item_complete(ctx),
        "item_snooze" => item_snooze(ctx),
        "due_range" => due_range(ctx),
        "reminders_pending" => reminders_pending(ctx),
        "reminders_ack" => reminders_ack(ctx),
        _ => return None,
    })
}

async fn body(req: axum::extract::Request) -> Result<Json, AppError> {
    let axum::Json(v) = axum::Json::<Json>::from_request(req, &())
        .await
        .map_err(|e| AppError::BadRequest(format!("invalid JSON body: {e}")))?;
    if !v.is_object() {
        return Err(AppError::BadRequest("expected a JSON object".into()));
    }
    Ok(v)
}

fn str_list(v: &Json, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(|a| a.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

/// The sidebar: lists with their open counts, plus the smart view counts.
pub fn lists_payload(ctx: &PluginCtx, uid: &str) -> Result<Json, AppError> {
    let db = ctx.db();
    let counts = store::counts(db, uid, now_local())?;
    let lists: Vec<Json> = store::lists(db, uid)?
        .iter()
        .map(|l| l.to_json(counts["lists"].get(&l.id).and_then(|n| n.as_i64()).unwrap_or(0)))
        .collect();
    Ok(json!({ "lists": lists, "counts": counts, "colors": &store::LIST_COLORS[1..] }))
}

fn lists_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            Ok(ok(lists_payload(&ctx, &uid)?))
        }
    })
}

fn list_create(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let v = body(req).await?;
            let s = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
            let list = store::create_list(ctx.db(), &uid, &s("name"), &s("color"), &s("icon"))?;
            Ok(ok(list.to_json(0)))
        }
    })
}

fn lists_reorder(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let v = body(req).await?;
            store::reorder_lists(ctx.db(), &uid, &str_list(&v, "ids"))?;
            Ok(ok(lists_payload(&ctx, &uid)?))
        }
    })
}

fn list_update(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let v = body(req).await?;
            let s = |k: &str| v.get(k).and_then(|x| x.as_str());
            let list = store::update_list(ctx.db(), &uid, &id, s("name"), s("color"), s("icon"))?;
            Ok(ok(list.to_json(0)))
        }
    })
}

fn list_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        /// "move" (default: tasks go to the Inbox) or "delete".
        tasks: Option<String>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let (q, _) = take_query::<Q>(req).await?;
            let delete_tasks = q.tasks.as_deref() == Some("delete");
            let (list, n) = store::delete_list(ctx.db(), &uid, &id, delete_tasks)?;
            Ok(ok(json!({
                "list_id": list.id, "name": list.name, "deleted": true,
                "tasks_deleted": if delete_tasks { n } else { 0 },
                "tasks_moved": if delete_tasks { 0 } else { n },
            })))
        }
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ItemsQuery {
    view: Option<String>,
    list: Option<String>,
    from: Option<String>,
    to: Option<String>,
    q: Option<String>,
    completed: Option<bool>,
    limit: Option<i64>,
}

fn items_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<ItemsQuery>(req).await?;
            let now = now_local();
            let date = |s: Option<String>| -> Result<Option<String>, AppError> {
                match s.filter(|s| !s.trim().is_empty()) {
                    Some(s) => Ok(Some(when_from(&s, now)?.0)),
                    None => Ok(None),
                }
            };
            let list_id = match q.list.filter(|l| !l.is_empty()) {
                Some(l) => Some(
                    store::resolve_list(ctx.db(), &uid, &l)?.ok_or_else(|| AppError::NotFound("List not found".into()))?,
                ),
                None => None,
            };
            let f = Filter {
                view: q.view.unwrap_or_default(),
                list_id,
                from: date(q.from)?,
                to: date(q.to)?,
                query: q.q,
                include_completed: q.completed.unwrap_or(false),
                limit: q.limit.unwrap_or(500),
            };
            let tasks: Vec<Json> = store::query_tasks(ctx.db(), &uid, &f, now)?.iter().map(|t| t.to_json(now)).collect();
            Ok(ok(json!({ "tasks": tasks, "count": tasks.len() })))
        }
    })
}

fn item_create(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let v = body(req).await?;
            let now = now_local();
            let input = TaskInput::from_json(&v, ctx.db(), &uid, now)?;
            let task = store::create_task(ctx.db(), &uid, &input, now)?;
            Ok(ok(task.to_json(now)))
        }
    })
}

fn items_reorder(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let v = body(req).await?;
            let list = v.get("list_id").and_then(|l| l.as_str()).filter(|l| !l.is_empty());
            let n = store::reorder(ctx.db(), &uid, &str_list(&v, "ids"), list)?;
            Ok(ok(json!({ "updated": n })))
        }
    })
}

/// Quick-add preview: what the window's field would create.
fn parse(_ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| async move {
        let _uid = user_id(&req)?;
        let v = body(req).await?;
        let text = v.get("text").and_then(|t| t.as_str()).unwrap_or("");
        let p = parse_quick(text, now_local());
        Ok(ok(json!({
            "title": p.title,
            "due_date": p.due_date.map(fmt_date).unwrap_or_default(),
            "due_time": p.due_time.map(fmt_time).unwrap_or_default(),
            "priority": p.priority,
            "list": p.list,
            "repeat": p.repeat.map(|(u, n)| json!({ "unit": u, "interval": n })),
            "remind": p.remind,
        })))
    })
}

fn item_get(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let task = store::get_task(ctx.db(), &uid, &id)?.ok_or_else(|| AppError::NotFound("Task not found".into()))?;
            Ok(ok(task.to_json(now_local())))
        }
    })
}

fn item_update(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let v = body(req).await?;
            let now = now_local();
            let input = TaskInput::from_json(&v, ctx.db(), &uid, now)?;
            let task = store::update_task(ctx.db(), &uid, &id, &input, now)?;
            Ok(ok(task.to_json(now)))
        }
    })
}

fn item_delete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let task = store::delete_task(ctx.db(), &uid, &id)?;
            Ok(ok(json!({ "task_id": task.id, "title": task.title, "deleted": true })))
        }
    })
}

fn item_complete(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let v = body(req).await.unwrap_or_else(|_| json!({}));
            let done = v.get("done").and_then(|d| d.as_bool()).unwrap_or(true);
            let now = now_local();
            let (task, next) = store::set_completed(ctx.db(), &uid, &id, done, now)?;
            Ok(ok(json!({ "task": task.to_json(now), "next": next.map(|n| n.to_json(now)) })))
        }
    })
}

fn item_snooze(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let id = take_path(&req)?;
            let v = body(req).await.unwrap_or_else(|_| json!({}));
            let minutes = v.get("minutes").and_then(|m| m.as_i64()).unwrap_or(10);
            let now = now_local();
            let task = store::snooze(ctx.db(), &uid, &id, minutes, now)?;
            Ok(ok(task.to_json(now)))
        }
    })
}

/// Calendar integration: tasks due in a date range, open and completed.
fn due_range(ctx: Arc<PluginCtx>) -> RouteHandler {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Q {
        from: Option<String>,
        to: Option<String>,
        completed: Option<bool>,
        limit: Option<i64>,
    }
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let (q, _) = take_query::<Q>(req).await?;
            let now = now_local();
            let (Some(from), Some(to)) = (q.from, q.to) else {
                return Err(AppError::BadRequest("from and to are required (YYYY-MM-DD)".into()));
            };
            let from = crate::dates::parse_date(&from).ok_or_else(|| AppError::BadRequest("from must be YYYY-MM-DD".into()))?;
            let to = crate::dates::parse_date(&to).ok_or_else(|| AppError::BadRequest("to must be YYYY-MM-DD".into()))?;
            if to < from || (to - from).num_days() > 366 {
                return Err(AppError::BadRequest("the range must run forwards and span at most 366 days".into()));
            }
            let f = Filter {
                from: Some(fmt_date(from)),
                to: Some(fmt_date(to)),
                include_completed: q.completed.unwrap_or(true),
                limit: q.limit.unwrap_or(1000),
                ..Default::default()
            };
            let tasks: Vec<Json> = store::query_tasks(ctx.db(), &uid, &f, now)?
                .iter()
                .map(|t| {
                    json!({
                        "task_id": t.id,
                        "title": t.title,
                        "date": t.due_date,
                        "time": t.due_time,
                        "completed": t.is_done(),
                        "overdue": t.is_overdue(now),
                        "priority": t.priority,
                        "list_id": t.list_id,
                        "list_name": t.list_name,
                        "list_color": t.list_color,
                    })
                })
                .collect();
            Ok(ok(json!({ "tasks": tasks, "count": tasks.len(), "from": fmt_date(from), "to": fmt_date(to) })))
        }
    })
}

fn reminders_pending(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let now = now_local();
            // Fire anything due right now too, so a desktop that polls just
            // after a reminder's minute starts does not wait for the loop.
            store::fire_due_reminders(ctx.db(), now)?;
            let tasks: Vec<Json> = store::pending_reminders(ctx.db(), &uid)?.iter().map(|t| t.to_json(now)).collect();
            Ok(ok(json!({ "reminders": tasks })))
        }
    })
}

fn reminders_ack(ctx: Arc<PluginCtx>) -> RouteHandler {
    bridged_route(move |req: axum::extract::Request| {
        let ctx = ctx.clone();
        async move {
            let uid = user_id(&req)?;
            let v = body(req).await?;
            let n = store::ack_reminders(ctx.db(), &uid, &str_list(&v, "ids"))?;
            Ok(ok(json!({ "acknowledged": n })))
        }
    })
}
