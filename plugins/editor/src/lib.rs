//! Editor: plain text and code. Scaffold: to be filled in.

use std::sync::Arc;
use async_trait::async_trait;
use shiny_plugin_sdk::{manifest::Manifest, plugin::Plugin, services::PluginCtx, tools::RegistryBuilder};

pub struct EditorPlugin;

#[async_trait]
impl Plugin for EditorPlugin {
    fn manifest(&self) -> &Manifest {
        static M: std::sync::OnceLock<Manifest> = std::sync::OnceLock::new();
        M.get_or_init(|| Manifest::new("editor").description("Editor: plain text and code").summary("Editor: plain text and code").author("shiny"))
    }

    fn register(&self, _ctx: Arc<PluginCtx>, builder: &mut RegistryBuilder<'_>) {
        builder.persona("");
    }
}

#[no_mangle]
pub extern "C" fn shiny_plugin_entry() -> *mut dyn Plugin {
    Box::into_raw(Box::new(EditorPlugin))
}
