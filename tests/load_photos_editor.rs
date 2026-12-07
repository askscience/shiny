//! Load the explicitly built Photos plugin, with the photo editor that was the
//! Image plugin, against an isolated database.
mod support;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn loads_photos_with_its_editor() {
    let app = support::TestApp::new().await;
    app.stage_plugin("photos");
    let state = &app.state;
    let installed = app.load_plugins().await;
    assert_eq!(installed, ["photos"]);

    let names = state.plugins.tools().list();
    // The editor's tools keep their names inside Photos.
    for tool in [
        "image_list",
        "image_get",
        "image_edit",
        "image_export",
        "image_delete",
        "photos_search",
        "photos_show",
    ] {
        assert!(
            names.iter().any(|t| t == tool),
            "{tool} registered; got {names:?}"
        );
    }
    // The layers era is gone: no layer tools, no flatten, and no
    // AI-edit-sounding aliases (`edit_image` used to swallow intent meant for
    // core `generate_image`).
    for gone in [
        "image_layer_list",
        "image_layer_add",
        "image_layer_delete",
        "image_flatten",
        "add_layer",
        "flatten_image",
        "edit_image",
        "transform_image",
    ] {
        assert!(
            !names.iter().any(|t| t == gone),
            "{gone} should be gone; got {names:?}"
        );
    }
    // Reaching here means the manifest, the executable and all migrations
    // (002_editor creates the editor's table) applied cleanly, since a
    // migration failure aborts install before tools are registered.
    println!("SURVIVED");
}
