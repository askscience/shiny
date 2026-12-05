//! `POST /api/notify` and its relay on `/api/events?topics=notify`: who may
//! post, that a plugin cannot speak as another, size checks, the rate limit,
//! and that a notice reaches only its user's open streams.
mod support;

use axum::{
    body::{to_bytes, Body},
    extract::{ConnectInfo, Request},
    http::StatusCode,
};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use std::time::Duration;
use tower::ServiceExt;

fn local(mut request: Request) -> Request {
    request.extensions_mut().insert(ConnectInfo(
        "127.0.0.1:1234".parse::<std::net::SocketAddr>().unwrap(),
    ));
    request
}

fn post(body: Value, plugin_token: Option<&str>, bearer: Option<&str>) -> Request {
    let mut builder = Request::builder()
        .method("POST")
        .uri("/api/notify")
        .header("content-type", "application/json");
    if let Some(token) = plugin_token {
        builder = builder.header("x-shiny-plugin-token", token);
    }
    if let Some(token) = bearer {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    local(builder.body(Body::from(body.to_string())).unwrap())
}

async fn user(app: &support::TestApp, id: &str) {
    sqlx::query("INSERT INTO travelers (id, name, email, password_hash, auth_token) VALUES (?, ?, ?, '!', ?)")
        .bind(id)
        .bind(id)
        .bind(format!("{id}@test"))
        .bind(id)
        .execute(&app.state.pool)
        .await
        .unwrap();
}

async fn json_body(response: axum::response::Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap()).unwrap()
}

/// Read SSE `data:` lines from a streaming body until `want` frames arrive or
/// the wait runs out.
async fn frames(body: &mut Body, want: usize, wait: Duration) -> Vec<Value> {
    let mut out = Vec::new();
    let mut buffer = String::new();
    let deadline = tokio::time::Instant::now() + wait;
    while out.len() < want {
        let Ok(Some(Ok(frame))) = tokio::time::timeout_at(deadline, body.frame()).await else {
            break;
        };
        if let Ok(data) = frame.into_data() {
            buffer.push_str(&String::from_utf8_lossy(&data));
            while let Some(end) = buffer.find("\n\n") {
                let chunk: String = buffer.drain(..end + 2).collect();
                if chunk.contains("event: notify") || chunk.contains("event:notify") {
                    for line in chunk.lines() {
                        if let Some(data) = line.strip_prefix("data:") {
                            out.push(serde_json::from_str(data.trim()).unwrap());
                        }
                    }
                }
            }
        }
    }
    out
}

