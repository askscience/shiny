//! Tasks agent tools: add, list, complete, update and delete tasks, and
//! manage lists. Every tool goes through `store`, the same code the
//! window's routes use, so the assistant can do whatever the window can.

use async_trait::async_trait;
use serde_json::{json, Value};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::outcome::ActionOutcome;
use shiny_plugin_sdk::services::PluginCtx;
use shiny_plugin_sdk::tools::{ParamHelpers, Tool, ToolRequest};

use crate::dates::now_local;
use crate::input::{when_from, SubtaskIn, TaskInput};
use crate::store::{self, Filter, INBOX};

fn s(v: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| v.param_str(k)).map(|x| x.trim().to_string()).filter(|x| !x.is_empty())
}

/// The task a call is about: `task_id` (an id or a title).
fn target(ctx: &PluginCtx, uid: &str, v: &Value, keys: &[&str]) -> Result<String, AppError> {
    let r = s(v, keys).ok_or_else(|| AppError::BadRequest("task_id required (the id from tasks_list, or the exact title)".into()))?;
    store::resolve_task(ctx.db(), uid, &r)?
        .ok_or_else(|| AppError::NotFound(format!("no task matches \"{r}\"; call tasks_list to find its task_id")))
}

fn short(data: &Value) -> String {
    let title = data.get("title").and_then(|t| t.as_str()).unwrap_or("task");
    let due = data.get("due_date").and_then(|t| t.as_str()).unwrap_or("");
    let time = data.get("due_time").and_then(|t| t.as_str()).unwrap_or("");
    match (due.is_empty(), time.is_empty()) {
        (true, _) => format!("\"{title}\""),
        (false, true) => format!("\"{title}\" due {due}"),
        (false, false) => format!("\"{title}\" due {due} {time}"),
    }
}

/* ── tasks_add ───────────────────────────────────────────────── */

pub struct TasksAdd;

#[async_trait]
impl Tool for TasksAdd {
    fn name(&self) -> &str { "tasks_add" }
    fn aliases(&self) -> &[&str] { &["add_task", "create_task", "new_task", "todo_add", "add_todo", "remind_me", "add_reminder"] }
    fn step_label(&self) -> &str { "Adding task…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `tasks_add`: Add a to-do (or a reminder). params: `{ title: string, notes?, due?: string, time?: \"HH:MM\", priority?: \"none\"|\"low\"|\"medium\"|\"high\", list?: string, repeat?: \"daily\"|\"weekly\"|\"monthly\"|\"yearly\", repeat_interval?: number, remind?: boolean, remind_at?: string, subtasks?: string[] }`. `due` takes YYYY-MM-DD, an ISO date-time or words (\"tomorrow\", \"next friday\", \"domani sera\"). A task with a time reminds at that time unless `remind:false`; `remind:true` on a task without a time reminds at 09:00 on the due day; `remind_at` sets an exact moment. `list` is a list name or id (created if missing; default Inbox). Instead of the fields you may pass `quick` with the user's own words (\"buy milk tomorrow 9am !high #shopping\"). Several at once: `tasks: [ {title…}, … ]`. Returns the task(s) with `task_id`.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result == "error" {
            return "Could not add the task".into();
        }
        if let Some(n) = data.get("count").and_then(|n| n.as_u64()) {
            return format!("Added {n} tasks");
        }
        format!("Added {}", short(data))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let now = now_local();
        let db = ctx.db();
        let uid = req.user_id;
        if let Some(items) = req.params.get("tasks").and_then(|t| t.as_array()) {
            let mut out = Vec::new();
            for item in items {
                let own = match item {
                    Value::String(s) => json!({ "title": s }),
                    other => other.clone(),
                };
                // Shared fields (a list, a due date) apply to every item.
                let mut item = req.params.clone();
                if let (Some(m), Some(o)) = (item.as_object_mut(), own.as_object()) {
                    m.remove("tasks");
                    for (k, v) in o {
                        m.insert(k.clone(), v.clone());
                    }
                }
                let input = TaskInput::from_json(&item, db, uid, now)?;
                out.push(store::create_task(db, uid, &input, now)?.to_json(now));
            }
            return Ok(ActionOutcome::ok("tasks_add", json!({ "tasks": out, "count": out.len() })));
        }
        let input = TaskInput::from_json(req.params, db, uid, now)?;
        if input.title.is_none() {
            return Err(AppError::BadRequest("title required".into()));
        }
        let task = store::create_task(db, uid, &input, now)?;
        Ok(ActionOutcome::ok("tasks_add", task.to_json(now)))
    }
}

