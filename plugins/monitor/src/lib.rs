//! Monitor: CPU, memory, GPU and processes. Scaffold: to be filled in.

use std::sync::Arc;
use async_trait::async_trait;
use shiny_plugin_sdk::{manifest::Manifest, plugin::Plugin, services::PluginCtx, tools::RegistryBuilder};

pub struct MonitorPlugin;

#[async_trait]
impl Plugin for MonitorPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| Manifest::new("monitor").description("Monitor: CPU, memory, GPU and processes").summary("Monitor: CPU, memory, GPU and processes").author("shiny"))
    }

    fn register(&self, _ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        builder.persona("");
    }
}

#[no_mangle]
pub extern "C" fn shiny_plugin_entry() -> *mut dyn Plugin {
    Box::into_raw(Box::new(MonitorPlugin))
}