#[tokio::test]
async fn plugin_tokens_name_the_plugin_and_notices_reach_only_their_user() {
    let app = support::TestApp::new().await;
    user(&app, "nt-alice").await;
    user(&app, "nt-bob").await;
    let router = shiny::api::build_router(app.state.clone());

    // Alice and Bob each have a desktop listening.
    let open = |token: &str| {
        local(
            Request::builder()
                .uri("/api/events?topics=notify")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
    };
    let alice = router.clone().oneshot(open("nt-alice")).await.unwrap();
    assert_eq!(alice.status(), StatusCode::OK);
    let mut alice = alice.into_body();
    let mut bob = router
        .clone()
        .oneshot(open("nt-bob"))
        .await
        .unwrap()
        .into_body();
    // The streams subscribe when first polled.
    let _ = frames(&mut alice, 1, Duration::from_millis(50)).await;
    let _ = frames(&mut bob, 1, Duration::from_millis(50)).await;
    assert_eq!(shiny::api::notify::listeners("nt-alice"), 1);

    let token = shiny::api::notify::issue_token("nt-clock");
    // The payload claims another plugin: the token wins.
    let response = router
        .clone()
        .oneshot(post(
            json!({ "plugin": "mail", "user_id": "nt-alice", "kind": "alarm", "title": "Wake up",
                    "sound": "bell", "dedupe_key": "ring:1", "action": { "args": { "ring": "1" } } }),
            Some(&token),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json_body(response).await["data"]["delivered"], 1);

    let got = frames(&mut alice, 1, Duration::from_secs(2)).await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0]["plugin"], "nt-clock");
    assert_eq!(got[0]["kind"], "alarm");
    assert_eq!(got[0]["title"], "Wake up");
    assert_eq!(got[0]["dedupe_key"], "ring:1");
    assert_eq!(got[0]["action"]["args"]["ring"], "1");
    assert!(frames(&mut bob, 1, Duration::from_millis(200))
        .await
        .is_empty());

    // Nobody listening: accepted, delivered to no one.
    let response = router
        .clone()
        .oneshot(post(
            json!({ "user_id": "nt-carol", "kind": "info", "title": "x" }),
            Some(&token),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(json_body(response).await["data"]["delivered"], 0);

    // A plugin must say whom it is for.
    let response = router
        .clone()
        .oneshot(post(
            json!({ "kind": "info", "title": "x" }),
            Some(&token),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    // A revoked token (the process ended) is refused.
    shiny::api::notify::revoke_token(&token);
    let response = router
        .clone()
        .oneshot(post(
            json!({ "user_id": "nt-alice", "kind": "info", "title": "x" }),
            Some(&token),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn auth_is_required_and_plugin_tokens_are_local_only() {
    let app = support::TestApp::new().await;
    user(&app, "na-user").await;
    let router = shiny::api::build_router(app.state.clone());
    let body = json!({ "user_id": "na-user", "kind": "info", "title": "x" });

    // No credentials at all.
    let response = router
        .clone()
        .oneshot(post(body.clone(), None, None))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    // A made-up plugin token.
    let response = router
        .clone()
        .oneshot(post(body.clone(), Some("forged"), None))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    // A real token, but through a remote client (Iroh/Funnel marker).
    let token = shiny::api::notify::issue_token("na-plugin");
    let mut remote = post(body.clone(), Some(&token), None);
    remote
        .headers_mut()
        .insert("x-forwarded-for", "203.0.113.4".parse().unwrap());
    assert_eq!(
        router.clone().oneshot(remote).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    // ... or from the LAN.
    let mut lan = post(body.clone(), Some(&token), None);
    lan.extensions_mut().insert(ConnectInfo(
        "192.0.2.10:1234".parse::<std::net::SocketAddr>().unwrap(),
    ));
    assert_eq!(
        router.clone().oneshot(lan).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    shiny::api::notify::revoke_token(&token);

    // A signed-in user must name an installed plugin...
    let response = router
        .clone()
        .oneshot(post(
            json!({ "plugin": "not-installed", "kind": "info", "title": "x" }),
            None,
            Some("na-user"),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn sizes_and_kinds_are_checked() {
    let app = support::TestApp::new().await;
    let router = shiny::api::build_router(app.state.clone());
    let token = shiny::api::notify::issue_token("ns-plugin");
    let send = |body: Value| router.clone().oneshot(post(body, Some(&token), None));

    let ok = send(json!({ "user_id": "u", "kind": "reminder", "title": "fine" }))
        .await
        .unwrap();
    assert_eq!(ok.status(), StatusCode::OK);
    for bad in [
        json!({ "user_id": "u", "kind": "siren", "title": "x" }),
        json!({ "user_id": "u", "kind": "info", "title": "x".repeat(201) }),
        json!({ "user_id": "u", "kind": "info", "title": "x", "body": "y".repeat(1001) }),
        json!({ "user_id": "u", "kind": "info", "title": "x", "sound": "../../etc" }),
        json!({ "user_id": "u", "kind": "info", "title_key": "plugin.mail.subject" }),
        json!({ "user_id": "u", "kind": "info", "title": "x", "action": { "args": { "a": "z".repeat(5000) } } }),
    ] {
        let response = send(bad.clone()).await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{bad}");
    }
    // Over the body limit.
    let huge = json!({ "user_id": "u", "kind": "info", "title": "x", "pad": "p".repeat(20_000) });
    let response = send(huge).await.unwrap();
    assert!(
        response.status() == StatusCode::PAYLOAD_TOO_LARGE
            || response.status() == StatusCode::BAD_REQUEST,
        "{}",
        response.status()
    );
    shiny::api::notify::revoke_token(&token);
}

#[tokio::test]
async fn each_plugin_is_rate_limited_on_its_own() {
    let app = support::TestApp::new().await;
    let router = shiny::api::build_router(app.state.clone());
    let noisy = shiny::api::notify::issue_token("nr-noisy");
    let quiet = shiny::api::notify::issue_token("nr-quiet");
    let body = json!({ "user_id": "u", "kind": "info", "title": "x" });
    let burst = shiny::api::notify::BURST as usize;
    for _ in 0..burst {
        let response = router
            .clone()
            .oneshot(post(body.clone(), Some(&noisy), None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }
    let response = router
        .clone()
        .oneshot(post(body.clone(), Some(&noisy), None))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    // Another plugin's allowance is untouched.
    let response = router
        .clone()
        .oneshot(post(body, Some(&quiet), None))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn the_server_advertises_the_capability() {
    let app = support::TestApp::new().await;
    user(&app, "nc-user").await;
    let router = shiny::api::build_router(app.state.clone());
    let request = local(
        Request::builder()
            .uri("/api/system/version")
            .header("authorization", "Bearer nc-user")
            .body(Body::empty())
            .unwrap(),
    );
    let body = json_body(router.oneshot(request).await.unwrap()).await;
    assert!(body["data"]["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|c| c == "plugin-notify"));
}