/* ── tasks_list ──────────────────────────────────────────────── */

pub struct TasksList;

#[async_trait]
impl Tool for TasksList {
    fn name(&self) -> &str { "tasks_list" }
    fn aliases(&self) -> &[&str] { &["list_tasks", "todo_list", "tasks", "get_tasks", "list_todos"] }
    fn step_label(&self) -> &str { "Reading tasks…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `tasks_list`: List tasks. params: `{ view?: \"today\"|\"upcoming\"|\"overdue\"|\"completed\"|\"all\", list?: string, from?: string, to?: string, date?: string, query?: string, include_completed?: boolean, limit?: number }`. `today` includes overdue tasks; `upcoming` is everything due after today; `all` (the default) is every open task. `list` narrows to one list (name or id), `from`/`to` (or one `date`) to a due-date range, `query` searches titles and notes. Returns `tasks` (each with `task_id`, `title`, `list_name`, `due_date`, `due_time`, `priority_label`, `repeat`, `remind_at`, `completed`, `overdue`, `notes`, `subtasks`) and `count`.")
    }
    fn humanize(&self, _r: &str, data: &Value) -> String {
        let n = data.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
        format!("Found {n} tasks")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let now = now_local();
        let db = ctx.db();
        let v = req.params;
        let list_id = match s(v, &["list", "list_id", "list_name"]) {
            Some(l) => Some(
                store::resolve_list(db, req.user_id, &l)?
                    .ok_or_else(|| AppError::NotFound(format!("no list named \"{l}\"; tasks_lists shows the lists")))?,
            ),
            None => None,
        };
        let date = |k: &[&str]| -> Result<Option<String>, AppError> {
            match s(v, k) {
                Some(d) => Ok(Some(when_from(&d, now)?.0)),
                None => Ok(None),
            }
        };
        let (mut from, mut to) = (date(&["from", "start"])?, date(&["to", "end"])?);
        if let Some(d) = date(&["date", "day"])? {
            from = Some(d.clone());
            to = Some(d);
        }
        let ranged = from.is_some() || to.is_some();
        let mut view = s(v, &["view", "filter"]).unwrap_or_default().to_lowercase();
        if view.is_empty() && !ranged {
            view = "all".into();
        }
        let f = Filter {
            view,
            list_id,
            from,
            to,
            query: s(v, &["query", "q", "search"]),
            include_completed: v.param_bool("include_completed").unwrap_or(ranged),
            limit: v.param_u32("limit").map(|n| n as i64).unwrap_or(100).clamp(1, 500),
        };
        let tasks: Vec<Value> = store::query_tasks(db, req.user_id, &f, now)?.iter().map(|t| t.to_json(now)).collect();
        Ok(ActionOutcome::ok("tasks_list", json!({ "tasks": tasks, "count": tasks.len(), "today": crate::dates::fmt_date(now.date()) })))
    }
}

/* ── tasks_complete ──────────────────────────────────────────── */

pub struct TasksComplete;

