#![forbid(unsafe_code)]

use std::net::SocketAddr;

use chatd_core::config::{ChatdConfig, Environment};
use chatd_store::ChatStore;
use chatd_transport::{app, AppState};
use futures_util::{SinkExt, StreamExt};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

const USER_ID: i32 = 920_001;
const RATE_USER_ID: i32 = 920_002;
const SESSION_ID: &str = "sess-rust-ws-contract";
const CONVERSATION_ID: &str = "conv-rust-ws-contract";
const SECRET: &str = "rust-ws-contract-secret";

type TestWs = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[derive(Serialize)]
struct Claims {
    sub: String,
    user_id: i64,
    role: String,
    session_id: String,
    jti: String,
    token_type: String,
    exp: usize,
}

fn now_unix() -> usize {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock after epoch")
        .as_secs() as usize
}

fn access_token(exp: usize) -> String {
    encode(
        &Header::new(Algorithm::HS256),
        &Claims {
            sub: "rust-ws-contract".into(),
            user_id: i64::from(USER_ID),
            role: "viewer".into(),
            session_id: SESSION_ID.into(),
            jti: format!("rust-ws-contract-{exp}"),
            token_type: "access".into(),
            exp,
        },
        &EncodingKey::from_secret(SECRET.as_bytes()),
    )
    .expect("test token signed")
}

fn config() -> ChatdConfig {
    ChatdConfig {
        environment: Environment::Test,
        bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
        database_url: None,
        database_max_connections: 2,
        jwt_secret_keys: vec![SECRET.into()],
        auth_cookie_name: "itinvent_access_token".into(),
        auth_internal_cidrs: vec!["10.0.0.0/8".into()],
        dev_auth_enabled: true,
        single_node_write_enabled: false,
        write_lane_mutex_enabled: true,
        outbox_worker_enabled: true,
        write_send_permits: 1,
        write_send_acquire_timeout_ms: 2_000,
        max_connections_per_user: 4,
        max_total_connections: 64,
        outbound_queue_capacity: 16,
        ws_durable_dedupe_size: 32,
        ws_ticket_ttl_seconds: 300,
        ws_auth_grace_seconds: 1,
        ws_auth_proof_window_seconds: 900,
        ws_session_revalidate_seconds: 1,
        ws_commands_per_second: 20,
        ws_command_burst: 40,
        ws_rate_limit_max_violations: 3,
    }
}

async fn fixture() -> Option<(ChatStore, sqlx::PgPool)> {
    let url = std::env::var("CHAT_RUST_TEST_DATABASE_URL").ok()?;
    if !url.contains("hubit_chat_rust_test") {
        panic!("ws contract test refuses non-isolated database URL");
    }
    let store = ChatStore::connect(&url, 2)
        .await
        .expect("isolated test database must satisfy write schema contract");
    let pool = sqlx::PgPool::connect(&url)
        .await
        .expect("isolated test database must be reachable");
    Some((store, pool))
}

async fn cleanup(pool: &sqlx::PgPool) {
    for query in [
        "DELETE FROM chat.chat_members WHERE conversation_id='conv-rust-ws-contract'",
        "DELETE FROM chat.chat_conversation_user_state WHERE conversation_id='conv-rust-ws-contract'",
        "DELETE FROM chat.chat_conversations WHERE id='conv-rust-ws-contract'",
        "DELETE FROM app.sessions WHERE session_id='sess-rust-ws-contract'",
        "DELETE FROM app.users WHERE id IN (920001,920002)",
    ] {
        sqlx::query(query)
            .execute(pool)
            .await
            .expect("cleanup ws fixture");
    }
}

async fn seed(pool: &sqlx::PgPool) {
    cleanup(pool).await;
    for (id, username) in [
        (USER_ID, "rust-ws-contract"),
        (RATE_USER_ID, "rust-ws-rate"),
    ] {
        sqlx::query(
            "INSERT INTO app.users (id,username,email,full_name,is_active,role,use_custom_permissions,custom_permissions_json,auth_source,mailbox_password_enc,password_hash,password_salt,created_at,updated_at,totp_secret_enc,is_2fa_enabled) \
             VALUES ($1,$2,$3,$4,true,'viewer',false,'[]','local','','','',now(),now(),'',false)",
        )
        .bind(id)
        .bind(username)
        .bind(format!("{username}@example.test"))
        .bind(username)
        .execute(pool)
        .await
        .expect("seed ws user");
    }
    sqlx::query(
        "INSERT INTO app.sessions (session_id,user_id,username,role,ip_address,user_agent,created_at,last_seen_at,expires_at,idle_expires_at,is_active,status,login_network_zone) \
         VALUES ($1,$2,'rust-ws-contract','viewer','127.0.0.1','rust-test',now(),now(),now()+interval '7 days',now()+interval '30 minutes',true,'active','external')",
    )
    .bind(SESSION_ID)
    .bind(USER_ID)
    .execute(pool)
    .await
    .expect("seed ws session");
    sqlx::query(
        "INSERT INTO chat.chat_conversations (id,kind,title,created_by_user_id,created_at,updated_at,last_message_id,last_message_at,is_archived,last_message_seq) \
         VALUES ($1,'group','WS contract',$2,now(),now(),NULL,NULL,false,0)",
    )
    .bind(CONVERSATION_ID)
    .bind(USER_ID)
    .execute(pool)
    .await
    .expect("seed ws conversation");
    sqlx::query(
        "INSERT INTO chat.chat_members (conversation_id,user_id,member_role,joined_at,left_at) \
         VALUES ($1,$2,'member',now(),NULL)",
    )
    .bind(CONVERSATION_ID)
    .bind(USER_ID)
    .execute(pool)
    .await
    .expect("seed ws membership");
}

