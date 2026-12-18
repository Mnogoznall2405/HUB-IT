#![forbid(unsafe_code)]

use chatd_store::{ChatStore, SendMessageInput, StoreError};
use sqlx::Row;

const CONVERSATION_ID: &str = "conv-rust-send-core";
const GROUP_CONVERSATION_ID: &str = "conv-rust-send-group";
static FIXTURE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn fixture() -> Option<(ChatStore, sqlx::PgPool)> {
    let url = std::env::var("CHAT_RUST_TEST_DATABASE_URL").ok()?;
    if !url.contains("hubit_chat_rust_test") {
        panic!("send core test refuses non-isolated database URL");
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
        "DELETE FROM chat.chat_event_outbox WHERE conversation_id='conv-rust-send-core'",
        "DELETE FROM chat.chat_conversation_user_state WHERE conversation_id='conv-rust-send-core'",
        "DELETE FROM chat.chat_members WHERE conversation_id='conv-rust-send-core'",
        "DELETE FROM chat.chat_messages WHERE conversation_id='conv-rust-send-core'",
        "DELETE FROM chat.chat_conversations WHERE id='conv-rust-send-core'",
    ] {
        sqlx::query(query)
            .execute(pool)
            .await
            .expect("cleanup send fixture");
    }
    sqlx::query(
        "INSERT INTO chat.chat_conversations (id,kind,title,created_by_user_id,created_at,updated_at,last_message_id,last_message_at,is_archived,last_message_seq) \
         VALUES ($1,'direct',NULL,940011,now(),now(),NULL,NULL,false,0)",
    )
    .bind(CONVERSATION_ID)
    .execute(pool)
    .await
    .expect("seed send conversation");
    for user_id in [940011_i32, 940012_i32] {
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

async fn reset_group(pool: &sqlx::PgPool) {
    for query in [
        "DELETE FROM chat.chat_event_outbox WHERE conversation_id='conv-rust-send-group'",
        "DELETE FROM chat.chat_group_restrictions WHERE conversation_id='conv-rust-send-group'",
        "DELETE FROM chat.chat_group_settings WHERE conversation_id='conv-rust-send-group'",
        "DELETE FROM chat.chat_group_limits WHERE conversation_id='conv-rust-send-group'",
        "DELETE FROM chat.chat_conversation_user_state WHERE conversation_id='conv-rust-send-group'",
        "DELETE FROM chat.chat_members WHERE conversation_id='conv-rust-send-group'",
        "DELETE FROM chat.chat_messages WHERE conversation_id='conv-rust-send-group'",
        "DELETE FROM chat.chat_conversations WHERE id='conv-rust-send-group'",
    ] {
        sqlx::query(query)
            .execute(pool)
            .await
            .expect("cleanup group fixture");
    }
    sqlx::query(
        "INSERT INTO chat.chat_conversations (id,kind,title,created_by_user_id,created_at,updated_at,last_message_id,last_message_at,is_archived,last_message_seq) \
         VALUES ($1,'group','Send group',940012,now(),now(),NULL,NULL,false,0)",
    )
    .bind(GROUP_CONVERSATION_ID)
    .execute(pool)
    .await
    .expect("seed group conversation");
    for (user_id, role) in [(940011_i32, "member"), (940012_i32, "owner")] {
        sqlx::query(
            "INSERT INTO chat.chat_members (conversation_id,user_id,member_role,joined_at,left_at) VALUES ($1,$2,$3,now(),NULL)",
        )
        .bind(GROUP_CONVERSATION_ID)
        .bind(user_id)
        .bind(role)
        .execute(pool)
        .await
        .expect("seed group member");
    }
}

fn send_input(conversation_id: &str, body: &str, client_id: &str) -> SendMessageInput {
    SendMessageInput {
        user_id: 940011,
        conversation_id: conversation_id.to_string(),
        body: body.to_string(),
        body_format: "plain".to_string(),
        kind: "text".to_string(),
        client_message_id: Some(client_id.to_string()),
        reply_to_message_id: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fresh_send_commits_message_sequence_and_delivery_outbox_atomically() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;

    let sent = store
        .send_message(SendMessageInput {
            user_id: 940011,
            conversation_id: CONVERSATION_ID.to_string(),
            body: "  hello rust write  ".to_string(),
            body_format: "plain".to_string(),
            kind: "text".to_string(),
            client_message_id: Some("client-core-1".to_string()),
            reply_to_message_id: None,
        })
        .await
        .expect("fresh send succeeds");

    assert_eq!(sent.conversation_seq, 1);
    assert_eq!(sent.body, "hello rust write");
    assert!(!sent.dedup_hit);
    assert_eq!(sent.member_user_ids, vec![940011, 940012]);

    let conversation = sqlx::query(
        "SELECT last_message_id,last_message_seq FROM chat.chat_conversations WHERE id=$1",
    )
    .bind(CONVERSATION_ID)
    .fetch_one(&pool)
    .await
    .expect("conversation row");
    assert_eq!(
        conversation.get::<Option<String>, _>("last_message_id"),
        Some(sent.message_id.clone())
    );
    assert_eq!(conversation.get::<i64, _>("last_message_seq"), 1);

    let message_count: i64 =
        sqlx::query("SELECT count(*) FROM chat.chat_messages WHERE conversation_id=$1")
            .bind(CONVERSATION_ID)
            .fetch_one(&pool)
            .await
            .expect("message count")
            .get(0);
    assert_eq!(message_count, 1);

    let outbox = sqlx::query(
        "SELECT event_type,target_scope,target_user_id,message_id,payload_json,dedupe_key,status,attempt_count \
         FROM chat.chat_event_outbox WHERE conversation_id=$1",
    )
    .bind(CONVERSATION_ID)
    .fetch_one(&pool)
    .await
    .expect("outbox row");
    assert_eq!(
        outbox.get::<String, _>("event_type"),
        "chat.message.delivery_state"
    );
    assert_eq!(outbox.get::<String, _>("target_scope"), "system");
    assert_eq!(outbox.get::<i32, _>("target_user_id"), 940011);
    assert_eq!(
        outbox.get::<Option<String>, _>("message_id"),
        Some(sent.message_id.clone())
    );
    assert_eq!(
        outbox.get::<Option<String>, _>("dedupe_key"),
        Some(format!("delivery_state:{}", sent.message_id))
    );
    assert_eq!(outbox.get::<String, _>("status"), "queued");
    assert_eq!(outbox.get::<i32, _>("attempt_count"), 0);
    let payload: serde_json::Value = serde_json::from_str(&outbox.get::<String, _>("payload_json"))
        .expect("outbox payload json");
    assert_eq!(payload["sender_user_id"], 940011);
    assert_eq!(
        payload["member_user_ids"],
        serde_json::json!([940011, 940012])
    );
    assert_eq!(payload["conversation_seq"], 1);
    assert!(payload["seen_at"]
        .as_str()
        .expect("seen_at")
        .ends_with("+00:00"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn retrying_same_client_message_id_returns_original_without_second_write() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    let input = || SendMessageInput {
        user_id: 940011,
        conversation_id: CONVERSATION_ID.to_string(),
        body: "idempotent body".to_string(),
        body_format: "plain".to_string(),
        kind: "text".to_string(),
        client_message_id: Some("client-core-retry".to_string()),
        reply_to_message_id: None,
    };

    let first = store.send_message(input()).await.expect("first send");
    let second = store.send_message(input()).await.expect("retry send");

    assert!(second.dedup_hit);
    assert_eq!(second.message_id, first.message_id);
    assert_eq!(second.conversation_seq, first.conversation_seq);
    assert_eq!(second.created_at, first.created_at);

    let row = sqlx::query(
        "SELECT \
         (SELECT count(*) FROM chat.chat_messages WHERE conversation_id=$1) AS messages, \
         (SELECT count(*) FROM chat.chat_event_outbox WHERE conversation_id=$1) AS outbox_rows, \
         (SELECT last_message_seq FROM chat.chat_conversations WHERE id=$1) AS tip_seq",
    )
    .bind(CONVERSATION_ID)
    .fetch_one(&pool)
    .await
    .expect("write counts");
    assert_eq!(row.get::<i64, _>("messages"), 1);
    assert_eq!(row.get::<i64, _>("outbox_rows"), 1);
    assert_eq!(row.get::<i64, _>("tip_seq"), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_senders_receive_unique_monotonic_conversation_sequences() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;

    let mut tasks = tokio::task::JoinSet::new();
    for index in 0..8_i64 {
        let store = store.clone();
        tasks.spawn(async move {
            store
                .send_message(SendMessageInput {
                    user_id: 940011,
                    conversation_id: CONVERSATION_ID.to_string(),
                    body: format!("concurrent body {index}"),
                    body_format: "plain".to_string(),
                    kind: "text".to_string(),
                    client_message_id: Some(format!("client-concurrent-{index}")),
                    reply_to_message_id: None,
                })
                .await
        });
    }
    let mut results = Vec::new();
    while let Some(result) = tasks.join_next().await {
        results.push(result.expect("send task joined").expect("concurrent send"));
    }
    assert_eq!(results.len(), 8);
    let mut seqs = results
        .iter()
        .map(|sent| sent.conversation_seq)
        .collect::<Vec<_>>();
    seqs.sort_unstable();
    assert_eq!(seqs, (1_i64..=8).collect::<Vec<_>>());
    let ids = results
        .iter()
        .map(|sent| sent.message_id.clone())
        .collect::<std::collections::HashSet<_>>();
    assert_eq!(ids.len(), 8);

    let row = sqlx::query(
        "SELECT \
         (SELECT count(*) FROM chat.chat_messages WHERE conversation_id=$1) AS messages, \
         (SELECT count(*) FROM chat.chat_event_outbox WHERE conversation_id=$1) AS outbox_rows, \
         (SELECT last_message_seq FROM chat.chat_conversations WHERE id=$1) AS tip_seq, \
         (SELECT count(DISTINCT conversation_seq) FROM chat.chat_messages WHERE conversation_id=$1) AS distinct_seqs",
    )
    .bind(CONVERSATION_ID)
    .fetch_one(&pool)
    .await
    .expect("concurrency counts");
    assert_eq!(row.get::<i64, _>("messages"), 8);
    assert_eq!(row.get::<i64, _>("outbox_rows"), 8);
    assert_eq!(row.get::<i64, _>("tip_seq"), 8);
    assert_eq!(row.get::<i64, _>("distinct_seqs"), 8);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_same_client_message_id_commits_exactly_one_message_and_outbox() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;

    let mut tasks = tokio::task::JoinSet::new();
    for _ in 0..6 {
        let store = store.clone();
        tasks.spawn(async move {
            store
                .send_message(SendMessageInput {
                    user_id: 940011,
                    conversation_id: CONVERSATION_ID.to_string(),
                    body: "same retry identity".to_string(),
                    body_format: "plain".to_string(),
                    kind: "text".to_string(),
                    client_message_id: Some("client-shared-race".to_string()),
                    reply_to_message_id: None,
                })
                .await
        });
    }
    let mut results = Vec::new();
    while let Some(result) = tasks.join_next().await {
        results.push(result.expect("send task joined").expect("same-client send"));
    }
    assert_eq!(results.len(), 6);
    let first_id = results[0].message_id.clone();
    let first_seq = results[0].conversation_seq;
    assert!(results.iter().all(|sent| sent.message_id == first_id));
    assert!(results
        .iter()
        .all(|sent| sent.conversation_seq == first_seq));
    assert!(results.iter().any(|sent| !sent.dedup_hit));

    let row = sqlx::query(
        "SELECT \
         (SELECT count(*) FROM chat.chat_messages WHERE conversation_id=$1) AS messages, \
         (SELECT count(*) FROM chat.chat_event_outbox WHERE conversation_id=$1) AS outbox_rows, \
         (SELECT last_message_seq FROM chat.chat_conversations WHERE id=$1) AS tip_seq",
    )
    .bind(CONVERSATION_ID)
    .fetch_one(&pool)
    .await
    .expect("same-client counts");
    assert_eq!(row.get::<i64, _>("messages"), 1);
    assert_eq!(row.get::<i64, _>("outbox_rows"), 1);
    assert_eq!(row.get::<i64, _>("tip_seq"), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_restrictions_posting_policy_and_mention_intent_are_enforced() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset_group(&pool).await;
    sqlx::query(
        "INSERT INTO chat.chat_group_restrictions (conversation_id,user_id,restricted_until,restricted_by_user_id,created_at) \
         VALUES ($1,940011,NULL,940012,now())",
    )
    .bind(GROUP_CONVERSATION_ID)
    .execute(&pool)
    .await
    .expect("seed restriction");
    let error = store
        .send_message(send_input(
            GROUP_CONVERSATION_ID,
            "restricted",
            "client-restricted",
        ))
        .await
        .expect_err("restricted member cannot write");
    assert!(matches!(
        error,
        StoreError::WriteForbidden(detail) if detail == "Вам ограничена отправка сообщений в этой группе"
    ));

    sqlx::query("DELETE FROM chat.chat_group_restrictions WHERE conversation_id=$1")
        .bind(GROUP_CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("lift restriction");
    sqlx::query(
        "INSERT INTO chat.chat_group_settings (conversation_id,description,posting_policy,updated_by_user_id,updated_at) \
         VALUES ($1,NULL,'managers',940012,now())",
    )
    .bind(GROUP_CONVERSATION_ID)
    .execute(&pool)
    .await
    .expect("set managers policy");
    let error = store
        .send_message(send_input(
            GROUP_CONVERSATION_ID,
            "plain member",
            "client-managers",
        ))
        .await
        .expect_err("plain member cannot write in managers-only group");
    assert!(matches!(
        error,
        StoreError::WriteForbidden(detail) if detail == "В этой группе писать могут только владелец и модераторы"
    ));

    sqlx::query("UPDATE chat.chat_members SET member_role='moderator' WHERE conversation_id=$1 AND user_id=940011")
        .bind(GROUP_CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("promote member");
    let sent = store
        .send_message(send_input(
            GROUP_CONVERSATION_ID,
            "hello @all",
            "client-mention-all",
        ))
        .await
        .expect("moderator can write");
    let payload_json: String = sqlx::query(
        "SELECT payload_json FROM chat.chat_event_outbox WHERE conversation_id=$1 AND message_id=$2",
    )
    .bind(GROUP_CONVERSATION_ID)
    .bind(&sent.message_id)
    .fetch_one(&pool)
    .await
    .expect("mention outbox")
    .get(0);
    let payload: serde_json::Value = serde_json::from_str(&payload_json).expect("payload json");
    assert_eq!(payload["mention_body"], "hello @all");
    assert_eq!(payload["mention_all_allowed"], true);

    sqlx::query(
        "UPDATE chat.chat_group_settings SET posting_policy='closed' WHERE conversation_id=$1",
    )
    .bind(GROUP_CONVERSATION_ID)
    .execute(&pool)
    .await
    .expect("close group");
    let error = store
        .send_message(send_input(GROUP_CONVERSATION_ID, "closed", "client-closed"))
        .await
        .expect_err("closed group rejects even moderators");
    assert!(matches!(
        error,
        StoreError::WriteForbidden(detail) if detail == "Группа закрыта: писать в неё нельзя"
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn slow_mode_limits_plain_members_and_managers_bypass() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset_group(&pool).await;
    sqlx::query(
        "INSERT INTO chat.chat_group_limits (conversation_id,slow_mode_seconds,updated_by_user_id,updated_at) \
         VALUES ($1,60,940012,now())",
    )
    .bind(GROUP_CONVERSATION_ID)
    .execute(&pool)
    .await
    .expect("set slow mode");
    store
        .send_message(send_input(GROUP_CONVERSATION_ID, "first", "client-slow-1"))
        .await
        .expect("first slow-mode message");
    let error = store
        .send_message(send_input(GROUP_CONVERSATION_ID, "second", "client-slow-2"))
        .await
        .expect_err("second immediate message is rate limited");
    assert!(matches!(
        error,
        StoreError::SlowMode { retry_after_seconds } if (1..=60).contains(&retry_after_seconds)
    ));

    let mut owner_input = send_input(GROUP_CONVERSATION_ID, "owner bypass", "client-slow-owner");
    owner_input.user_id = 940012;
    store
        .send_message(owner_input)
        .await
        .expect("owner bypasses slow mode");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reply_must_reference_same_conversation() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    sqlx::query("DELETE FROM chat.chat_messages WHERE conversation_id='conv-rust-send-foreign'")
        .execute(&pool)
        .await
        .expect("cleanup foreign messages");
    sqlx::query("DELETE FROM chat.chat_conversations WHERE id='conv-rust-send-foreign'")
        .execute(&pool)
        .await
        .expect("cleanup foreign conversation");
    sqlx::query(
        "INSERT INTO chat.chat_conversations (id,kind,title,created_by_user_id,created_at,updated_at,last_message_id,last_message_at,is_archived,last_message_seq) \
         VALUES ('conv-rust-send-foreign','direct',NULL,940011,now(),now(),NULL,NULL,false,0)",
    )
    .execute(&pool)
    .await
    .expect("foreign conversation");
    sqlx::query(
        "INSERT INTO chat.chat_messages (id,conversation_id,sender_user_id,kind,body,created_at,conversation_seq,is_deleted,body_format) \
         VALUES ('msg-rust-foreign','conv-rust-send-foreign',940011,'text','foreign',now(),1,false,'plain')",
    )
    .execute(&pool)
    .await
    .expect("foreign message");

    let mut input = send_input(CONVERSATION_ID, "reply", "client-cross-reply");
    input.reply_to_message_id = Some("msg-rust-foreign".to_string());
    let error = store
        .send_message(input)
        .await
        .expect_err("cross-conversation reply is rejected");
    assert!(matches!(error, StoreError::QuotedMessageNotFound));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn structured_kinds_are_canonicalized_and_invalid_poll_is_rejected() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;

    let mut location = send_input(
        CONVERSATION_ID,
        r#"{ "longitude": 2.0, "title": "  Home  ", "latitude": 1.5, "extra": "drop" }"#,
        "client-location",
    );
    location.kind = "location".to_string();
    let sent = store.send_message(location).await.expect("location send");
    assert_eq!(
        sent.body,
        "{\"latitude\":1.5,\"longitude\":2.0,\"title\":\"Home\"}"
    );
    assert_eq!(sent.body_format, "plain");

    let mut invalid_poll = send_input(
        CONVERSATION_ID,
        r#"{"question":"Pick","options":["one"]}"#,
        "client-poll-invalid",
    );
    invalid_poll.kind = "poll".to_string();
    let error = store
        .send_message(invalid_poll)
        .await
        .expect_err("one-option poll is invalid");
    assert!(matches!(
        error,
        StoreError::Validation(detail) if detail == "Poll requires between 2 and 10 options"
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn membership_removal_while_waiting_for_sequence_lock_rolls_back_send() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;

    let mut lock_tx = pool.begin().await.expect("lock transaction");
    sqlx::query("SELECT id FROM chat.chat_conversations WHERE id=$1 FOR UPDATE")
        .bind(CONVERSATION_ID)
        .fetch_one(&mut *lock_tx)
        .await
        .expect("conversation row locked");

    let send_store = store.clone();
    let send_task = tokio::spawn(async move {
        send_store
            .send_message(send_input(
                CONVERSATION_ID,
                "racing removal",
                "client-remove-race",
            ))
            .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    sqlx::query(
        "UPDATE chat.chat_members SET left_at=now() WHERE conversation_id=$1 AND user_id=940011",
    )
    .bind(CONVERSATION_ID)
    .execute(&pool)
    .await
    .expect("membership removed before writer lock");
    lock_tx.commit().await.expect("release conversation lock");

    let error = send_task
        .await
        .expect("send task joined")
        .expect_err("send is rejected after post-lock membership revalidation");
    assert!(matches!(error, StoreError::ConversationAccessDenied));
    let row = sqlx::query(
        "SELECT \
         (SELECT count(*) FROM chat.chat_messages WHERE conversation_id=$1) AS messages, \
         (SELECT count(*) FROM chat.chat_event_outbox WHERE conversation_id=$1) AS outbox_rows, \
         (SELECT last_message_seq FROM chat.chat_conversations WHERE id=$1) AS tip_seq",
    )
    .bind(CONVERSATION_ID)
    .fetch_one(&pool)
    .await
    .expect("post-race counts");
    assert_eq!(row.get::<i64, _>("messages"), 0);
    assert_eq!(row.get::<i64, _>("outbox_rows"), 0);
    assert_eq!(row.get::<i64, _>("tip_seq"), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delivery_state_job_applies_sender_seen_recipient_unread_and_is_terminal() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    let sent = store
        .send_message(send_input(CONVERSATION_ID, "delivery", "client-delivery"))
        .await
        .expect("send delivery fixture");

    assert!(store
        .process_delivery_state_for_message(&sent.message_id)
        .await
        .expect("delivery state processed")
        .is_some());
    let row = sqlx::query(
        "SELECT \
         (SELECT last_read_seq FROM chat.chat_conversation_user_state WHERE conversation_id=$1 AND user_id=940011) AS sender_read_seq, \
         (SELECT unread_count FROM chat.chat_conversation_user_state WHERE conversation_id=$1 AND user_id=940011) AS sender_unread, \
         (SELECT unread_count FROM chat.chat_conversation_user_state WHERE conversation_id=$1 AND user_id=940012) AS recipient_unread, \
         (SELECT status FROM chat.chat_event_outbox WHERE message_id=$2) AS outbox_status, \
         (SELECT attempt_count FROM chat.chat_event_outbox WHERE message_id=$2) AS outbox_attempts",
    )
    .bind(CONVERSATION_ID)
    .bind(&sent.message_id)
    .fetch_one(&pool)
    .await
    .expect("delivery state assertions");
    assert_eq!(row.get::<i64, _>("sender_read_seq"), 1);
    assert_eq!(row.get::<i32, _>("sender_unread"), 0);
    assert_eq!(row.get::<i32, _>("recipient_unread"), 1);
    assert_eq!(row.get::<String, _>("outbox_status"), "delivered");
    assert_eq!(row.get::<i32, _>("outbox_attempts"), 1);
    assert!(store
        .process_delivery_state_for_message(&sent.message_id)
        .await
        .expect("terminal job is not claimed again")
        .is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_delivery_processors_claim_job_exactly_once_without_duplicate_unread() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    let sent = store
        .send_message(send_input(
            CONVERSATION_ID,
            "race delivery",
            "client-race-delivery",
        ))
        .await
        .expect("send race delivery fixture");
    let mut tasks = Vec::new();
    for _ in 0..8 {
        let worker_store = store.clone();
        let message_id = sent.message_id.clone();
        tasks.push(tokio::spawn(async move {
            worker_store
                .process_delivery_state_for_message(&message_id)
                .await
        }));
    }
    let mut claimed = 0;
    for task in tasks {
        if task
            .await
            .expect("race worker joined")
            .expect("race worker processing")
            .is_some()
        {
            claimed += 1;
        }
    }
    assert_eq!(claimed, 1);
    let row = sqlx::query(
        "SELECT \
         (SELECT unread_count FROM chat.chat_conversation_user_state WHERE conversation_id=$1 AND user_id=940012) AS recipient_unread, \
         (SELECT status FROM chat.chat_event_outbox WHERE message_id=$2) AS outbox_status, \
         (SELECT attempt_count FROM chat.chat_event_outbox WHERE message_id=$2) AS outbox_attempts",
    )
    .bind(CONVERSATION_ID)
    .bind(&sent.message_id)
    .fetch_one(&pool)
    .await
    .expect("race assertions");
    assert_eq!(row.get::<i32, _>("recipient_unread"), 1);
    assert_eq!(row.get::<String, _>("outbox_status"), "delivered");
    assert_eq!(row.get::<i32, _>("outbox_attempts"), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delivery_state_sender_cursor_is_monotonic_and_mention_all_updates_recipient_badge() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset_group(&pool).await;
    let mut input = send_input(
        GROUP_CONVERSATION_ID,
        "@all attention",
        "client-delivery-mention-all",
    );
    input.user_id = 940012;
    let sent = store
        .send_message(input)
        .await
        .expect("owner mention-all send");
    sqlx::query(
        "INSERT INTO chat.chat_conversation_user_state (\
         conversation_id,user_id,last_read_message_id,last_read_seq,last_read_at,unread_count,unread_mention_count,\
         is_pinned,is_muted,muted_until,is_archived,opened_at,updated_at\
         ) VALUES ($1,940012,'msg-future',99,now(),0,0,false,false,NULL,false,now(),now())",
    )
    .bind(GROUP_CONVERSATION_ID)
    .execute(&pool)
    .await
    .expect("seed future sender cursor");

    assert!(store
        .process_delivery_state_for_message(&sent.message_id)
        .await
        .expect("mention delivery processed")
        .is_some());
    let row = sqlx::query(
        "SELECT \
         (SELECT last_read_seq FROM chat.chat_conversation_user_state WHERE conversation_id=$1 AND user_id=940012) AS sender_read_seq, \
         (SELECT last_read_message_id FROM chat.chat_conversation_user_state WHERE conversation_id=$1 AND user_id=940012) AS sender_read_id, \
         (SELECT unread_count FROM chat.chat_conversation_user_state WHERE conversation_id=$1 AND user_id=940011) AS recipient_unread, \
         (SELECT unread_mention_count FROM chat.chat_conversation_user_state WHERE conversation_id=$1 AND user_id=940011) AS recipient_mentions, \
         (SELECT count(*) FROM chat.chat_message_mentions WHERE message_id=$2 AND user_id=940011) AS mention_rows",
    )
    .bind(GROUP_CONVERSATION_ID)
    .bind(&sent.message_id)
    .fetch_one(&pool)
    .await
    .expect("mention state assertions");
    assert_eq!(row.get::<i64, _>("sender_read_seq"), 99);
    assert_eq!(
        row.get::<Option<String>, _>("sender_read_id"),
        Some("msg-future".to_string())
    );
    assert_eq!(row.get::<i32, _>("recipient_unread"), 1);
    assert_eq!(row.get::<i32, _>("recipient_mentions"), 1);
    assert_eq!(row.get::<i64, _>("mention_rows"), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delayed_sender_job_recomputes_unread_and_mention_counters_from_monotonic_cursor() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset_group(&pool).await;

    let first = store
        .send_message(send_input(
            GROUP_CONVERSATION_ID,
            "first plain message",
            "client-stale-first",
        ))
        .await
        .expect("first sender message");
    let mut second_input = send_input(
        GROUP_CONVERSATION_ID,
        "@all second mention",
        "client-stale-second",
    );
    second_input.user_id = 940012;
    let second = store
        .send_message(second_input)
        .await
        .expect("second owner mention message");

    assert!(store
        .process_delivery_state_for_message(&second.message_id)
        .await
        .expect("newer job processed first")
        .is_some());
    assert!(store
        .process_delivery_state_for_message(&first.message_id)
        .await
        .expect("stale sender job processed second")
        .is_some());

    let row = sqlx::query(
        "SELECT last_read_seq, unread_count, unread_mention_count \
         FROM chat.chat_conversation_user_state WHERE conversation_id=$1 AND user_id=940011",
    )
    .bind(GROUP_CONVERSATION_ID)
    .fetch_one(&pool)
    .await
    .expect("stale sender state");
    assert_eq!(row.get::<i64, _>("last_read_seq"), 1);
    assert_eq!(row.get::<i32, _>("unread_count"), 1);
    assert_eq!(row.get::<i32, _>("unread_mention_count"), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn due_delivery_worker_processes_batch_and_recovers_stale_processing_job() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    let first = store
        .send_message(send_input(
            CONVERSATION_ID,
            "worker first",
            "client-worker-first",
        ))
        .await
        .expect("first worker message");
    let delivered = store
        .process_due_delivery_state_jobs(10)
        .await
        .expect("due worker batch");
    assert!(!delivered.is_empty());
    let status: String =
        sqlx::query("SELECT status FROM chat.chat_event_outbox WHERE message_id=$1")
            .bind(&first.message_id)
            .fetch_one(&pool)
            .await
            .expect("first status")
            .get(0);
    assert_eq!(status, "delivered");

    let second = store
        .send_message(send_input(
            CONVERSATION_ID,
            "worker second",
            "client-worker-second",
        ))
        .await
        .expect("second worker message");
    sqlx::query(
        "UPDATE chat.chat_event_outbox \
         SET status='processing', updated_at=now() - interval '180 seconds' \
         WHERE message_id=$1",
    )
    .bind(&second.message_id)
    .execute(&pool)
    .await
    .expect("simulate crashed processor");
    let recovered = store
        .recover_stale_delivery_state_jobs()
        .await
        .expect("stale recovery");
    assert!(recovered >= 1);
    let recovered_status: String =
        sqlx::query("SELECT status FROM chat.chat_event_outbox WHERE message_id=$1")
            .bind(&second.message_id)
            .fetch_one(&pool)
            .await
            .expect("recovered status")
            .get(0);
    assert_eq!(recovered_status, "queued");
    assert!(store
        .process_delivery_state_for_message(&second.message_id)
        .await
        .expect("recovered target processed")
        .is_some());
    let status: String =
        sqlx::query("SELECT status FROM chat.chat_event_outbox WHERE message_id=$1")
            .bind(&second.message_id)
            .fetch_one(&pool)
            .await
            .expect("second status")
            .get(0);
    assert_eq!(status, "delivered");
}
