//! The desktop search end to end: the Notes plugin's full list, the home's
//! files, and the user's choice of what the index keeps.
mod support;

use shiny::services::local_search::{self, store};
use std::time::Duration;

async fn settle(user: &str) {
    for _ in 0..300 {
        if !local_search::is_refreshing(user) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the refresh did not finish");
}

async fn titles(app: &support::TestApp, user: &str, text: &str) -> Vec<(String, String)> {
    local_search::search(&app.state, user, text)
        .await
        .unwrap()
        .into_iter()
        .map(|h| (h.source, h.title))
        .collect()
}

async fn set(app: &support::TestApp, user: &str, settings: &str, home: &std::path::Path) {
    shiny::services::preferences::PreferenceStore::new(&app.state.pool)
        .put(
            user,
            &serde_json::json!({ local_search::settings::KEY: settings }),
        )
        .await
        .unwrap();
    local_search::apply_settings(&app.state, user, home.to_path_buf())
        .await
        .unwrap();
    settle(user).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn finds_notes_and_files_within_the_users_choice() {
    let app = support::TestApp::new().await;
    app.stage_plugin("notes");
    assert_eq!(app.load_plugins().await, ["notes"]);
    let pool = &app.state.pool;
    let user = "u1";
    sqlx::query("INSERT INTO travelers (id, name, email, password_hash) VALUES (?, 'U', 'u1@example.test', 'x')")
        .bind(user)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO notes (id, user_id, title, body) VALUES ('n1', ?, 'Spesa', 'latte e pane')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO notes (id, user_id, title, body, trashed_at) VALUES ('n2', ?, 'Spesa vecchia', '', 'x')")
        .bind(user)
        .execute(pool)
        .await
        .unwrap();
    let home = app.root.path().join("home");
    std::fs::create_dir_all(home.join("Documenti")).unwrap();
    std::fs::write(home.join("Documenti/spesa-settimana.txt"), "zucchine").unwrap();

    // Defaults: note titles and file names, no contents.
    local_search::refresh(&app.state, user, home.clone(), true);
    settle(user).await;
    let found = titles(&app, user, "spes").await;
    assert!(
        found.contains(&("notes".into(), "Spesa".into())),
        "{found:?}"
    );
    assert!(
        found.contains(&("files".into(), "spesa-settimana.txt".into())),
        "{found:?}"
    );
    assert!(
        !found.iter().any(|(_, t)| t == "Spesa vecchia"),
        "trashed notes stay out"
    );
    assert!(
        titles(&app, user, "latte").await.is_empty(),
        "no note contents by default"
    );
    assert!(
        titles(&app, user, "zucchine").await.is_empty(),
        "no file contents by default"
    );
    // Another user sees nothing of it.
    assert!(titles(&app, "u2", "spesa").await.is_empty());

    // Contents allowed: the words inside are found, with a passage.
    set(
        &app,
        user,
        r#"{"files":"contents","plugins":{"notes":"contents"}}"#,
        &home,
    )
    .await;
    let hits = local_search::search(&app.state, user, "latte")
        .await
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert!(
        hits[0].snippet.contains("\u{2}latte\u{3}"),
        "{:?}",
        hits[0].snippet
    );
    assert_eq!(hits[0].open, serde_json::json!({ "note": "n1" }));
    assert_eq!(
        titles(&app, user, "zucchine").await,
        [("files".to_string(), "spesa-settimana.txt".to_string())]
    );

    // Back to titles: the bodies leave the index at once.
    set(
        &app,
        user,
        r#"{"files":"names","plugins":{"notes":"titles"}}"#,
        &home,
    )
    .await;
    let bodies: i64 =
        sqlx::query_scalar("SELECT count(*) FROM search_items WHERE user_id = ? AND body != ''")
            .bind(user)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(bodies, 0);

    // A plugin's update follows the same level: its body is dropped.
    local_search::apply_update(
        &app.state,
        "notes",
        shiny_plugin_protocol::SearchUpdate {
            user_id: user.into(),
            put: vec![
                shiny_plugin_protocol::SearchItem::new("n3", "note", "Bollette").body("enel gas"),
            ],
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(titles(&app, user, "bollette").await.len(), 1);
    assert!(titles(&app, user, "enel").await.is_empty());

    // Notes off and files off: nothing of them is kept.
    set(
        &app,
        user,
        r#"{"files":"off","plugins":{"notes":"off"}}"#,
        &home,
    )
    .await;
    let left = store::counts(pool, user).await.unwrap();
    assert!(left.is_empty(), "{left:?}");
    assert!(titles(&app, user, "spesa").await.is_empty());

    // The whole search off empties the index.
    set(&app, user, r#"{"enabled":false}"#, &home).await;
    assert!(store::counts(pool, user).await.unwrap().is_empty());
}