async fn spawn_server(config: ChatdConfig, store: ChatStore) -> SocketAddr {
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("bind test server");
    let addr = listener.local_addr().expect("test server addr");
    tokio::spawn(async move {
        axum::serve(listener, app(AppState::new(config, Some(store))))
            .await
            .expect("test server failed");
    });
    addr
}

fn ws_request(
    addr: SocketAddr,
    bearer: Option<&str>,
    dev_user: Option<i32>,
) -> tokio_tungstenite::tungstenite::http::Request<()> {
    let url = format!("ws://{addr}/api/v1/chat/ws");
    let mut request = url.into_client_request().expect("ws request");
    if let Some(token) = bearer {
        request.headers_mut().insert(
            "authorization",
            HeaderValue::from_str(&format!("Bearer {token}")).expect("authorization header"),
        );
    }
    if let Some(user_id) = dev_user {
        request.headers_mut().insert(
            "x-chat-user-id",
            HeaderValue::from_str(&user_id.to_string()).expect("dev user header"),
        );
    }
    request
}

async fn connect_ws(
    addr: SocketAddr,
    bearer: Option<&str>,
    dev_user: Option<i32>,
) -> Result<TestWs, tokio_tungstenite::tungstenite::Error> {
    connect_async(ws_request(addr, bearer, dev_user))
        .await
        .map(|(socket, _)| socket)
}

async fn recv_json(ws: &mut TestWs) -> Value {
    let message = tokio::time::timeout(std::time::Duration::from_secs(4), ws.next())
        .await
        .expect("websocket frame timeout")
        .expect("websocket stream ended")
        .expect("websocket frame valid");
    match message {
        Message::Text(text) => serde_json::from_str(text.as_str()).expect("json frame"),
        other => panic!("expected text frame, got {other:?}"),
    }
}