#[async_trait]
impl Tool for TasksComplete {
    fn name(&self) -> &str { "tasks_complete" }
    fn aliases(&self) -> &[&str] { &["complete_task", "finish_task", "done_task", "check_task", "task_done"] }
    fn step_label(&self) -> &str { "Completing task…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `tasks_complete`: Mark a task done (or undo it). params: `{ task_id: string, undo?: boolean }`; `task_id` is the id from tasks_list or the task's title; `task_ids: [...]` completes several. Completing a repeating task creates its next occurrence (returned as `next`); `undo:true` reopens the task and removes that occurrence.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result == "error" {
            return "Could not complete the task".into();
        }
        if let Some(n) = data.get("count").and_then(|n| n.as_u64()) {
            return format!("Completed {n} tasks");
        }
        let title = data.pointer("/task/title").and_then(|t| t.as_str()).unwrap_or("task");
        if data.pointer("/task/completed").and_then(|c| c.as_bool()) == Some(false) {
            format!("Reopened \"{title}\"")
        } else {
            format!("Completed \"{title}\"")
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let now = now_local();
        let done = !req.params.param_bool("undo").unwrap_or(false) && req.params.param_bool("done").unwrap_or(true);
        if let Some(ids) = req.params.get("task_ids").and_then(|t| t.as_array()) {
            let mut out = Vec::new();
            for r in ids.iter().filter_map(|x| x.as_str()) {
                let id = target(ctx, req.user_id, &json!({ "task_id": r }), &["task_id"])?;
                let (task, next) = store::set_completed(ctx.db(), req.user_id, &id, done, now)?;
                out.push(json!({ "task": task.to_json(now), "next": next.map(|n| n.to_json(now)) }));
            }
            return Ok(ActionOutcome::ok("tasks_complete", json!({ "results": out, "count": out.len() })));
        }
        let id = target(ctx, req.user_id, req.params, &["task_id", "id", "task", "title"])?;
        let (task, next) = store::set_completed(ctx.db(), req.user_id, &id, done, now)?;
        Ok(ActionOutcome::ok(
            "tasks_complete",
            json!({ "task": task.to_json(now), "next": next.map(|n| n.to_json(now)) }),
        ))
    }
}

/* ── tasks_update ────────────────────────────────────────────── */

pub struct TasksUpdate;

#[async_trait]
impl Tool for TasksUpdate {
    fn name(&self) -> &str { "tasks_update" }
    fn aliases(&self) -> &[&str] { &["update_task", "edit_task", "move_task", "reschedule_task", "snooze_task"] }
    fn step_label(&self) -> &str { "Updating task…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `tasks_update`: Change a task. params: `{ task_id: string, title?, notes?, due?, time?, priority?, list?, repeat?, repeat_interval?, remind?, remind_at?, subtasks?, add_subtasks?: string[], check_subtasks?: string[], uncheck_subtasks?: string[], snooze_minutes?: number, position?: number }`. Only the fields you pass change; `\"\"` clears a field (`due:\"\"` removes the due date, `repeat:\"none\"` stops repeating, `remind:false` removes the reminder). `list` moves the task to another list (name or id, created if missing). `subtasks` replaces the checklist; `add_subtasks` appends; `check_subtasks`/`uncheck_subtasks` take subtask titles or ids. `snooze_minutes` pushes the reminder that many minutes from now. `position` (0 = top) reorders it within its list. A reminder set to the due time follows the due time when it moves.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result == "error" {
            return "Could not update the task".into();
        }
        format!("Updated {}", short(data))
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let now = now_local();
        let db = ctx.db();
        let uid = req.user_id;
        let id = target(ctx, uid, req.params, &["task_id", "id", "task"])?;
        let mut params = req.params.clone();
        if let Some(o) = params.as_object_mut() {
            // `task` names the target here, not the new title.
            o.remove("task");
        }
        let mut input = TaskInput::from_json(&params, db, uid, now)?;

        let add: Vec<String> = str_array(req.params, "add_subtasks");
        let check: Vec<String> = str_array(req.params, "check_subtasks");
        let uncheck: Vec<String> = str_array(req.params, "uncheck_subtasks");
        if !add.is_empty() || !check.is_empty() || !uncheck.is_empty() {
            let cur = store::get_task(db, uid, &id)?.ok_or_else(|| AppError::NotFound("Task not found".into()))?;
            let mut subs: Vec<SubtaskIn> = match input.subtasks.take() {
                Some(s) => s,
                None => cur
                    .subtasks
                    .iter()
                    .map(|s| SubtaskIn { id: Some(s.id.clone()), title: s.title.clone(), done: s.done })
                    .collect(),
            };
            let hit = |s: &SubtaskIn, r: &str| {
                s.id.as_deref() == Some(r) || s.title.to_lowercase() == r.to_lowercase()
            };
            for r in &check {
                let found = subs.iter_mut().find(|s| hit(s, r)).ok_or_else(|| AppError::NotFound(format!("no subtask \"{r}\"")))?;
                found.done = true;
            }
            for r in &uncheck {
                let found = subs.iter_mut().find(|s| hit(s, r)).ok_or_else(|| AppError::NotFound(format!("no subtask \"{r}\"")))?;
                found.done = false;
            }
            subs.extend(add.into_iter().map(|title| SubtaskIn { id: None, title, done: false }));
            input.subtasks = Some(subs);
        }

