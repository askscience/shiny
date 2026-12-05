//! The tasks plugin as its own process (`runtime = "process"`).

fn main() {
    shiny_plugin_sdk::process::run_with(
        shiny_tasks_plugin::TasksPlugin::new(),
        shiny_plugin_sdk::process::Options {
            // No idle stop: `on_load` starts the reminder scheduler, which must
            // keep running while reminders are pending (an idle-stopped process
            // would fire nothing until the next request woke it).
            idle_stop: None,
        },
    );
}
