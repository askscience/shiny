//! The photo editor, formerly the Image plugin: tone and colour adjustments,
//! blur/sharpen/vignette, one-tap looks, crop and resize, text and drawings,
//! with a non-destructive history, built on `photon-rs`. Its routes
//! (`/api/images…`) and agent tools (`image_*`) keep the names they had, so the
//! window, the assistant and anything that called them before work unchanged.

pub mod adjust;
pub mod doc;
pub mod export;
pub mod filter;
pub mod fonts;
pub mod geometry;
pub mod history;
pub mod looks;
pub mod ops;
pub mod overlay;
pub mod pixels;
pub mod preview;
pub mod routes;
pub mod tools;

use shiny_plugin_sdk::routes::RouteSpec;

/// The editor's routes, served by the Photos process.
pub fn route_specs() -> Vec<RouteSpec> {
    vec![
        RouteSpec::get("/api/images", "image_list"),
        RouteSpec::post("/api/images", "image_create"),
        RouteSpec::get("/api/images/:id", "image_get"),
        RouteSpec::get("/api/images/:id/data", "image_data"),
        RouteSpec::post("/api/images/:id/apply", "image_apply"),
        RouteSpec::get("/api/images/:id/render", "image_render"),
        RouteSpec::get("/api/images/:id/looks", "image_looks"),
        RouteSpec::get("/api/images/:id/export", "image_export"),
        RouteSpec::delete("/api/images/:id", "image_delete"),
    ]
}

/// The editor's agent tools.
pub fn tools() -> Vec<std::sync::Arc<dyn shiny_plugin_sdk::tools::Tool>> {
    use std::sync::Arc;
    vec![
        Arc::new(tools::ImageList),
        Arc::new(tools::ImageGet),
        Arc::new(tools::ImageEdit),
        Arc::new(tools::ImageExport),
        Arc::new(tools::ImageDelete),
    ]
}
