#![forbid(unsafe_code)]

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use chatd_store::ChatStore;
use chatd_transport::{app, AppState};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use tower::ServiceExt;

type TestWs = WebSocketStream<MaybeTlsStream<TcpStream>>;

const USER_ID: i32 = 950_001;
const PEER_ID: i32 = 950_002;
const THIRD_ID: i32 = 950_003;
const CONVERSATION_ID: &str = "conv-rust-send-transport";
static FIXTURE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn fixture() -> Option<(ChatStore, sqlx::PgPool)> {
    let url = std::env::var("CHAT_RUST_TEST_DATABASE_URL").ok()?;
    if !url.contains("hubit_chat_rust_test") {
        panic!("send transport test refuses non-isolated database URL");
    }
    let store = ChatStore::connect(&url, 3)
        .await
        .expect("isolated test database must satisfy write schema contract");
    let pool = sqlx::PgPool::connect(&url)
        .await
        .expect("isolated test database must be reachable");
    Some((store, pool))
}

async fn reset(pool: &sqlx::PgPool) {
    for query in [
        "DELETE FROM chat.chat_event_outbox WHERE conversation_id='conv-rust-send-transport'",
        "DELETE FROM chat.chat_conversation_user_state WHERE conversation_id='conv-rust-send-transport'",
        "DELETE FROM chat.chat_members WHERE conversation_id='conv-rust-send-transport'",
        "DELETE FROM chat.chat_messages WHERE conversation_id='conv-rust-send-transport'",
        "DELETE FROM chat.chat_conversations WHERE id='conv-rust-send-transport'",
        "DELETE FROM app.users WHERE id IN (950001,950002,950003)",
    ] {
        sqlx::query(query)
            .execute(pool)
            .await
            .expect("cleanup send transport fixture");
    }
    for (id, username, full_name) in [
        (USER_ID, "rust-send-user", "Rust Send User"),
        (PEER_ID, "rust-send-peer", "Rust Send Peer"),
    ] {
        sqlx::query(
            "INSERT INTO app.users (id,username,email,full_name,is_active,role,use_custom_permissions,custom_permissions_json,auth_source,mailbox_password_enc,password_hash,password_salt,created_at,updated_at,totp_secret_enc,is_2fa_enabled) \
             VALUES ($1,$2,$3,$4,true,'viewer',false,'[]','local','','','',now(),now(),'',false)",
        )
        .bind(id)
        .bind(username)
        .bind(format!("{username}@example.test"))
        .bind(full_name)
        .execute(pool)
        .await
        .expect("seed send user");
    }
    sqlx::query(
        "INSERT INTO chat.chat_conversations (id,kind,title,created_by_user_id,created_at,updated_at,last_message_id,last_message_at,is_archived,last_message_seq) \
         VALUES ($1,'direct',NULL,$2,now(),now(),NULL,NULL,false,0)",
    )
    .bind(CONVERSATION_ID)
    .bind(USER_ID)
    .execute(pool)
    .await
    .expect("seed send conversation");
    for user_id in [USER_ID, PEER_ID] {
        sqlx::query(
            "INSERT INTO chat.chat_members (conversation_id,user_id,member_role,joined_at,left_at) VALUES ($1,$2,'member',now(),NULL)",
        )
        .bind(CONVERSATION_ID)
        .bind(user_id)
        .execute(pool)
        .await
        .expect("seed send member");
    }
}

fn state_with_store(store: ChatStore) -> AppState {
    let mut state = AppState::test_state();
    state.store = Some(store);
    state
}

async fn ensure_response_test_role(pool: &sqlx::PgPool) {
    sqlx::query(
        "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='chat_rust_response_test') THEN CREATE ROLE chat_rust_response_test NOLOGIN; END IF; END $$",
    )
    .execute(pool)
    .await
    .expect("create isolated response-test role");
    for query in [
        "GRANT USAGE ON SCHEMA chat,app,system TO chat_rust_response_test",
        "GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA chat TO chat_rust_response_test",
        "GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA app TO chat_rust_response_test",
        "GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA system TO chat_rust_response_test",
        "GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA chat TO chat_rust_response_test",
    ] {
        sqlx::query(query)
            .execute(pool)
            .await
            .expect("grant isolated response-test role");
    }
}

fn response_test_database_url() -> String {
    let url = std::env::var("CHAT_RUST_TEST_DATABASE_URL").expect("isolated test database URL");
    assert!(url.contains("hubit_chat_rust_test"));
    let separator = if url.contains('?') { '&' } else { '?' };
    format!("{url}{separator}options=-c%20role%3Dchat_rust_response_test")
}

async fn post_json_state(state: &AppState, path: &str, body: Value) -> (StatusCode, Value) {
    let response = app(state.clone())
        .oneshot(
            Request::builder()
                .uri(path)
                .method("POST")
                .header("content-type", "application/json")
                .header("x-chat-user-id", USER_ID.to_string())
                .body(Body::from(body.to_string()))
                .expect("request"),
        )
        .await
        .expect("response");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("response body");
    let body = serde_json::from_slice(&bytes).expect("json response");
    (status, body)
}

async fn post_json(store: &ChatStore, path: &str, body: Value) -> (StatusCode, Value) {
    let state = state_with_store(store.clone());
    post_json_state(&state, path, body).await
}