async fn send_command(ws: &mut TestWs, command_type: &str, request_id: &str, payload: Value) {
    ws.send(Message::Text(
        json!({"type": command_type, "request_id": request_id, "payload": payload})
            .to_string()
            .into(),
    ))
    .await
    .expect("send websocket command");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn websocket_contract_live() {
    let Some((store, pool)) = fixture().await else {
        return;
    };
    seed(&pool).await;

    let mut main_config = config();
    main_config.ws_commands_per_second = 20;
    main_config.ws_command_burst = 40;
    let addr = spawn_server(main_config, store.clone()).await;

    let unauthorized = connect_ws(addr, None, None).await;
    assert!(
        unauthorized.is_err(),
        "unauthenticated websocket must be rejected"
    );
    let query_only = connect_async(
        format!("ws://{addr}/api/v1/chat/ws?token=fake")
            .into_client_request()
            .expect("query request"),
    )
    .await;
    assert!(
        query_only.is_err(),
        "query tokens must not authenticate websocket"
    );

    let token = access_token(now_unix() + 300);
    let mut ws = connect_ws(addr, Some(&token), None)
        .await
        .expect("authenticated websocket connects");
    assert_eq!(
        recv_json(&mut ws).await.get("type").and_then(Value::as_str),
        Some("chat.connected")
    );
    assert_eq!(
        recv_json(&mut ws).await.get("type").and_then(Value::as_str),
        Some("chat.snapshot")
    );

    send_command(&mut ws, "chat.ping", "ping-1", json!({})).await;
    let pong = recv_json(&mut ws).await;
    assert_eq!(pong.get("type").and_then(Value::as_str), Some("chat.pong"));
    assert_eq!(
        pong.get("request_id").and_then(Value::as_str),
        Some("ping-1")
    );

    let mut subscribe = json!({"type":"chat.subscribe_conversation","request_id":"sub-ok","conversation_id":CONVERSATION_ID,"payload":{}});
    ws.send(Message::Text(subscribe.to_string().into()))
        .await
        .expect("send subscribe");
    let reply = recv_json(&mut ws).await;
    assert_eq!(
        reply.get("type").and_then(Value::as_str),
        Some("chat.command.ok")
    );
    assert_eq!(
        reply.get("conversation_id").and_then(Value::as_str),
        Some(CONVERSATION_ID)
    );

    subscribe = json!({"type":"chat.subscribe_conversation","request_id":"sub-denied","conversation_id":"missing-room","payload":{}});
    ws.send(Message::Text(subscribe.to_string().into()))
        .await
        .expect("send denied subscribe");
    let reply = recv_json(&mut ws).await;
    assert_eq!(
        reply.get("type").and_then(Value::as_str),
        Some("chat.error")
    );
    assert_eq!(
        reply.pointer("/payload/code").and_then(Value::as_str),
        Some("forbidden")
    );

    let validator = chatd_auth::AccessTokenValidator::new(vec![SECRET.into()]).expect("validator");
    let ticket = validator
        .issue_ws_ticket(
            i64::from(USER_ID),
            "rust-ws-contract",
            Some(SESSION_ID),
            300,
        )
        .expect("ws ticket issued");
    send_command(
        &mut ws,
        "chat.auth",
        "auth-ticket",
        json!({"ws_ticket": ticket}),
    )
    .await;
    let reply = recv_json(&mut ws).await;
    assert_eq!(
        reply.get("type").and_then(Value::as_str),
        Some("chat.auth.ok")
    );
    send_command(
        &mut ws,
        "chat.auth",
        "auth-bad",
        json!({"ws_ticket": "bad"}),
    )
    .await;
    let reply = recv_json(&mut ws).await;
    assert_eq!(
        reply.get("type").and_then(Value::as_str),
        Some("chat.auth.rejected")
    );
    ws.close(None).await.expect("close main websocket");

    let mut rate_config = config();
    rate_config.ws_commands_per_second = 1;
    rate_config.ws_command_burst = 3;
    let rate_addr = spawn_server(rate_config, store.clone()).await;
    let mut rate_ws = connect_ws(rate_addr, None, Some(RATE_USER_ID))
        .await
        .expect("rate-test websocket connects");
    let _ = recv_json(&mut rate_ws).await;
    let _ = recv_json(&mut rate_ws).await;
    for index in 0..6 {
        send_command(&mut rate_ws, "chat.ping", &format!("rl-{index}"), json!({})).await;
    }
    let mut frames = Vec::new();
    let mut rate_close = None;
    while rate_close.is_none() {
        match tokio::time::timeout(std::time::Duration::from_secs(4), rate_ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                frames.push(serde_json::from_str::<Value>(text.as_str()).expect("rate json"));
            }
            Ok(Some(Ok(Message::Close(frame)))) => {
                rate_close = frame.map(|frame| u16::from(frame.code));
            }
            Ok(Some(Ok(_))) => {}
            other => panic!("rate websocket ended without close frame: {other:?}"),
        }
    }
    assert_eq!(
        frames
            .iter()
            .filter(|frame| frame.get("type").and_then(Value::as_str) == Some("chat.pong"))
            .count(),
        3
    );
    assert_eq!(
        frames
            .iter()
            .filter(|frame| frame.get("type").and_then(Value::as_str) == Some("error"))
            .count(),
        3
    );
    assert!(frames.iter().any(
        |frame| frame.pointer("/payload/code").and_then(Value::as_str) == Some("rate_limited")
    ));
    assert_eq!(rate_close, Some(4429));

    let lease_token = access_token(now_unix() + 1);
    let mut lease_ws = connect_ws(addr, Some(&lease_token), None)
        .await
        .expect("lease websocket connects");
    let _ = recv_json(&mut lease_ws).await;
    let _ = recv_json(&mut lease_ws).await;
    let mut lease_close = None;
    let mut saw_auth_required = false;
    while lease_close.is_none() {
        match tokio::time::timeout(std::time::Duration::from_secs(8), lease_ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let frame: Value = serde_json::from_str(text.as_str()).expect("lease json");
                saw_auth_required |=
                    frame.get("type").and_then(Value::as_str) == Some("chat.auth.required");
            }
            Ok(Some(Ok(Message::Close(frame)))) => {
                lease_close = frame.map(|frame| u16::from(frame.code));
            }
            Ok(Some(Ok(_))) => {}
            other => panic!("lease websocket ended without close frame: {other:?}"),
        }
    }
    assert!(
        saw_auth_required,
        "expired lease must enter the client-visible grace window"
    );
    assert_eq!(lease_close, Some(4401));

    cleanup(&pool).await;
}