        let mut task = store::update_task(db, uid, &id, &input, now)?;
        if let Some(m) = req.params.get("snooze_minutes").and_then(|m| m.as_i64()) {
            task = store::snooze(db, uid, &id, m, now)?;
        }
        if let Some(pos) = req.params.get("position").and_then(|p| p.as_i64()) {
            let f = Filter { list_id: Some(task.list_id.clone()), ..Default::default() };
            let mut ids: Vec<String> = store::query_tasks(db, uid, &f, now)?
                .into_iter()
                .map(|t| t.id)
                .filter(|t| t != &id)
                .collect();
            let at = (pos.max(0) as usize).min(ids.len());
            ids.insert(at, id.clone());
            store::reorder(db, uid, &ids, None)?;
            task = store::get_task(db, uid, &id)?.ok_or_else(|| AppError::NotFound("Task not found".into()))?;
        }
        Ok(ActionOutcome::ok("tasks_update", task.to_json(now)))
    }
}

fn str_array(v: &Value, key: &str) -> Vec<String> {
    match v.get(key) {
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(|x| x.as_str())
            .map(|x| x.trim().to_string())
            .filter(|x| !x.is_empty())
            .collect(),
        Some(Value::String(s)) if !s.trim().is_empty() => vec![s.trim().to_string()],
        _ => Vec::new(),
    }
}

/* ── tasks_delete ────────────────────────────────────────────── */

pub struct TasksDelete;

#[async_trait]
impl Tool for TasksDelete {
    fn name(&self) -> &str { "tasks_delete" }
    fn aliases(&self) -> &[&str] { &["delete_task", "remove_task"] }
    fn step_label(&self) -> &str { "Deleting task…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `tasks_delete`: Permanently delete a task. params: `{ task_id: string, confirm: true }`; requires `confirm:true`. To mark a task done use tasks_complete instead.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result == "error" {
            return "Did not delete the task".into();
        }
        let title = data.get("title").and_then(|t| t.as_str()).unwrap_or("task");
        format!("Deleted \"{title}\"")
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let id = target(ctx, req.user_id, req.params, &["task_id", "id", "task", "title"])?;
        if !req.params.param_bool("confirm").unwrap_or(false) {
            return Ok(ActionOutcome::error(
                "tasks_delete",
                "refusing: deleting a task is permanent. Use tasks_complete to mark it done; only call tasks_delete \
                 with {\"confirm\":true} when the user explicitly asks to delete it.",
            ));
        }
        let task = store::delete_task(ctx.db(), req.user_id, &id)?;
        Ok(ActionOutcome::ok("tasks_delete", json!({ "task_id": task.id, "title": task.title })))
    }
}

/* ── tasks_lists ─────────────────────────────────────────────── */

pub struct TasksLists;

#[async_trait]
impl Tool for TasksLists {
    fn name(&self) -> &str { "tasks_lists" }
    fn aliases(&self) -> &[&str] { &["task_lists", "manage_task_lists", "todo_lists"] }
    fn step_label(&self) -> &str { "Organizing lists…" }
    fn doc_fragment(&self) -> Option<&str> {
        Some("- `tasks_lists`: Manage task lists. params: `{ action?: \"list\"|\"create\"|\"update\"|\"delete\"|\"reorder\", list?: string, name?: string, new_name?: string, color?: string, icon?: string, delete_tasks?: boolean, confirm?: boolean, order?: string[] }`. `list` (default) returns every list with `list_id`, `name`, `color`, `icon`, `open_count`, plus counts for the smart views. `create` needs `name`; `update` takes `list` (name or id) and `new_name`/`color`/`icon`; `delete` needs `list` and `confirm:true` and moves the list's tasks to the Inbox unless `delete_tasks:true`; `reorder` takes `order` (names or ids). Colours: red, orange, yellow, green, teal, blue, purple, pink, gray (\"\" for none). Icons are catalogue names such as ui/star, ui/home, ui/user, ui/mail, ui/music, ui/car. The Inbox is built in and cannot be changed.")
    }
    fn humanize(&self, result: &str, data: &Value) -> String {
        if result == "error" {
            return "Could not change the lists".into();
        }
        match data.get("action").and_then(|a| a.as_str()).unwrap_or("list") {
            "create" => format!("Created list \"{}\"", data.pointer("/list/name").and_then(|n| n.as_str()).unwrap_or("")),
            "update" => format!("Updated list \"{}\"", data.pointer("/list/name").and_then(|n| n.as_str()).unwrap_or("")),
            "delete" => format!("Deleted list \"{}\"", data.pointer("/list/name").and_then(|n| n.as_str()).unwrap_or("")),
            "reorder" => "Reordered the lists".into(),
            _ => {
                let n = data.get("lists").and_then(|l| l.as_array()).map(|l| l.len()).unwrap_or(0);
                format!("Found {n} lists")
            }
        }
    }