async fn get_json_state(state: &AppState, path: &str) -> (StatusCode, Value) {
    let response = app(state.clone())
        .oneshot(
            Request::builder()
                .uri(path)
                .method("GET")
                .header("x-chat-user-id", USER_ID.to_string())
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("response body");
    let body = serde_json::from_slice(&bytes).expect("json response");
    (status, body)
}

async fn patch_json_state_as(
    state: &AppState,
    path: &str,
    body: Value,
    actor_user_id: i32,
) -> (StatusCode, Value) {
    let response = app(state.clone())
        .oneshot(
            Request::builder()
                .uri(path)
                .method("PATCH")
                .header("content-type", "application/json")
                .header("x-chat-user-id", actor_user_id.to_string())
                .body(Body::from(body.to_string()))
                .expect("request"),
        )
        .await
        .expect("response");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("response body");
    let body = serde_json::from_slice(&bytes).expect("json response");
    (status, body)
}

async fn patch_json_state(state: &AppState, path: &str, body: Value) -> (StatusCode, Value) {
    patch_json_state_as(state, path, body, USER_ID).await
}

async fn delete_json_state_as(
    state: &AppState,
    path: &str,
    actor_user_id: i32,
) -> (StatusCode, Value) {
    let response = app(state.clone())
        .oneshot(
            Request::builder()
                .uri(path)
                .method("DELETE")
                .header("x-chat-user-id", actor_user_id.to_string())
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("response body");
    let body = serde_json::from_slice(&bytes).expect("json response");
    (status, body)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_post_send_returns_python_message_response_shape() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    sqlx::query("UPDATE chat.chat_conversations SET task_id='task-rust-send-1' WHERE id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("attach conversation to task");

    let (status, body) = post_json(
        &store,
        &format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages"),
        json!({
            "body": "  hello over http  ",
            "body_format": "plain",
            "kind": "text",
            "client_message_id": "client-http-1"
        }),
    )
    .await;

    assert_eq!(status, StatusCode::OK, "response: {body}");
    assert_eq!(body["conversation_id"], CONVERSATION_ID);
    assert_eq!(body["conversation_kind"], "direct");
    assert_eq!(body["task_id"], "task-rust-send-1");
    let stored_task_id: Option<String> = sqlx::query_scalar(
        "SELECT task_id FROM chat.chat_messages WHERE conversation_id=$1 AND conversation_seq=1",
    )
    .bind(CONVERSATION_ID)
    .fetch_one(&pool)
    .await
    .expect("read stored message task id");
    assert_eq!(stored_task_id, None);
    assert_eq!(body["conversation_seq"], 1);
    assert_eq!(body["body"], "hello over http");
    assert_eq!(body["client_message_id"], "client-http-1");
    assert_eq!(body["sender"]["id"], USER_ID);
    assert_eq!(body["sender"]["username"], "rust-send-user");
    assert_eq!(body["sender"]["full_name"], "Rust Send User");
    assert_eq!(body["sender"]["presence"], Value::Null);
    assert_eq!(body["is_own"], true);
    assert_eq!(body["delivery_status"], "sent");
    assert_eq!(body["read_by_count"], 0);
    assert_eq!(body["poll"], Value::Null);
    assert_eq!(body["attachments"], json!([]));
    assert_eq!(body["reactions"], json!([]));
    assert!(body.get("payload_mode").is_none());
    assert!(body.get("reply_to_message_id").is_none());
    assert!(body.get("command").is_none());
}

async fn recv_ws_json(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) -> Value {
    let message = tokio::time::timeout(std::time::Duration::from_secs(4), ws.next())
        .await
        .expect("websocket frame timeout")
        .expect("websocket stream ended")
        .expect("websocket frame valid");
    match message {
        tokio_tungstenite::tungstenite::Message::Text(text) => {
            serde_json::from_str(text.as_str()).expect("json frame")
        }
        other => panic!("expected text frame, got {other:?}"),
    }
}

async fn recv_ws_type(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    event_type: &str,
) -> Value {
    for _ in 0..20 {
        let frame = recv_ws_json(ws).await;
        if frame.get("type").and_then(Value::as_str) == Some(event_type) {
            return frame;
        }
    }
    panic!("websocket frame type {event_type} not received");
}

async fn recv_ws_until_types(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    event_types: &[&str],
) -> Vec<Value> {
    let mut frames = Vec::new();
    for _ in 0..30 {
        let frame = recv_ws_json(ws).await;
        frames.push(frame);
        if event_types.iter().all(|expected| {
            frames
                .iter()
                .any(|frame| frame.get("type").and_then(Value::as_str) == Some(*expected))
        }) {
            return frames;
        }
    }
    let seen = frames
        .iter()
        .filter_map(|frame| frame.get("type").and_then(Value::as_str))
        .collect::<Vec<_>>();
    panic!("websocket frame types {event_types:?} not received; saw {seen:?}");
}

async fn connect_test_ws(addr: std::net::SocketAddr, user_id: i32) -> TestWs {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::http::HeaderValue;

    let url = format!("ws://{addr}/api/v1/chat/ws");
    let mut request = url.into_client_request().expect("ws request");
    request.headers_mut().insert(
        "x-chat-user-id",
        HeaderValue::from_str(&user_id.to_string()).expect("dev user header"),
    );
    let mut ws = tokio_tungstenite::connect_async(request)
        .await
        .map(|(socket, _)| socket)
        .expect("websocket connect");
    assert_eq!(
        recv_ws_type(&mut ws, "chat.connected").await["type"],
        "chat.connected"
    );
    assert_eq!(
        recv_ws_type(&mut ws, "chat.snapshot").await["type"],
        "chat.snapshot"
    );
    ws
}

async fn subscribe_test_conversation(ws: &mut TestWs, request_id: &str) {
    use tokio_tungstenite::tungstenite::Message;

    ws.send(Message::Text(
        json!({
            "type": "chat.subscribe_conversation",
            "request_id": request_id,
            "conversation_id": CONVERSATION_ID,
            "payload": {}
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("subscribe conversation");
    let response = recv_ws_type(ws, "chat.command.ok").await;
    assert_eq!(response["request_id"], request_id);
}

async fn send_ws_text_message(ws: &mut TestWs, request_id: &str, body: &str) {
    use tokio_tungstenite::tungstenite::Message;

    ws.send(Message::Text(
        json!({
            "type": "chat.send_message",
            "request_id": request_id,
            "conversation_id": CONVERSATION_ID,
            "payload": {
                "body": body,
                "client_message_id": request_id,
                "kind": "text",
                "body_format": "plain"
            }
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("send websocket text message");
}

async fn recv_created_events(ws: &mut TestWs, count: usize) -> Vec<Value> {
    let mut events = Vec::new();
    for _ in 0..100 {
        let frame = recv_ws_json(ws).await;
        if frame.get("type").and_then(Value::as_str) == Some("chat.message.created") {
            events.push(frame);
            if events.len() == count {
                return events;
            }
        }
    }
    panic!(
        "expected {count} chat.message.created events, got {}",
        events.len()
    );
}

async fn assert_created_order_on_peer_sockets(
    first_peer: &mut TestWs,
    second_peer: &mut TestWs,
    expected_seqs: &[i64],
) {
    let first_events = recv_created_events(first_peer, expected_seqs.len()).await;
    let second_events = recv_created_events(second_peer, expected_seqs.len()).await;
    let seqs_for = |events: &[Value]| {
        events
            .iter()
            .map(|event| {
                event["payload"]["conversation_seq"]
                    .as_i64()
                    .expect("created event sequence")
            })
            .collect::<Vec<_>>()
    };
    let first_seqs = seqs_for(&first_events);
    let second_seqs = seqs_for(&second_events);
    assert_eq!(first_seqs.as_slice(), expected_seqs);
    assert_eq!(second_seqs.as_slice(), expected_seqs);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_patch_edit_returns_full_message_and_publishes_updated() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    sqlx::query("UPDATE chat.chat_conversations SET task_id='task-rust-edit-1' WHERE id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("attach conversation to task");
    let state = state_with_store(store.clone());
    let messages_path = format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages");
    let (parent_status, parent) = post_json_state(
        &state,
        &messages_path,
        json!({"body":"parent before edit","body_format":"plain","kind":"text","client_message_id":"edit-parent-1"}),
    )
    .await;
    assert_eq!(parent_status, StatusCode::OK, "parent response: {parent}");
    let parent_message_id = parent["id"].as_str().expect("parent message id");
    let (send_status, sent) = post_json_state(
        &state,
        &messages_path,
        json!({"body":"before edit","body_format":"plain","kind":"text","client_message_id":"edit-base-1","reply_to_message_id":parent_message_id}),
    )
    .await;
    assert_eq!(send_status, StatusCode::OK, "send response: {sent}");
    let message_id = sent["id"].as_str().expect("sent message id").to_string();
    let conversation_seq = sent["conversation_seq"]
        .as_i64()
        .expect("sent conversation seq");
    sqlx::query(
        "INSERT INTO app.users (id,username,email,full_name,is_active,role,use_custom_permissions,custom_permissions_json,auth_source,mailbox_password_enc,password_hash,password_salt,created_at,updated_at,totp_secret_enc,is_2fa_enabled) \
         VALUES ($1,'rust-send-third','rust-send-third@example.test','Rust Send Third',true,'viewer',false,'[]','local','','','',now(),now(),'',false)",
    )
    .bind(THIRD_ID)
    .execute(&pool)
    .await
    .expect("seed third user");
    sqlx::query(
        "INSERT INTO chat.chat_members (conversation_id,user_id,member_role,joined_at,left_at) VALUES ($1,$2,'member',now(),NULL)",
    )
    .bind(CONVERSATION_ID)
    .bind(THIRD_ID)
    .execute(&pool)
    .await
    .expect("seed third member");
    sqlx::query(
        "INSERT INTO chat.chat_message_reads (conversation_id,user_id,message_id,read_at) VALUES ($1,$2,$3,now())",
    )
    .bind(CONVERSATION_ID)
    .bind(THIRD_ID)
    .bind(&message_id)
    .execute(&pool)
    .await
    .expect("seed explicit third-user read");
    sqlx::query(
        "INSERT INTO chat.chat_message_reactions (message_id,conversation_id,user_id,emoji,created_at) VALUES ($1,$2,$3,'+1',now())",
    )
    .bind(&message_id)
    .bind(CONVERSATION_ID)
    .bind(PEER_ID)
    .execute(&pool)
    .await
    .expect("seed edit reaction");
    sqlx::query(
        "INSERT INTO chat.chat_conversation_user_state (conversation_id,user_id,last_read_message_id,last_read_seq,last_read_at,unread_count,unread_mention_count,is_pinned,is_muted,is_archived,updated_at) \
         VALUES ($1,$2,$3,$4,now(),0,0,false,false,false,now()) \
         ON CONFLICT (conversation_id,user_id) DO UPDATE SET \
           last_read_message_id=EXCLUDED.last_read_message_id, \
           last_read_seq=EXCLUDED.last_read_seq, \
           last_read_at=EXCLUDED.last_read_at, \
           updated_at=EXCLUDED.updated_at",
    )
    .bind(CONVERSATION_ID)
    .bind(PEER_ID)
    .bind(&message_id)
    .bind(conversation_seq)
    .execute(&pool)
    .await
    .expect("mark peer as read before edit");

    let listener = tokio::net::TcpListener::bind(std::net::SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("bind test server");
    let addr = listener.local_addr().expect("server addr");
    let server_state = state.clone();
    tokio::spawn(async move {
        axum::serve(listener, app(server_state))
            .await
            .expect("test server");
    });
    let mut peer_ws = connect_test_ws(addr, PEER_ID).await;
    subscribe_test_conversation(&mut peer_ws, "edit-sub").await;

    let (status, body) = patch_json_state(
        &state,
        &format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages/{message_id}"),
        json!({"body":"  after edit  ","body_format":"markdown"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "edit response: {body}");
    assert_eq!(body["id"], message_id);
    assert_eq!(body["conversation_id"], CONVERSATION_ID);
    assert_eq!(body["conversation_kind"], "direct");
    assert_eq!(body["task_id"], "task-rust-edit-1");
    assert_eq!(body["body"], "after edit");
    assert_eq!(body["body_format"], "markdown");
    assert_eq!(body["is_own"], true);
    assert_eq!(body["sender"]["full_name"], "Rust Send User");
    assert_eq!(body["delivery_status"], "read");
    assert_eq!(body["read_by_count"], 2);
    assert_eq!(
        body["reactions"],
        json!([{"emoji":"+1","user_ids":[PEER_ID],"count":1}])
    );
    assert_eq!(body["reply_preview"]["id"], parent_message_id);
    assert_eq!(body["reply_preview"]["body"], "parent before edit");
    assert!(body["edited_at"].is_string());
    assert_eq!(body["is_deleted"], false);

    let (history_status, history) = get_json_state(
        &state,
        &format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages?limit=10"),
    )
    .await;
    assert_eq!(
        history_status,
        StatusCode::OK,
        "history response: {history}"
    );
    let history_item = history["items"]
        .as_array()
        .expect("history items")
        .iter()
        .find(|item| item["id"] == message_id)
        .expect("edited message in history");
    for key in [
        "id",
        "conversation_id",
        "conversation_kind",
        "conversation_seq",
        "kind",
        "body_format",
        "client_message_id",
        "sender",
        "body",
        "created_at",
        "edited_at",
        "is_deleted",
        "deleted_at",
        "deleted_by_user_id",
        "deleted_reason",
        "is_own",
        "delivery_status",
        "read_by_count",
        "reply_preview",
        "forward_preview",
        "task_preview",
        "poll",
        "attachments",
        "action_card",
        "reactions",
    ] {
        assert_eq!(
            body[key], history_item[key],
            "narrow response snapshot diverged from full history serialization for {key}"
        );
    }

    let mut updated_event = None;
    for _ in 0..20 {
        let event = recv_ws_type(&mut peer_ws, "chat.message.updated").await;
        if event["payload"]["id"] == message_id && event["payload"]["body"] == "after edit" {
            updated_event = Some(event);
            break;
        }
    }
    let event = updated_event.expect("edited message.updated event");
    assert_eq!(event["payload"]["body_format"], "markdown");
    assert_eq!(event["payload"]["task_id"], "task-rust-edit-1");
    assert_eq!(event["payload"]["is_own"], false);
    assert!(event["payload"]["edited_at"].is_string());

    loop {
        let next =
            tokio::time::timeout(std::time::Duration::from_millis(250), peer_ws.next()).await;
        let Ok(Some(Ok(frame))) = next else {
            break;
        };
        if let tokio_tungstenite::tungstenite::Message::Text(text) = frame {
            let frame: Value = serde_json::from_str(text.as_str()).expect("json frame");
            if frame.get("type").and_then(Value::as_str) == Some("chat.message.updated")
                && frame["payload"]["id"] == message_id
            {
                assert_ne!(
                    frame["payload"]["body"], "before edit",
                    "stale pre-edit enrichment must not publish after the edit event"
                );
            }
        }
    }

    let (stored_body, stored_format, edited_at): (
        String,
        String,
        Option<chrono::DateTime<chrono::Utc>>,
    ) = sqlx::query_as("SELECT body, body_format, edited_at FROM chat.chat_messages WHERE id=$1")
        .bind(&message_id)
        .fetch_one(&pool)
        .await
        .expect("read edited message");
    assert_eq!(stored_body, "after edit");
    assert_eq!(stored_format, "markdown");
    assert!(edited_at.is_some());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_patch_edit_enrichment_failure_rolls_back_committed_response_snapshot() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;

    ensure_response_test_role(&pool).await;

    let state = state_with_store(store.clone());
    let (send_status, sent) = post_json_state(
        &state,
        &format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages"),
        json!({"body":"atomic original","body_format":"plain","kind":"text","client_message_id":"edit-atomic-base"}),
    )
    .await;
    assert_eq!(send_status, StatusCode::OK, "send response: {sent}");
    let message_id = sent["id"].as_str().expect("sent message id").to_string();

    let limited_url = response_test_database_url();
    let limited_store = ChatStore::connect(&limited_url, 1)
        .await
        .expect("limited role satisfies schema contract");
    let limited_state = state_with_store(limited_store);

    sqlx::query("REVOKE SELECT ON app.ai_pending_actions FROM chat_rust_response_test")
        .execute(&pool)
        .await
        .expect("revoke enrichment-only SELECT");

    let path = format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages/{message_id}");
    let (status, body) = patch_json_state(
        &limited_state,
        &path,
        json!({"body":"atomic edited","body_format":"plain"}),
    )
    .await;
    assert!(
        status.is_server_error(),
        "enrichment failure response: {status} {body}"
    );

    let stored_body: String = sqlx::query_scalar("SELECT body FROM chat.chat_messages WHERE id=$1")
        .bind(&message_id)
        .fetch_one(&pool)
        .await
        .expect("read message after enrichment failure");
    assert_eq!(
        stored_body, "atomic original",
        "a failed response-enrichment load must roll back the edit instead of masking a commit"
    );

    sqlx::query("GRANT SELECT ON app.ai_pending_actions TO chat_rust_response_test")
        .execute(&pool)
        .await
        .expect("restore enrichment SELECT");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_delete_enrichment_failure_rolls_back_tombstone_and_group_system_message() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    ensure_response_test_role(&pool).await;
    sqlx::query("UPDATE chat.chat_conversations SET kind='group' WHERE id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("convert fixture conversation to group");

    let state = state_with_store(store.clone());
    let (send_status, sent) = post_json_state(
        &state,
        &format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages"),
        json!({"body":"delete atomic original","body_format":"plain","kind":"text","client_message_id":"delete-atomic-base"}),
    )
    .await;
    assert_eq!(send_status, StatusCode::OK, "send response: {sent}");
    let message_id = sent["id"].as_str().expect("sent message id").to_string();

    let limited_store = ChatStore::connect(&response_test_database_url(), 1)
        .await
        .expect("limited role satisfies schema contract");
    let limited_state = state_with_store(limited_store);
    sqlx::query("REVOKE SELECT ON chat.chat_message_reactions FROM chat_rust_response_test")
        .execute(&pool)
        .await
        .expect("revoke enrichment-only SELECT");

    let path = format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages/{message_id}");
    let (status, body) = delete_json_state_as(&limited_state, &path, USER_ID).await;
    assert!(
        status.is_server_error(),
        "enrichment failure response: {status} {body}"
    );

    let (stored_body, is_deleted): (String, bool) =
        sqlx::query_as("SELECT body, is_deleted FROM chat.chat_messages WHERE id=$1")
            .bind(&message_id)
            .fetch_one(&pool)
            .await
            .expect("read message after delete enrichment failure");
    assert_eq!(stored_body, "delete atomic original");
    assert!(
        !is_deleted,
        "a failed response-enrichment load must roll back the delete tombstone"
    );
    let system_messages: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM chat.chat_messages WHERE conversation_id=$1 AND kind='system'",
    )
    .bind(CONVERSATION_ID)
    .fetch_one(&pool)
    .await
    .expect("count system messages after rollback");
    assert_eq!(system_messages, 0);

    sqlx::query("GRANT SELECT ON chat.chat_message_reactions TO chat_rust_response_test")
        .execute(&pool)
        .await
        .expect("restore enrichment SELECT");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_patch_edit_enforces_owner_text_and_not_deleted_contract() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    let state = state_with_store(store.clone());
    let (send_status, sent) = post_json_state(
        &state,
        &format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages"),
        json!({"body":"negative base","body_format":"plain","kind":"text","client_message_id":"edit-negative-base"}),
    )
    .await;
    assert_eq!(send_status, StatusCode::OK, "send response: {sent}");
    let message_id = sent["id"].as_str().expect("sent message id").to_string();
    let path = format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages/{message_id}");

    let (whitespace_status, _) = patch_json_state(&state, &path, json!({"body":"   "})).await;
    assert_eq!(whitespace_status, StatusCode::UNPROCESSABLE_ENTITY);

    let padded_valid = format!("  {}  ", "ы".repeat(12_000));
    let (padded_status, padded_body) = patch_json_state(
        &state,
        &path,
        json!({"body": padded_valid, "body_format":"plain"}),
    )
    .await;
    assert_eq!(
        padded_status,
        StatusCode::OK,
        "padded response: {padded_body}"
    );
    assert_eq!(
        padded_body["body"].as_str().expect("body").chars().count(),
        12_000
    );

    let (numeric_status, numeric_body) =
        patch_json_state(&state, &path, json!({"body": 123, "body_format":"plain"})).await;
    assert_eq!(
        numeric_status,
        StatusCode::OK,
        "numeric response: {numeric_body}"
    );
    assert_eq!(numeric_body["body"], "123");

    let (peer_status, peer_body) = patch_json_state_as(
        &state,
        &path,
        json!({"body":"peer edit","body_format":"plain"}),
        PEER_ID,
    )
    .await;
    assert_eq!(
        peer_status,
        StatusCode::FORBIDDEN,
        "peer response: {peer_body}"
    );
    assert_eq!(peer_body["detail"], "Message edit access denied");

    sqlx::query("UPDATE chat.chat_messages SET kind='file' WHERE id=$1")
        .bind(&message_id)
        .execute(&pool)
        .await
        .expect("make message non-text");
    let (kind_status, kind_body) = patch_json_state(
        &state,
        &path,
        json!({"body":"kind edit","body_format":"plain"}),
    )
    .await;
    assert_eq!(
        kind_status,
        StatusCode::BAD_REQUEST,
        "kind response: {kind_body}"
    );
    assert_eq!(kind_body["detail"], "Only text messages can be edited");

    sqlx::query("UPDATE chat.chat_messages SET kind='text', is_deleted=true WHERE id=$1")
        .bind(&message_id)
        .execute(&pool)
        .await
        .expect("make message deleted");
    let (deleted_status, deleted_body) = patch_json_state(
        &state,
        &path,
        json!({"body":"deleted edit","body_format":"plain"}),
    )
    .await;
    assert_eq!(
        deleted_status,
        StatusCode::BAD_REQUEST,
        "deleted response: {deleted_body}"
    );
    assert_eq!(deleted_body["detail"], "Deleted messages cannot be edited");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn websocket_send_returns_lean_ack_and_publishes_recipient_created() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::http::HeaderValue;
    use tokio_tungstenite::tungstenite::Message;

    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    let listener = tokio::net::TcpListener::bind(std::net::SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("bind test server");
    let addr = listener.local_addr().expect("server addr");
    let mut state = AppState::test_state();
    state.store = Some(store.clone());
    tokio::spawn(async move {
        axum::serve(listener, app(state))
            .await
            .expect("test server");
    });

    let connect = |user_id: i32| async move {
        let url = format!("ws://{addr}/api/v1/chat/ws");
        let mut request = url.into_client_request().expect("ws request");
        request.headers_mut().insert(
            "x-chat-user-id",
            HeaderValue::from_str(&user_id.to_string()).expect("dev user header"),
        );
        tokio_tungstenite::connect_async(request)
            .await
            .map(|(socket, _)| socket)
            .expect("websocket connect")
    };
    let mut sender_ws = connect(USER_ID).await;
    let mut peer_ws = connect(PEER_ID).await;
    assert_eq!(
        recv_ws_type(&mut sender_ws, "chat.connected").await["type"],
        "chat.connected"
    );
    assert_eq!(
        recv_ws_type(&mut peer_ws, "chat.connected").await["type"],
        "chat.connected"
    );
    let _ = recv_ws_type(&mut sender_ws, "chat.snapshot").await;
    let _ = recv_ws_type(&mut peer_ws, "chat.snapshot").await;

    peer_ws
        .send(Message::Text(
            json!({
                "type": "chat.subscribe_conversation",
                "request_id": "sub-1",
                "conversation_id": CONVERSATION_ID,
                "payload": {}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("subscribe send");
    let subscribe_ok = recv_ws_type(&mut peer_ws, "chat.command.ok").await;
    assert_eq!(subscribe_ok["request_id"], "sub-1");
    for (ws, request_id) in [
        (&mut sender_ws, "inbox-sender"),
        (&mut peer_ws, "inbox-peer"),
    ] {
        ws.send(Message::Text(
            json!({
                "type": "chat.subscribe_inbox",
                "request_id": request_id,
                "payload": {}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("subscribe inbox");
        let inbox_snapshot = recv_ws_type(ws, "chat.snapshot").await;
        assert_eq!(inbox_snapshot["request_id"], request_id);
    }

    sender_ws
        .send(Message::Text(
            json!({
                "type": "chat.send_message",
                "request_id": "send-1",
                "conversation_id": CONVERSATION_ID,
                "payload": {
                    "body": " @rust-send-peer hello over ws ",
                    "client_message_id": "client-ws-1",
                    "kind": "text",
                    "body_format": "plain"
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send message command");

    let created = recv_ws_type(&mut peer_ws, "chat.message.created").await;
    let created_payload = &created["payload"];
    assert_eq!(created["conversation_id"], CONVERSATION_ID);
    assert_eq!(created_payload["conversation_id"], CONVERSATION_ID);
    assert_eq!(created_payload["body"], "@rust-send-peer hello over ws");
    assert_eq!(created_payload["is_own"], false);
    assert_eq!(created_payload["delivery_status"], Value::Null);
    assert_eq!(created_payload["payload_mode"], "lean");
    assert_eq!(created_payload["mentioned_user_ids"], json!([PEER_ID]));
    assert_eq!(created_payload["sender"]["full_name"], "Rust Send User");

    let ack = recv_ws_type(&mut sender_ws, "chat.command.ok").await;
    assert_eq!(ack["request_id"], "send-1");
    let ack_payload = &ack["payload"];
    assert_eq!(ack_payload["command"], "send_message");
    assert_eq!(ack_payload["ok"], true);
    assert_eq!(ack_payload["client_message_id"], "client-ws-1");
    assert_eq!(ack_payload["message_id"], created_payload["id"]);
    assert_eq!(ack_payload["seq"], created_payload["conversation_seq"]);
    assert_eq!(ack_payload["status"], "sent");
    let message = &ack_payload["message"];
    assert_eq!(message["payload_mode"], "lean");
    assert_eq!(message["reply_to_message_id"], Value::Null);
    assert_eq!(message["is_own"], true);
    assert_eq!(message["delivery_status"], "sent");
    assert_eq!(message["sender"]["username"], "rust-send-user");

    let peer_frames = recv_ws_until_types(
        &mut peer_ws,
        &[
            "chat.conversation.updated",
            "chat.unread.summary",
            "chat.message.updated",
        ],
    )
    .await;
    let frame_index = |frames: &[Value], event_type: &str| {
        frames
            .iter()
            .position(|frame| frame.get("type").and_then(Value::as_str) == Some(event_type))
            .unwrap_or_else(|| panic!("{event_type} missing"))
    };
    assert!(
        frame_index(&peer_frames, "chat.conversation.updated")
            < frame_index(&peer_frames, "chat.unread.summary")
    );
    let peer_conversation_update =
        &peer_frames[frame_index(&peer_frames, "chat.conversation.updated")];
    assert_eq!(peer_conversation_update["conversation_id"], CONVERSATION_ID);
    assert_eq!(
        peer_conversation_update["payload"]["reason"],
        "message_created"
    );
    let peer_conversation = &peer_conversation_update["payload"]["conversation"];
    assert_eq!(peer_conversation["id"], CONVERSATION_ID);
    assert_eq!(peer_conversation["last_message_id"], created_payload["id"]);
    assert_eq!(peer_conversation["unread_count"], 1);
    assert_eq!(peer_conversation["unread_mention_count"], 1);
    assert_eq!(
        peer_conversation["last_message_preview"],
        "@rust-send-peer hello over ws"
    );
    let peer_summary = &peer_frames[frame_index(&peer_frames, "chat.unread.summary")];
    assert_eq!(peer_summary["conversation_id"], Value::Null);
    assert_eq!(peer_summary["payload"]["messages_unread_total"], 1);
    assert_eq!(peer_summary["payload"]["conversations_unread"], 1);
    assert_eq!(peer_summary["payload"]["mentions_unread_total"], 1);
    let peer_update = &peer_frames[frame_index(&peer_frames, "chat.message.updated")];
    assert_eq!(peer_update["conversation_id"], CONVERSATION_ID);
    assert_eq!(peer_update["payload"]["id"], created_payload["id"]);
    assert_eq!(peer_update["payload"]["payload_mode"], Value::Null);
    assert_eq!(peer_update["payload"]["is_own"], false);
    assert_eq!(peer_update["payload"]["read_by_count"], 0);

    let sender_frames = recv_ws_until_types(
        &mut sender_ws,
        &[
            "chat.conversation.updated",
            "chat.unread.summary",
            "chat.message.updated",
        ],
    )
    .await;
    assert!(
        frame_index(&sender_frames, "chat.conversation.updated")
            < frame_index(&sender_frames, "chat.unread.summary")
    );
    let sender_conversation_update =
        &sender_frames[frame_index(&sender_frames, "chat.conversation.updated")];
    assert_eq!(
        sender_conversation_update["payload"]["conversation"]["unread_count"],
        0
    );
    let sender_summary = &sender_frames[frame_index(&sender_frames, "chat.unread.summary")];
    assert_eq!(sender_summary["conversation_id"], Value::Null);
    assert_eq!(sender_summary["payload"]["messages_unread_total"], 0);
    assert_eq!(sender_summary["payload"]["conversations_unread"], 0);
    assert_eq!(sender_summary["payload"]["mentions_unread_total"], 0);
    let sender_update = &sender_frames[frame_index(&sender_frames, "chat.message.updated")];
    assert_eq!(sender_update["payload"]["id"], created_payload["id"]);
    assert_eq!(sender_update["payload"]["is_own"], true);
    assert_eq!(sender_update["payload"]["delivery_status"], "sent");

    sqlx::query("UPDATE chat.chat_conversations SET kind='group' WHERE id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("convert fixture to group");
    sqlx::query(
        "UPDATE chat.chat_members SET member_role='owner' WHERE conversation_id=$1 AND user_id=$2",
    )
    .bind(CONVERSATION_ID)
    .bind(USER_ID)
    .execute(&pool)
    .await
    .expect("make sender owner");
    sender_ws
        .send(Message::Text(
            json!({
                "type": "chat.send_message",
                "request_id": "send-all-owner",
                "conversation_id": CONVERSATION_ID,
                "payload": {
                    "body": "@all owner broadcast",
                    "client_message_id": "client-ws-all-owner",
                    "kind": "text",
                    "body_format": "plain"
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("owner mention-all send");
    let owner_created = recv_ws_type(&mut peer_ws, "chat.message.created").await;
    assert_eq!(
        owner_created["payload"]["mentioned_user_ids"],
        json!([PEER_ID])
    );

    sqlx::query(
        "UPDATE chat.chat_members SET member_role='member' WHERE conversation_id=$1 AND user_id=$2",
    )
    .bind(CONVERSATION_ID)
    .bind(USER_ID)
    .execute(&pool)
    .await
    .expect("demote sender to member");
    sender_ws
        .send(Message::Text(
            json!({
                "type": "chat.send_message",
                "request_id": "send-all-member",
                "conversation_id": CONVERSATION_ID,
                "payload": {
                    "body": "@all member broadcast",
                    "client_message_id": "client-ws-all-member",
                    "kind": "text",
                    "body_format": "plain"
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("member mention-all send");
    let member_created = recv_ws_type(&mut peer_ws, "chat.message.created").await;
    assert_eq!(member_created["payload"]["mentioned_user_ids"], json!([]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_post_send_enforces_validation_and_lookup_error_contract() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    let path = format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages");

    let (status, _) = post_json(&store, &path, json!({"body": "   "})).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let long_body = "ы".repeat(12_001);
    let (status, _) = post_json(&store, &path, json!({"body": long_body})).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let long_client_id = "x".repeat(129);
    let (status, _) = post_json(
        &store,
        &path,
        json!({"body": "valid", "client_message_id": long_client_id}),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let (status, body) = post_json(
        &store,
        "/api/v1/chat/conversations/conv-rust-send-missing/messages",
        json!({"body": "valid"}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["detail"], "Conversation not found");

    let (status, body) = post_json(
        &store,
        &path,
        json!({"body": "valid", "reply_to_message_id": "msg-missing"}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["detail"], "Quoted message not found");

    let (status, body) = post_json(
        &store,
        &path,
        json!({"body": "not json", "kind": "location"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["detail"], "Location message requires a JSON body");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn websocket_send_error_mapping_matches_python_command_contract() {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::http::HeaderValue;
    use tokio_tungstenite::tungstenite::Message;

    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    let listener = tokio::net::TcpListener::bind(std::net::SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("bind test server");
    let addr = listener.local_addr().expect("server addr");
    let mut state = AppState::test_state();
    state.store = Some(store.clone());
    tokio::spawn(async move {
        axum::serve(listener, app(state))
            .await
            .expect("test server");
    });
    let url = format!("ws://{addr}/api/v1/chat/ws");
    let mut request = url.into_client_request().expect("ws request");
    request.headers_mut().insert(
        "x-chat-user-id",
        HeaderValue::from_str(&USER_ID.to_string()).expect("dev user header"),
    );
    let mut ws = tokio_tungstenite::connect_async(request)
        .await
        .map(|(socket, _)| socket)
        .expect("websocket connect");
    let _ = recv_ws_type(&mut ws, "chat.connected").await;

    async fn send_and_error(
        ws: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        request_id: &str,
        conversation_id: Option<&str>,
        payload: Value,
    ) -> Value {
        let mut envelope =
            json!({"type":"chat.send_message","request_id":request_id,"payload":payload});
        if let Some(conversation_id) = conversation_id {
            envelope["conversation_id"] = Value::from(conversation_id);
        }
        ws.send(Message::Text(envelope.to_string().into()))
            .await
            .expect("send command");
        recv_ws_type(ws, "chat.error").await
    }

    let error = send_and_error(
        &mut ws,
        "err-empty",
        Some(CONVERSATION_ID),
        json!({"body":"   "}),
    )
    .await;
    assert_eq!(error["payload"]["code"], "validation_error");
    assert_eq!(error["payload"]["detail"], "Message body is required");

    let error = send_and_error(&mut ws, "err-no-conv", None, json!({"body":"x"})).await;
    assert_eq!(error["payload"]["code"], "validation_error");
    assert_eq!(error["payload"]["detail"], "conversation_id is required");

    let error = send_and_error(
        &mut ws,
        "err-missing-conv",
        Some("conv-rust-send-missing"),
        json!({"body":"x"}),
    )
    .await;
    assert_eq!(error["payload"]["code"], "command_failed");
    assert_eq!(error["payload"]["detail"], "Command failed");

    let error = send_and_error(
        &mut ws,
        "err-long-client-id",
        Some(CONVERSATION_ID),
        json!({"body":"x","client_message_id":"x".repeat(129)}),
    )
    .await;
    assert_eq!(error["payload"]["code"], "validation_error");
    assert_eq!(error["payload"]["detail"], "client_message_id is too long");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_http_and_ws_sends_publish_created_in_conversation_seq_order_on_peer_sockets() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;

    let mut config = (*AppState::test_state().config).clone();
    config.write_send_permits = 4;
    config.max_connections_per_user = 4;
    let state = AppState::new(config, Some(store.clone()));
    let listener = tokio::net::TcpListener::bind(std::net::SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("bind test server");
    let addr = listener.local_addr().expect("server addr");
    tokio::spawn({
        let state = state.clone();
        async move {
            axum::serve(listener, app(state))
                .await
                .expect("test server");
        }
    });

    let mut sender_ws_a = connect_test_ws(addr, USER_ID).await;
    let mut sender_ws_b = connect_test_ws(addr, USER_ID).await;
    let mut peer_ws_a = connect_test_ws(addr, PEER_ID).await;
    let mut peer_ws_b = connect_test_ws(addr, PEER_ID).await;
    subscribe_test_conversation(&mut peer_ws_a, "ordered-sub-a").await;
    subscribe_test_conversation(&mut peer_ws_b, "ordered-sub-b").await;

    let path = format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages");
    let ((first_status, first_response), (second_status, second_response)) = tokio::join!(
        post_json_state(
            &state,
            &path,
            json!({"body":"ordered http one","client_message_id":"ordered-http-1"})
        ),
        post_json_state(
            &state,
            &path,
            json!({"body":"ordered http two","client_message_id":"ordered-http-2"})
        ),
    );
    assert_eq!(first_status, StatusCode::OK, "response: {first_response}");
    assert_eq!(second_status, StatusCode::OK, "response: {second_response}");
    let mut http_seqs = [
        first_response["conversation_seq"]
            .as_i64()
            .expect("first http seq"),
        second_response["conversation_seq"]
            .as_i64()
            .expect("second http seq"),
    ];
    http_seqs.sort_unstable();
    assert_eq!(http_seqs, [1, 2]);
    assert_created_order_on_peer_sockets(&mut peer_ws_a, &mut peer_ws_b, &[1, 2]).await;

    send_ws_text_message(&mut sender_ws_a, "ordered-ws-1", "ordered ws one").await;
    send_ws_text_message(&mut sender_ws_b, "ordered-ws-2", "ordered ws two").await;
    let (first_ack, second_ack) = tokio::join!(
        recv_ws_type(&mut sender_ws_a, "chat.command.ok"),
        recv_ws_type(&mut sender_ws_b, "chat.command.ok"),
    );
    let mut ws_seqs = [
        first_ack["payload"]["seq"].as_i64().expect("first ws seq"),
        second_ack["payload"]["seq"]
            .as_i64()
            .expect("second ws seq"),
    ];
    ws_seqs.sort_unstable();
    assert_eq!(ws_seqs, [3, 4]);
    assert_created_order_on_peer_sockets(&mut peer_ws_a, &mut peer_ws_b, &[3, 4]).await;

    send_ws_text_message(&mut sender_ws_a, "ordered-mixed-ws", "ordered mixed ws").await;
    let (mixed_ack, (mixed_status, mixed_response)) = tokio::join!(
        recv_ws_type(&mut sender_ws_a, "chat.command.ok"),
        post_json_state(
            &state,
            &path,
            json!({"body":"ordered mixed http","client_message_id":"ordered-mixed-http"})
        ),
    );
    assert_eq!(mixed_status, StatusCode::OK, "response: {mixed_response}");
    let mut mixed_seqs = [
        mixed_ack["payload"]["seq"].as_i64().expect("mixed ws seq"),
        mixed_response["conversation_seq"]
            .as_i64()
            .expect("mixed http seq"),
    ];
    mixed_seqs.sort_unstable();
    assert_eq!(mixed_seqs, [5, 6]);
    assert_created_order_on_peer_sockets(&mut peer_ws_a, &mut peer_ws_b, &[5, 6]).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_delete_direct_message_is_idempotent_tombstone() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    let state = state_with_store(store.clone());
    let (send_status, sent) = post_json_state(
        &state,
        &format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages"),
        json!({"body":"delete me","body_format":"plain","kind":"text","client_message_id":"delete-direct-1"}),
    )
    .await;
    assert_eq!(send_status, StatusCode::OK, "send response: {sent}");
    let message_id = sent["id"].as_str().expect("message id").to_string();
    sqlx::query(
        "INSERT INTO chat.chat_message_reads (conversation_id,user_id,message_id,read_at) VALUES ($1,$2,$3,now())",
    )
    .bind(CONVERSATION_ID)
    .bind(PEER_ID)
    .bind(&message_id)
    .execute(&pool)
    .await
    .expect("mark peer read before delete");
    let path = format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages/{message_id}");

    let (forbidden_status, forbidden_body) = delete_json_state_as(&state, &path, PEER_ID).await;
    assert_eq!(
        forbidden_status,
        StatusCode::FORBIDDEN,
        "peer delete response: {forbidden_body}"
    );
    let still_live: bool =
        sqlx::query_scalar("SELECT NOT is_deleted FROM chat.chat_messages WHERE id=$1")
            .bind(&message_id)
            .fetch_one(&pool)
            .await
            .expect("read live state after forbidden delete");
    assert!(still_live);

    let (status, body) = delete_json_state_as(&state, &path, USER_ID).await;
    assert_eq!(status, StatusCode::OK, "delete response: {body}");
    assert_eq!(body["id"], message_id);
    assert_eq!(body["body"], "Сообщение удалено");
    assert_eq!(body["is_deleted"], true);
    assert_eq!(body["deleted_by_user_id"], USER_ID);
    assert_eq!(body["deleted_reason"], "self");
    assert!(body["deleted_at"].is_string());
    assert_eq!(body["attachments"], json!([]));
    assert_eq!(body["delivery_status"], "read");
    assert_eq!(body["read_by_count"], 1);

    let (history_status, history) = get_json_state(
        &state,
        &format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages?limit=10"),
    )
    .await;
    assert_eq!(
        history_status,
        StatusCode::OK,
        "history response: {history}"
    );
    let history_item = history["items"]
        .as_array()
        .expect("history items")
        .iter()
        .find(|item| item["id"] == message_id)
        .expect("deleted message in history");
    for key in [
        "id",
        "conversation_id",
        "conversation_kind",
        "conversation_seq",
        "kind",
        "body_format",
        "client_message_id",
        "sender",
        "body",
        "created_at",
        "edited_at",
        "is_deleted",
        "deleted_at",
        "deleted_by_user_id",
        "deleted_reason",
        "is_own",
        "delivery_status",
        "read_by_count",
        "reply_preview",
        "forward_preview",
        "task_preview",
        "poll",
        "attachments",
        "action_card",
        "reactions",
    ] {
        assert_eq!(
            body[key], history_item[key],
            "narrow delete snapshot diverged from full history serialization for {key}"
        );
    }

    let (stored_body, is_deleted): (String, bool) =
        sqlx::query_as("SELECT body,is_deleted FROM chat.chat_messages WHERE id=$1")
            .bind(&message_id)
            .fetch_one(&pool)
            .await
            .expect("read deleted row");
    assert_eq!(stored_body, "delete me");
    assert!(is_deleted);

    let deleted_at_before: chrono::DateTime<chrono::Utc> =
        sqlx::query_scalar("SELECT deleted_at FROM chat.chat_messages WHERE id=$1")
            .bind(&message_id)
            .fetch_one(&pool)
            .await
            .expect("read first tombstone timestamp");
    let (repeat_status, repeat_body) = delete_json_state_as(&state, &path, USER_ID).await;
    assert_eq!(
        repeat_status,
        StatusCode::OK,
        "repeat response: {repeat_body}"
    );
    let deleted_at_after: chrono::DateTime<chrono::Utc> =
        sqlx::query_scalar("SELECT deleted_at FROM chat.chat_messages WHERE id=$1")
            .bind(&message_id)
            .fetch_one(&pool)
            .await
            .expect("read repeated tombstone timestamp");
    assert_eq!(deleted_at_after, deleted_at_before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_delete_group_message_unpins_recounts_mentions_and_orders_system_created() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    sqlx::query("UPDATE chat.chat_conversations SET kind='group' WHERE id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("make fixture group");
    sqlx::query("UPDATE chat.chat_members SET member_role='moderator' WHERE conversation_id=$1 AND user_id=$2")
        .bind(CONVERSATION_ID)
        .bind(PEER_ID)
        .execute(&pool)
        .await
        .expect("make peer moderator");
    let state = state_with_store(store.clone());
    let (send_status, sent) = post_json_state(
        &state,
        &format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages"),
        json!({"body":"group delete base","body_format":"plain","kind":"text","client_message_id":"delete-group-1"}),
    )
    .await;
    assert_eq!(send_status, StatusCode::OK, "send response: {sent}");
    let message_id = sent["id"].as_str().expect("message id").to_string();
    let original_seq = sent["conversation_seq"].as_i64().expect("original seq");
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let done: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM chat.chat_event_outbox WHERE message_id=$1 AND event_type='chat.message.delivery_state' AND status='delivered')")
                .bind(&message_id).fetch_one(&pool).await.expect("check initial delivery");
            if done { break; }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }).await.expect("initial delivery did not settle");

    sqlx::query(
        "INSERT INTO chat.chat_message_mentions (message_id,conversation_id,user_id,created_at) VALUES ($1,$2,$3,now())",
    )
    .bind(&message_id)
    .bind(CONVERSATION_ID)
    .bind(PEER_ID)
    .execute(&pool)
    .await
    .expect("seed mention");
    let seeded = sqlx::query(
        "UPDATE chat.chat_conversation_user_state SET unread_mention_count=1 WHERE conversation_id=$1 AND user_id=$2",
    )
    .bind(CONVERSATION_ID)
    .bind(PEER_ID)
    .execute(&pool)
    .await
    .expect("seed mention state");
    assert_eq!(seeded.rows_affected(), 1);
    sqlx::query(
        "INSERT INTO chat.chat_message_pins (conversation_id,message_id,pinned_by_user_id,pinned_at) VALUES ($1,$2,$3,now())",
    )
    .bind(CONVERSATION_ID)
    .bind(&message_id)
    .bind(USER_ID)
    .execute(&pool)
    .await
    .expect("seed pin");
    sqlx::query("UPDATE chat.chat_conversations SET pinned_message_id=$2,pinned_at=now(),pinned_by_user_id=$3 WHERE id=$1")
        .bind(CONVERSATION_ID)
        .bind(&message_id)
        .bind(USER_ID)
        .execute(&pool)
        .await
        .expect("seed pin mirror");

    let listener = tokio::net::TcpListener::bind(std::net::SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("bind test server");
    let addr = listener.local_addr().expect("server addr");
    let server_state = state.clone();
    tokio::spawn(async move {
        axum::serve(listener, app(server_state))
            .await
            .expect("test server");
    });
    let mut user_ws = connect_test_ws(addr, USER_ID).await;
    subscribe_test_conversation(&mut user_ws, "delete-sub").await;
    let mut actor_ws = connect_test_ws(addr, PEER_ID).await;
    subscribe_test_conversation(&mut actor_ws, "delete-actor-sub").await;

    sqlx::query("UPDATE chat.chat_conversations SET task_id='task-rust-delete-1' WHERE id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("attach delete conversation to task");
    let path = format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages/{message_id}");
    let (status, body) = delete_json_state_as(&state, &path, PEER_ID).await;
    assert_eq!(status, StatusCode::OK, "delete response: {body}");
    assert_eq!(body["is_deleted"], true);
    assert_eq!(body["deleted_by_user_id"], PEER_ID);
    assert_eq!(body["deleted_reason"], "moderated");

    let frames = recv_ws_until_types(
        &mut user_ws,
        &["chat.message.deleted", "chat.message.created"],
    )
    .await;
    let delete_index = frames
        .iter()
        .position(|frame| frame["type"] == "chat.message.deleted")
        .expect("delete frame index");
    assert_eq!(
        frames[delete_index]["payload"]["task_id"],
        "task-rust-delete-1"
    );
    let created_index = frames
        .iter()
        .position(|frame| frame["type"] == "chat.message.created")
        .expect("created frame index");
    assert!(delete_index < created_index, "frames: {frames:?}");
    let created = &frames[created_index];
    assert_eq!(created["payload"]["kind"], "system");
    assert_eq!(
        created["payload"]["body"],
        "Rust Send Peer удалил(а) сообщение"
    );
    let actor_created = recv_ws_type(&mut actor_ws, "chat.message.created").await;
    assert_eq!(actor_created["payload"]["kind"], "system");
    assert_eq!(
        actor_created["payload"]["body"],
        "Rust Send Peer удалил(а) сообщение"
    );

    let system_row: Option<(String, i64)> = sqlx::query_as(
        "SELECT body,conversation_seq FROM chat.chat_messages WHERE conversation_id=$1 AND kind='system' ORDER BY conversation_seq DESC LIMIT 1",
    )
    .bind(CONVERSATION_ID)
    .fetch_optional(&pool)
    .await
    .expect("read system message");
    let (system_body, system_seq) = system_row.expect("system message exists");
    assert_eq!(system_body, "Rust Send Peer удалил(а) сообщение");
    assert!(system_seq > original_seq);

    let pin_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM chat.chat_message_pins WHERE conversation_id=$1 AND message_id=$2",
    )
    .bind(CONVERSATION_ID)
    .bind(&message_id)
    .fetch_one(&pool)
    .await
    .expect("count pins");
    assert_eq!(pin_count, 0);
    let pinned_mirror: Option<String> =
        sqlx::query_scalar("SELECT pinned_message_id FROM chat.chat_conversations WHERE id=$1")
            .bind(CONVERSATION_ID)
            .fetch_one(&pool)
            .await
            .expect("read pin mirror");
    assert_eq!(pinned_mirror, None);

    let mention_count: i32 = sqlx::query_scalar(
        "SELECT unread_mention_count FROM chat.chat_conversation_user_state WHERE conversation_id=$1 AND user_id=$2",
    )
    .bind(CONVERSATION_ID)
    .bind(PEER_ID)
    .fetch_one(&pool)
    .await
    .expect("read mention count");
    assert_eq!(mention_count, 0);
    let original_sender_unread: i32 = sqlx::query_scalar(
        "SELECT unread_count FROM chat.chat_conversation_user_state WHERE conversation_id=$1 AND user_id=$2",
    )
    .bind(CONVERSATION_ID)
    .bind(USER_ID)
    .fetch_one(&pool)
    .await
    .expect("read recipient unread count");
    assert_eq!(original_sender_unread, 1);

    let system_count_before: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM chat.chat_messages WHERE conversation_id=$1 AND kind='system'",
    )
    .bind(CONVERSATION_ID)
    .fetch_one(&pool)
    .await
    .expect("count system messages");
    let (repeat_status, repeat_body) = delete_json_state_as(&state, &path, PEER_ID).await;
    assert_eq!(
        repeat_status,
        StatusCode::OK,
        "repeat response: {repeat_body}"
    );
    let system_count_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM chat.chat_messages WHERE conversation_id=$1 AND kind='system'",
    )
    .bind(CONVERSATION_ID)
    .fetch_one(&pool)
    .await
    .expect("recount system messages");
    assert_eq!(system_count_after, system_count_before);

    let system_message_id: String = sqlx::query_scalar(
        "SELECT id FROM chat.chat_messages WHERE conversation_id=$1 AND kind='system' ORDER BY conversation_seq DESC LIMIT 1",
    )
    .bind(CONVERSATION_ID)
    .fetch_one(&pool)
    .await
    .expect("read system message id");
    let system_path =
        format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages/{system_message_id}");
    let (system_status, system_body) = delete_json_state_as(&state, &system_path, PEER_ID).await;
    assert_eq!(
        system_status,
        StatusCode::BAD_REQUEST,
        "system delete response: {system_body}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_delete_preserves_live_legacy_only_pin_when_table_pin_is_deleted() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    let state = state_with_store(store.clone());
    let mut message_ids = Vec::new();
    for client_id in ["pin-table-delete", "pin-legacy-live"] {
        let (status, sent) = post_json_state(
            &state,
            &format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages"),
            json!({"body":client_id,"body_format":"plain","kind":"text","client_message_id":client_id}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "send response: {sent}");
        message_ids.push(sent["id"].as_str().expect("message id").to_string());
    }
    let table_pin_id = &message_ids[0];
    let legacy_pin_id = &message_ids[1];
    sqlx::query(
        "INSERT INTO chat.chat_message_pins (conversation_id,message_id,pinned_by_user_id,pinned_at) VALUES ($1,$2,$3,now())",
    )
    .bind(CONVERSATION_ID)
    .bind(table_pin_id)
    .bind(USER_ID)
    .execute(&pool)
    .await
    .expect("seed table pin");
    sqlx::query("UPDATE chat.chat_conversations SET pinned_message_id=$2,pinned_at=now(),pinned_by_user_id=$3 WHERE id=$1")
        .bind(CONVERSATION_ID)
        .bind(legacy_pin_id)
        .bind(USER_ID)
        .execute(&pool)
        .await
        .expect("seed legacy-only mirror pin");

    let path = format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages/{table_pin_id}");
    let (status, body) = delete_json_state_as(&state, &path, USER_ID).await;
    assert_eq!(status, StatusCode::OK, "delete response: {body}");
    let mirror: Option<String> =
        sqlx::query_scalar("SELECT pinned_message_id FROM chat.chat_conversations WHERE id=$1")
            .bind(CONVERSATION_ID)
            .fetch_one(&pool)
            .await
            .expect("read pin mirror");
    assert_eq!(mirror.as_deref(), Some(legacy_pin_id.as_str()));
}
