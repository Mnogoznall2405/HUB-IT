#![forbid(unsafe_code)]

use chatd_core::config::Environment;
use chatd_core::domain::UserId;
use chatd_realtime::OutboundPop;
use chatd_server::spawn_delivery_state_worker;
use chatd_store::{ChatStore, SendMessageInput};
use chatd_transport::AppState;
use serde_json::json;
use tokio::time::{timeout, Duration};

const CONVERSATION_ID: &str = "conv-rust-delivery-worker";
const SENDER_ID: i64 = 960_011;
const RECIPIENT_ID: i64 = 960_012;
static FIXTURE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn fixture() -> Option<(ChatStore, sqlx::PgPool)> {
    let url = std::env::var("CHAT_RUST_TEST_DATABASE_URL").ok()?;
    if !url.contains("hubit_chat_rust_test") {
        panic!("delivery worker test refuses non-isolated database URL");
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
        "DELETE FROM chat.chat_event_outbox WHERE conversation_id='conv-rust-delivery-worker'",
        "DELETE FROM chat.chat_conversation_user_state WHERE conversation_id='conv-rust-delivery-worker'",
        "DELETE FROM chat.chat_members WHERE conversation_id='conv-rust-delivery-worker'",
        "DELETE FROM chat.chat_messages WHERE conversation_id='conv-rust-delivery-worker'",
        "DELETE FROM chat.chat_conversations WHERE id='conv-rust-delivery-worker'",
        "DELETE FROM app.users WHERE id IN (960011,960012)",
    ] {
        sqlx::query(query)
            .execute(pool)
            .await
            .expect("cleanup delivery worker fixture");
    }
    for (id, username, full_name) in [
        (SENDER_ID, "rust-worker-sender", "Rust Worker Sender"),
        (
            RECIPIENT_ID,
            "rust-worker-recipient",
            "Rust Worker Recipient",
        ),
    ] {
        sqlx::query(
            "INSERT INTO app.users (id,username,email,full_name,is_active,role,use_custom_permissions,custom_permissions_json,auth_source,mailbox_password_enc,password_hash,password_salt,created_at,updated_at,totp_secret_enc,is_2fa_enabled) \
             VALUES ($1,$2,$3,$4,true,'viewer',false,'[]','local','','','',now(),now(),'',false)",
        )
        .bind(id as i32)
        .bind(username)
        .bind(format!("{username}@example.test"))
        .bind(full_name)
        .execute(pool)
        .await
        .expect("seed delivery worker user");
    }
    sqlx::query(
        "INSERT INTO chat.chat_conversations (id,kind,title,created_by_user_id,created_at,updated_at,last_message_id,last_message_at,is_archived,last_message_seq) \
         VALUES ($1,'direct',NULL,$2,now(),now(),NULL,NULL,false,0)",
    )
    .bind(CONVERSATION_ID)
    .bind(SENDER_ID as i32)
    .execute(pool)
    .await
    .expect("seed delivery worker conversation");
    for user_id in [SENDER_ID as i32, RECIPIENT_ID as i32] {
        sqlx::query(
            "INSERT INTO chat.chat_members (conversation_id,user_id,member_role,joined_at,left_at) VALUES ($1,$2,'member',now(),NULL)",
        )
        .bind(CONVERSATION_ID)
        .bind(user_id)
        .execute(pool)
        .await
        .expect("seed delivery worker member");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn due_delivery_worker_publishes_unread_summary_to_inbox_subscriber() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    store
        .send_message(SendMessageInput {
            user_id: SENDER_ID,
            conversation_id: CONVERSATION_ID.to_string(),
            body: "worker recovery path".to_string(),
            body_format: "plain".to_string(),
            kind: "text".to_string(),
            client_message_id: Some("client-delivery-worker-1".to_string()),
            reply_to_message_id: None,
        })
        .await
        .expect("seed queued delivery outbox message");

    let mut state = AppState::test_state();
    state.store = Some(store);
    let registration = state
        .connections
        .register(UserId(RECIPIENT_ID), "delivery-worker-inbox")
        .expect("register recipient inbox socket");
    assert!(state
        .connections
        .set_inbox_subscribed(&registration.handle, true));
    let worker =
        spawn_delivery_state_worker(&state, Duration::from_millis(20), Duration::from_secs(3600))
            .expect("worker requires store");

    let first = timeout(Duration::from_secs(3), registration.outbound_reader.pop())
        .await
        .expect("worker conversation update timed out");
    let second = timeout(Duration::from_secs(3), registration.outbound_reader.pop())
        .await
        .expect("worker unread summary timed out");
    worker.abort();
    let OutboundPop::Event(conversation_event) = first else {
        panic!("worker published close instead of conversation update")
    };
    let OutboundPop::Event(summary_event) = second else {
        panic!("worker published close instead of unread summary")
    };
    assert_eq!(conversation_event.event_type, "chat.conversation.updated");
    assert_eq!(
        conversation_event.conversation_id.as_deref(),
        Some(CONVERSATION_ID)
    );
    assert_eq!(
        conversation_event.payload["reason"],
        json!("message_created")
    );
    assert_eq!(
        conversation_event.payload["conversation"]["id"],
        json!(CONVERSATION_ID)
    );
    assert_eq!(
        conversation_event.payload["conversation"]["unread_count"],
        json!(1)
    );
    assert_eq!(summary_event.event_type, "chat.unread.summary");
    assert_eq!(
        summary_event.conversation_id.as_deref(),
        Some(CONVERSATION_ID)
    );
    assert_eq!(summary_event.payload["messages_unread_total"], json!(1));
    assert_eq!(summary_event.payload["conversations_unread"], json!(1));
    assert_eq!(summary_event.payload["mentions_unread_total"], json!(0));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn production_outbox_worker_is_disabled_without_explicit_ownership_flag() {
    let Some((store, _pool)) = fixture().await else {
        return;
    };
    let base = AppState::test_state();
    let mut config = (*base.config).clone();
    config.environment = Environment::Production;
    config.outbox_worker_enabled = false;
    let state = AppState::new(config, Some(store));
    assert!(spawn_delivery_state_worker(
        &state,
        Duration::from_millis(20),
        Duration::from_secs(3600)
    )
    .is_none());

    let mut enabled_config = (*base.config).clone();
    enabled_config.environment = Environment::Production;
    enabled_config.outbox_worker_enabled = true;
    let enabled_state = AppState::new(enabled_config, state.store.clone());
    let worker = spawn_delivery_state_worker(
        &enabled_state,
        Duration::from_secs(3600),
        Duration::from_secs(3600),
    );
    assert!(worker.is_some());
    if let Some(worker) = worker {
        worker.abort();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn due_delivery_worker_coalesces_burst_metadata_before_completion() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    let first_sent = store
        .send_message(SendMessageInput {
            user_id: SENDER_ID,
            conversation_id: CONVERSATION_ID.to_string(),
            body: "burst one".to_string(),
            body_format: "plain".to_string(),
            kind: "text".to_string(),
            client_message_id: Some("client-delivery-burst-1".to_string()),
            reply_to_message_id: None,
        })
        .await
        .expect("seed first burst message");
    let second_sent = store
        .send_message(SendMessageInput {
            user_id: SENDER_ID,
            conversation_id: CONVERSATION_ID.to_string(),
            body: "burst two".to_string(),
            body_format: "plain".to_string(),
            kind: "text".to_string(),
            client_message_id: Some("client-delivery-burst-2".to_string()),
            reply_to_message_id: None,
        })
        .await
        .expect("seed second burst message");

    let mut state = AppState::test_state();
    state.store = Some(store);
    let registration = state
        .connections
        .register(UserId(RECIPIENT_ID), "delivery-worker-burst-inbox")
        .expect("register recipient inbox socket");
    assert!(state
        .connections
        .set_inbox_subscribed(&registration.handle, true));
    let worker =
        spawn_delivery_state_worker(&state, Duration::from_millis(20), Duration::from_secs(3600))
            .expect("worker requires store");

    let first = timeout(Duration::from_secs(3), registration.outbound_reader.pop())
        .await
        .expect("coalesced conversation update timed out");
    let second = timeout(Duration::from_secs(3), registration.outbound_reader.pop())
        .await
        .expect("coalesced unread summary timed out");
    worker.abort();
    let OutboundPop::Event(conversation_event) = first else {
        panic!("worker published close instead of conversation update")
    };
    let OutboundPop::Event(summary_event) = second else {
        panic!("worker published close instead of unread summary")
    };
    assert_eq!(conversation_event.event_type, "chat.conversation.updated");
    assert_eq!(
        conversation_event.payload["conversation"]["unread_count"],
        json!(2)
    );
    assert_eq!(
        conversation_event.payload["conversation"]["last_message_seq"],
        json!(2)
    );
    assert_eq!(
        conversation_event.payload["conversation"]["last_message_id"],
        json!(second_sent.message_id)
    );
    assert_eq!(summary_event.event_type, "chat.unread.summary");
    assert_eq!(summary_event.payload["messages_unread_total"], json!(2));

    let message_ids = vec![first_sent.message_id, second_sent.message_id];
    let mut statuses = Vec::new();
    for _ in 0..100 {
        statuses = sqlx::query_scalar::<_, String>(
            "SELECT status FROM chat.chat_event_outbox WHERE message_id = ANY($1) ORDER BY message_id",
        )
        .bind(&message_ids)
        .fetch_all(&pool)
        .await
        .expect("load burst outbox statuses");
        if statuses.iter().all(|status| status == "delivered") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        statuses,
        vec!["delivered".to_string(), "delivered".to_string()]
    );
}