    async fn invoke(&self, ctx: &PluginCtx, req: ToolRequest<'_>) -> Result<ActionOutcome, AppError> {
        let db = ctx.db();
        let uid = req.user_id;
        let v = req.params;
        let action = s(v, &["action", "op"]).unwrap_or_else(|| "list".into()).to_lowercase();
        let find = |keys: &[&str]| -> Result<String, AppError> {
            let r = s(v, keys).ok_or_else(|| AppError::BadRequest("list required (a list name or id)".into()))?;
            store::resolve_list(db, uid, &r)?.ok_or_else(|| AppError::NotFound(format!("no list named \"{r}\"")))
        };
        let payload = |action: &str, extra: Value| -> Result<ActionOutcome, AppError> {
            let mut data = crate::routes::lists_payload(ctx, uid)?;
            if let (Some(m), Some(e)) = (data.as_object_mut(), extra.as_object()) {
                for (k, val) in e {
                    m.insert(k.clone(), val.clone());
                }
                m.insert("action".into(), json!(action));
            }
            Ok(ActionOutcome::ok("tasks_lists", data))
        };
        match action.as_str() {
            "list" | "get" | "show" => payload("list", json!({})),
            "create" | "add" | "new" => {
                let name = s(v, &["name", "list", "title"]).ok_or_else(|| AppError::BadRequest("name required".into()))?;
                let list = store::create_list(
                    db,
                    uid,
                    &name,
                    &s(v, &["color", "colour"]).unwrap_or_default(),
                    &s(v, &["icon"]).unwrap_or_default(),
                )?;
                payload("create", json!({ "list": list.to_json(0) }))
            }
            "update" | "rename" | "edit" => {
                let id = find(&["list", "list_id", "name"])?;
                if id == INBOX {
                    return Err(AppError::BadRequest("the Inbox is built in and cannot be changed".into()));
                }
                let new_name = s(v, &["new_name", "rename_to"]);
                let color = v.param_str("color").or_else(|| v.param_str("colour"));
                let icon = v.param_str("icon");
                let list = store::update_list(db, uid, &id, new_name.as_deref(), color.as_deref(), icon.as_deref())?;
                payload("update", json!({ "list": list.to_json(0) }))
            }
            "delete" | "remove" => {
                let id = find(&["list", "list_id", "name"])?;
                if !v.param_bool("confirm").unwrap_or(false) {
                    return Ok(ActionOutcome::error(
                        "tasks_lists",
                        "refusing: deleting a list needs {\"confirm\":true}, and only when the user asked for it.",
                    ));
                }
                let delete_tasks = v.param_bool("delete_tasks").unwrap_or(false);
                let (list, n) = store::delete_list(db, uid, &id, delete_tasks)?;
                payload(
                    "delete",
                    json!({ "list": list.to_json(0), "tasks_moved_to_inbox": if delete_tasks { 0 } else { n }, "tasks_deleted": if delete_tasks { n } else { 0 } }),
                )
            }
            "reorder" | "sort" => {
                let order = str_array(v, "order");
                let mut ids = Vec::new();
                for r in &order {
                    ids.push(store::resolve_list(db, uid, r)?.ok_or_else(|| AppError::NotFound(format!("no list named \"{r}\"")))?);
                }
                store::reorder_lists(db, uid, &ids)?;
                payload("reorder", json!({}))
            }
            other => Err(AppError::BadRequest(format!(
                "unknown action \"{other}\": use list, create, update, delete or reorder"
            ))),
        }
    }
}
