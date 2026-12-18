#![forbid(unsafe_code)]

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use chatd_store::ChatStore;
use chatd_transport::{app, AppState};
use serde_json::Value;
use tower::ServiceExt;

const USER_ID: i32 = 930_001;
const PEER_ID: i32 = 930_002;
const CONVERSATION_ID: &str = "conv-rust-history-contract";

async fn fixture() -> Option<(ChatStore, sqlx::PgPool)> {
    let url = std::env::var("CHAT_RUST_TEST_DATABASE_URL").ok()?;
    if !url.contains("hubit_chat_rust_test") {
        panic!("history contract test refuses non-isolated database URL");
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
        "DELETE FROM app.ai_pending_actions WHERE conversation_id='conv-rust-history-contract'",
        "DELETE FROM app.mail_send_idempotency WHERE idempotency_key IN ('ai-action:act-contract-mail','ai-action:act-contract-cancelled')",
        "DELETE FROM chat.chat_poll_votes WHERE conversation_id='conv-rust-history-contract'",
        "DELETE FROM chat.chat_message_pins WHERE conversation_id='conv-rust-history-contract'",
        "DELETE FROM chat.chat_message_reactions WHERE conversation_id='conv-rust-history-contract'",
        "DELETE FROM chat.chat_message_attachments WHERE conversation_id='conv-rust-history-contract'",
        "DELETE FROM chat.chat_message_reads WHERE conversation_id='conv-rust-history-contract'",
        "DELETE FROM chat.chat_conversation_user_state WHERE conversation_id='conv-rust-history-contract'",
        "DELETE FROM chat.chat_members WHERE conversation_id='conv-rust-history-contract'",
        "DELETE FROM chat.chat_messages WHERE conversation_id='conv-rust-history-contract'",
        "DELETE FROM chat.chat_conversations WHERE id='conv-rust-history-contract'",
        "DELETE FROM chat.chat_messages WHERE conversation_id='conv-rust-cross-pin-contract'",
        "DELETE FROM chat.chat_members WHERE conversation_id='conv-rust-cross-pin-contract'",
        "DELETE FROM chat.chat_conversations WHERE id='conv-rust-cross-pin-contract'",
        "DELETE FROM app.users WHERE id IN (930001,930002)",
    ] {
        sqlx::query(query)
            .execute(pool)
            .await
            .expect("cleanup history fixture");
    }
}

async fn seed(pool: &sqlx::PgPool) {
    cleanup(pool).await;
    for (id, username, full_name) in [
        (USER_ID, "rust-history-user", "Rust History User"),
        (PEER_ID, "rust-history-peer", "Rust History Peer"),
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
        .expect("seed history user");
    }
    sqlx::query(
        "INSERT INTO chat.chat_conversations (id,kind,title,created_by_user_id,created_at,updated_at,last_message_id,last_message_at,is_archived,last_message_seq) \
         VALUES ($1,'group','History contract',$2,now()-interval '1 day',now(),'msg-contract-5',now()-interval '1 minute',false,5)",
    )
    .bind(CONVERSATION_ID)
    .bind(USER_ID)
    .execute(pool)
    .await
    .expect("seed history conversation");
    for (user_id, role) in [(USER_ID, "owner"), (PEER_ID, "member")] {
        sqlx::query(
            "INSERT INTO chat.chat_members (conversation_id,user_id,member_role,joined_at,left_at) VALUES ($1,$2,$3,now()-interval '1 day',NULL)",
        )
        .bind(CONVERSATION_ID)
        .bind(user_id)
        .bind(role)
        .execute(pool)
        .await
        .expect("seed history member");
    }
    sqlx::query(
        "INSERT INTO chat.chat_conversation_user_state (conversation_id,user_id,last_read_message_id,last_read_at,is_pinned,is_muted,is_archived,updated_at,last_read_seq,unread_count,unread_mention_count) VALUES \
         ($1,$2,'msg-contract-4',now()-interval '2 minutes',false,false,false,now(),4,0,0), \
         ($1,$3,'msg-contract-5',now()-interval '30 seconds',false,false,false,now(),5,0,0)",
    )
    .bind(CONVERSATION_ID)
    .bind(USER_ID)
    .bind(PEER_ID)
    .execute(pool)
    .await
    .expect("seed history states");
    sqlx::query(
        "INSERT INTO chat.chat_messages (id,conversation_id,sender_user_id,kind,body,reply_to_message_id,task_id,task_preview_json,created_at,edited_at,forward_from_message_id,client_message_id,conversation_seq,is_deleted,deleted_at,deleted_by_user_id,deleted_reason,body_format) VALUES \
         ('msg-contract-1',$1,$3,'contact','{\"name\":123,\"full_name\":\"Ignored Fallback\"}',NULL,NULL,NULL,now()-interval '50 minutes',NULL,NULL,NULL,1,false,NULL,NULL,NULL,'markdown'), \
         ('msg-contract-2',$1,$2,'text','middle own',NULL,NULL,NULL,now()-interval '40 minutes',NULL,NULL,'client-contract-2',2,false,NULL,NULL,NULL,'plain'), \
         ('msg-contract-3',$1,$3,'poll','{\"question\":456,\"options\":[1,\" Two \",0],\"anonymous\":1}','msg-contract-1',NULL,NULL,now()-interval '30 minutes',NULL,NULL,NULL,3,false,NULL,NULL,NULL,'plain'), \
         ('msg-contract-4',$1,$2,'file','',NULL,NULL,NULL,now()-interval '20 minutes',NULL,NULL,NULL,4,false,NULL,NULL,NULL,'plain'), \
         ('msg-contract-5',$1,$2,'task_share','',NULL,'task-contract-1','{\"id\":\"task-contract-1\",\"title\":\"Shared contract task\",\"status\":\"new\"}',now()-interval '1 minute',NULL,NULL,'client-contract-5',5,false,NULL,NULL,NULL,'plain')",
    )
    .bind(CONVERSATION_ID)
    .bind(USER_ID)
    .bind(PEER_ID)
    .execute(pool)
    .await
    .expect("seed history messages");
    sqlx::query(
        "INSERT INTO chat.chat_message_attachments (id,message_id,conversation_id,storage_name,file_name,mime_type,file_size,uploaded_by_user_id,created_at,width,height,media_kind,duration_seconds) \
         VALUES ('att-contract-1','msg-contract-4',$1,'att-contract-1.bin','contract.png','image/png',1234,$2,now()-interval '20 minutes',640,480,'image',NULL)",
    )
    .bind(CONVERSATION_ID)
    .bind(USER_ID)
    .execute(pool)
    .await
    .expect("seed history attachment");
    sqlx::query(
        "INSERT INTO chat.chat_message_reads (conversation_id,user_id,message_id,read_at) VALUES ($1,$2,'msg-contract-5',now()-interval '20 seconds')",
    )
    .bind(CONVERSATION_ID)
    .bind(PEER_ID)
    .execute(pool)
    .await
    .expect("seed history read receipt");
}

fn state_with_store(store: ChatStore) -> AppState {
    let mut state = AppState::test_state();
    state.store = Some(store);
    state
}

async fn request_json(store: &ChatStore, path: &str, user_id: Option<i32>) -> (StatusCode, Value) {
    let mut builder = Request::builder().uri(path).method("GET");
    if let Some(user_id) = user_id {
        builder = builder.header("x-chat-user-id", user_id.to_string());
    }
    let response = app(state_with_store(store.clone()))
        .oneshot(builder.body(Body::empty()).expect("request"))
        .await
        .expect("response");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("response body");
    let body = serde_json::from_slice(&bytes).expect("json response");
    (status, body)
}

fn item_ids(body: &Value) -> Vec<&str> {
    body.get("items")
        .and_then(Value::as_array)
        .expect("items array")
        .iter()
        .filter_map(|item| item.get("id").and_then(Value::as_str))
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn thread_history_contract_live() {
    let Some((store, pool)) = fixture().await else {
        return;
    };
    seed(&pool).await;
    let base = format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages");

    let (status, latest) = request_json(&store, &format!("{base}?limit=2"), Some(USER_ID)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(item_ids(&latest), ["msg-contract-4", "msg-contract-5"]);
    assert_eq!(latest.get("has_older").and_then(Value::as_bool), Some(true));
    assert_eq!(
        latest.get("has_newer").and_then(Value::as_bool),
        Some(false)
    );
    assert_eq!(
        latest
            .get("older_cursor_message_id")
            .and_then(Value::as_str),
        Some("msg-contract-4")
    );

    let (status, before) = request_json(
        &store,
        &format!("{base}?before_message_id=msg-contract-4&limit=2"),
        Some(USER_ID),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(item_ids(&before), ["msg-contract-2", "msg-contract-3"]);
    assert_eq!(before.get("has_older").and_then(Value::as_bool), Some(true));
    assert_eq!(before.get("has_newer").and_then(Value::as_bool), Some(true));

    let (status, after) = request_json(
        &store,
        &format!("{base}?after_message_id=msg-contract-3&limit=2"),
        Some(USER_ID),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(item_ids(&after), ["msg-contract-4", "msg-contract-5"]);
    assert_eq!(after.get("has_older").and_then(Value::as_bool), Some(true));
    assert_eq!(after.get("has_newer").and_then(Value::as_bool), Some(false));

    let (status, conflict) = request_json(
        &store,
        &format!("{base}?before_message_id=msg-contract-3&after_message_id=msg-contract-4"),
        Some(USER_ID),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        conflict.get("detail").and_then(Value::as_str),
        Some("before_message_id and after_message_id cannot be used together")
    );

    let (status, invalid) = request_json(
        &store,
        &format!("{base}?before_message_id=missing-anchor"),
        Some(USER_ID),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(item_ids(&invalid), Vec::<&str>::new());
    assert_eq!(
        invalid.get("cursor_invalid").and_then(Value::as_bool),
        Some(true)
    );

    let (status, missing) = request_json(
        &store,
        "/api/v1/chat/conversations/missing-history-conversation/messages",
        Some(USER_ID),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        missing.get("detail").and_then(Value::as_str),
        Some("Conversation not found")
    );

    let (status, denied) = request_json(&store, &base, Some(999)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        denied.get("detail").and_then(Value::as_str),
        Some("Conversation access denied")
    );

    for raw_limit in ["0", "201", "abc"] {
        let (status, _) =
            request_json(&store, &format!("{base}?limit={raw_limit}"), Some(USER_ID)).await;
        assert_eq!(
            status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "limit {raw_limit}"
        );
    }

    let (status, full) = request_json(&store, &format!("{base}?limit=10"), Some(USER_ID)).await;
    assert_eq!(status, StatusCode::OK);
    let items = full
        .get("items")
        .and_then(Value::as_array)
        .expect("full items");
    let by_id = |id: &str| {
        items
            .iter()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
            .expect("message item")
    };
    let latest_own = by_id("msg-contract-5");
    assert_eq!(
        latest_own.get("delivery_status").and_then(Value::as_str),
        Some("read")
    );
    assert_eq!(
        latest_own.get("read_by_count").and_then(Value::as_u64),
        Some(1)
    );
    assert_eq!(
        latest_own.get("client_message_id").and_then(Value::as_str),
        Some("client-contract-5")
    );
    assert!(latest_own.get("task_id").is_some_and(Value::is_null));
    assert_eq!(
        latest_own
            .pointer("/task_preview/id")
            .and_then(Value::as_str),
        Some("task-contract-1")
    );
    let reply = by_id("msg-contract-3");
    assert_eq!(
        reply.pointer("/reply_preview/id").and_then(Value::as_str),
        Some("msg-contract-1")
    );
    assert_eq!(
        reply.pointer("/reply_preview/body").and_then(Value::as_str),
        Some("Контакт: 123"),
        "thread reference previews must use Python scalar coercion and must not use full_name fallback"
    );
    assert_eq!(
        reply.pointer("/poll/question").and_then(Value::as_str),
        Some("456")
    );
    let poll_options = reply
        .pointer("/poll/options")
        .and_then(Value::as_array)
        .expect("poll options");
    assert_eq!(poll_options.len(), 3);
    assert_eq!(poll_options[0]["text"], "1");
    assert_eq!(poll_options[1]["text"], "Two");
    assert_eq!(poll_options[2]["text"], "");
    let attachment = by_id("msg-contract-4")
        .get("attachments")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .expect("attachment");
    assert_eq!(
        attachment.get("kind").and_then(Value::as_str),
        Some("image")
    );
    assert_eq!(
        attachment
            .pointer("/variant_urls/preview")
            .and_then(Value::as_str),
        Some(
            "/api/v1/chat/messages/msg-contract-4/attachments/att-contract-1/file?inline=1&variant=preview"
        )
    );
    assert_eq!(
        full.get("viewer_last_read_message_id")
            .and_then(Value::as_str),
        Some("msg-contract-4")
    );

    for query in [
        "UPDATE chat.chat_messages SET kind='poll', body='{\"question\":\"Ship?\",\"options\":[\"yes\",\"no\"],\"anonymous\":false,\"closed\":false}' WHERE id='msg-contract-2'",
        "INSERT INTO chat.chat_poll_votes (id,message_id,conversation_id,user_id,option_index,created_at) VALUES ('vote-contract-1','msg-contract-2','conv-rust-history-contract',930001,0,now()),('vote-contract-2','msg-contract-2','conv-rust-history-contract',930002,1,now())",
        "INSERT INTO chat.chat_message_reactions (message_id,conversation_id,user_id,emoji,created_at) VALUES ('msg-contract-3','conv-rust-history-contract',930002,'+1',now())",
        "INSERT INTO chat.chat_message_pins (conversation_id,message_id,pinned_by_user_id,pinned_at) VALUES ('conv-rust-history-contract','msg-contract-3',930001,now())",
        "INSERT INTO chat.chat_conversations (id,kind,title,created_by_user_id,created_at,updated_at,last_message_id,last_message_at,is_archived,last_message_seq) VALUES ('conv-rust-cross-pin-contract','group','Cross pin source',930001,now(),now(),'msg-cross-secret',now(),false,1)",
        "INSERT INTO chat.chat_members (conversation_id,user_id,member_role,joined_at,left_at) VALUES ('conv-rust-cross-pin-contract',930002,'member',now(),NULL)",
        "INSERT INTO chat.chat_messages (id,conversation_id,sender_user_id,kind,body,reply_to_message_id,task_id,task_preview_json,created_at,edited_at,forward_from_message_id,client_message_id,conversation_seq,is_deleted,deleted_at,deleted_by_user_id,deleted_reason,body_format) VALUES ('msg-cross-secret','conv-rust-cross-pin-contract',930002,'text','cross conversation secret',NULL,NULL,NULL,now(),NULL,NULL,NULL,1,false,NULL,NULL,NULL,'plain')",
        "INSERT INTO chat.chat_message_pins (conversation_id,message_id,pinned_by_user_id,pinned_at) VALUES ('conv-rust-history-contract','msg-cross-secret',930001,now()+interval '1 minute')",
        "UPDATE chat.chat_conversations SET pinned_message_id='msg-contract-4' WHERE id='conv-rust-history-contract'",
        "INSERT INTO app.ai_pending_actions (id,action_type,status,conversation_id,run_id,message_id,requester_user_id,database_id,payload_json,preview_json,result_json,error_text,expires_at,executed_by_user_id,created_at,updated_at) VALUES ('act-contract-expired','itinvent.transfer','pending','conv-rust-history-contract','run-contract','msg-contract-3',930001,'test','{}','{\"title\":\"Expired draft\"}','{}',NULL,now()-interval '1 minute',NULL,now()-interval '2 hours',now()-interval '2 hours')",
        "INSERT INTO app.ai_pending_actions (id,action_type,status,conversation_id,run_id,message_id,requester_user_id,database_id,payload_json,preview_json,result_json,error_text,expires_at,executed_by_user_id,created_at,updated_at) VALUES ('act-contract-stale','itinvent.transfer','executing','conv-rust-history-contract','run-contract','msg-contract-5',930001,'test','{}','{\"title\":\"Stale execution\"}','{}',NULL,now()+interval '30 minutes',930001,now()-interval '20 minutes',now()-interval '10 minutes')",
        "INSERT INTO app.ai_pending_actions (id,action_type,status,conversation_id,run_id,message_id,requester_user_id,database_id,payload_json,preview_json,result_json,error_text,expires_at,executed_by_user_id,created_at,updated_at) VALUES ('act-contract-mail','office.mail.send','executing','conv-rust-history-contract','run-contract','msg-contract-4',930001,NULL,'{}','{\"subject\":\"Mail\"}','{}',NULL,now()+interval '30 minutes',930001,now()-interval '20 minutes',now()-interval '10 minutes')",
        "INSERT INTO app.mail_send_idempotency (id,user_id,mailbox_id,idempotency_key,request_payload_hash,status,internet_message_id,response_json,error_code,processing_lease_until,created_at,updated_at,completed_at) VALUES ('ledger-contract-mail',930001,'mailbox','ai-action:act-contract-mail','hash','sent','message-id','{\"ok\":true,\"detail\":\"sent\"}',NULL,NULL,now(),now(),now())",
        "INSERT INTO app.ai_pending_actions (id,action_type,status,conversation_id,run_id,message_id,requester_user_id,database_id,payload_json,preview_json,result_json,error_text,expires_at,executed_by_user_id,created_at,updated_at) VALUES ('act-contract-cancelled','office.mail.send','cancelled','conv-rust-history-contract','run-contract','msg-contract-1',930001,NULL,'{}','{\"subject\":\"Cancelled mail\"}','{\"success\":false,\"send_outcome\":\"unknown\"}','cancelled',now()+interval '30 minutes',930001,now()-interval '20 minutes',now()-interval '10 minutes')",
        "INSERT INTO app.mail_send_idempotency (id,user_id,mailbox_id,idempotency_key,request_payload_hash,status,internet_message_id,response_json,error_code,processing_lease_until,created_at,updated_at,completed_at) VALUES ('ledger-contract-cancelled',930001,'mailbox','ai-action:act-contract-cancelled','hash','sent','message-id','{\"ok\":true,\"detail\":\"late send\"}',NULL,NULL,now(),now(),now())",
    ] {
        sqlx::query(query).execute(&pool).await.expect("extend fixture");
    }

    let bootstrap_base = format!("/api/v1/chat/conversations/{CONVERSATION_ID}/thread-bootstrap");
    let (status, bottom) =
        request_json(&store, &format!("{bootstrap_base}?limit=2"), Some(USER_ID)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(item_ids(&bottom), ["msg-contract-4", "msg-contract-5"]);
    assert_eq!(
        bottom.get("initial_anchor_mode").and_then(Value::as_str),
        Some("bottom")
    );
    assert_eq!(
        bottom.get("pinned_message_id").and_then(Value::as_str),
        Some("msg-contract-4")
    );
    let pinned_ids = bottom
        .get("pinned_messages")
        .and_then(Value::as_array)
        .expect("pinned messages")
        .iter()
        .filter_map(|item| item.get("id").and_then(Value::as_str))
        .collect::<Vec<_>>();
    assert_eq!(pinned_ids, ["msg-contract-4", "msg-contract-3"]);
    let first_item = &bottom
        .get("items")
        .and_then(Value::as_array)
        .expect("items")[0];
    assert!(first_item
        .get("sender")
        .is_some_and(|sender| sender.get("department").is_some()));
    assert_eq!(
        first_item
            .get("reactions")
            .and_then(Value::as_array)
            .map(Vec::len),
        Some(0)
    );
    assert_eq!(
        first_item
            .pointer("/action_card/status")
            .and_then(Value::as_str),
        Some("confirmed")
    );
    assert_eq!(
        first_item
            .pointer("/action_card/result/detail")
            .and_then(Value::as_str),
        Some("sent")
    );
    let stale_bottom_item = &bottom
        .get("items")
        .and_then(Value::as_array)
        .expect("items")[1];
    assert_eq!(
        stale_bottom_item
            .pointer("/action_card/status")
            .and_then(Value::as_str),
        Some("failed")
    );
    assert_eq!(
        stale_bottom_item
            .pointer("/action_card/result/outcome")
            .and_then(Value::as_str),
        Some("unknown")
    );

    let (status, focused) = request_json(
        &store,
        &format!("{bootstrap_base}?focus_message_id=msg-contract-3&limit=3"),
        Some(USER_ID),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        item_ids(&focused),
        ["msg-contract-2", "msg-contract-3", "msg-contract-4"]
    );
    assert_eq!(
        focused.get("initial_anchor_mode").and_then(Value::as_str),
        Some("message")
    );
    assert_eq!(
        focused.get("has_newer").and_then(Value::as_bool),
        Some(true)
    );

    sqlx::query("UPDATE chat.chat_conversation_user_state SET unread_count=1,last_read_seq=2,last_read_message_id='msg-contract-2' WHERE conversation_id='conv-rust-history-contract' AND user_id=930001")
        .execute(&pool)
        .await
        .expect("set unread state");
    let (status, unread) = request_json(
        &store,
        &format!("{bootstrap_base}?limit=3&lightweight=false"),
        Some(USER_ID),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        unread.get("initial_anchor_mode").and_then(Value::as_str),
        Some("first_unread")
    );
    assert_eq!(
        unread
            .get("initial_anchor_message_id")
            .and_then(Value::as_str),
        Some("msg-contract-3")
    );
    let unread_items = unread
        .get("items")
        .and_then(Value::as_array)
        .expect("items");
    let poll_item = unread_items
        .iter()
        .find(|item| item.get("id").and_then(Value::as_str) == Some("msg-contract-2"))
        .expect("poll item");
    assert_eq!(
        poll_item.pointer("/poll/question").and_then(Value::as_str),
        Some("Ship?")
    );
    assert_eq!(
        poll_item
            .pointer("/poll/total_voters")
            .and_then(Value::as_u64),
        Some(2)
    );
    assert_eq!(
        poll_item
            .pointer("/poll/my_option_index")
            .and_then(Value::as_i64),
        Some(0)
    );
    let reply_item = unread_items
        .iter()
        .find(|item| item.get("id").and_then(Value::as_str) == Some("msg-contract-3"))
        .expect("reply item");
    assert_eq!(
        reply_item
            .get("reactions")
            .and_then(Value::as_array)
            .map(Vec::len),
        Some(1)
    );
    assert_eq!(
        reply_item
            .pointer("/action_card/status")
            .and_then(Value::as_str),
        Some("expired")
    );
    assert_eq!(
        reply_item
            .pointer("/action_card/preview/title")
            .and_then(Value::as_str),
        Some("Expired draft")
    );
    assert_eq!(
        reply_item
            .pointer("/sender/username")
            .and_then(Value::as_str),
        Some("rust-history-peer")
    );

    let hydrate_base = format!("/api/v1/chat/conversations/{CONVERSATION_ID}/messages/hydrate");
    let (status, hydrated) = request_json(
        &store,
        &format!("{hydrate_base}?message_ids=msg-contract-5,msg-contract-3,msg-contract-1"),
        Some(USER_ID),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let hydrate_items = hydrated
        .get("items")
        .and_then(Value::as_array)
        .expect("hydrate items");
    assert_eq!(hydrate_items.len(), 3);
    let own = hydrate_items
        .iter()
        .find(|item| item.get("message_id").and_then(Value::as_str) == Some("msg-contract-5"))
        .expect("own item");
    assert_eq!(own.get("read_by_count").and_then(Value::as_u64), Some(1));
    assert_eq!(
        own.get("delivery_status").and_then(Value::as_str),
        Some("read")
    );
    assert_eq!(
        own.pointer("/action_card/status").and_then(Value::as_str),
        Some("failed")
    );
    let peer_item = hydrate_items
        .iter()
        .find(|item| item.get("message_id").and_then(Value::as_str) == Some("msg-contract-3"))
        .expect("peer item");
    assert!(peer_item.get("delivery_status").is_some_and(Value::is_null));
    assert_eq!(
        peer_item
            .get("reactions")
            .and_then(Value::as_array)
            .map(Vec::len),
        Some(1)
    );
    let terminal_item = hydrate_items
        .iter()
        .find(|item| item.get("message_id").and_then(Value::as_str) == Some("msg-contract-1"))
        .expect("terminal action item");
    assert_eq!(
        terminal_item
            .pointer("/action_card/status")
            .and_then(Value::as_str),
        Some("cancelled")
    );

    sqlx::query("UPDATE chat.chat_members SET left_at=now() WHERE conversation_id='conv-rust-history-contract' AND user_id=930002")
        .execute(&pool)
        .await
        .expect("mark peer left");
    let (status, after_left) = request_json(
        &store,
        &format!("{bootstrap_base}?focus_message_id=msg-contract-3&limit=3&lightweight=false"),
        Some(USER_ID),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let left_sender = after_left
        .get("items")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.get("id").and_then(Value::as_str) == Some("msg-contract-3"))
        })
        .and_then(|item| item.get("sender"))
        .expect("left sender");
    assert_eq!(
        left_sender.get("username").and_then(Value::as_str),
        Some("user-930002")
    );
    assert!(left_sender.get("full_name").is_some_and(Value::is_null));
    assert!(left_sender.get("department").is_some_and(Value::is_null));

    let (status, empty_hydrate) = request_json(&store, &hydrate_base, Some(USER_ID)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        empty_hydrate
            .get("items")
            .and_then(Value::as_array)
            .map(Vec::len),
        Some(0)
    );
    let (status, _denied_bootstrap) = request_json(&store, &bootstrap_base, Some(999)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _invalid_lightweight) = request_json(
        &store,
        &format!("{bootstrap_base}?lightweight=maybe"),
        Some(USER_ID),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    for (action_id, expected_status) in [
        ("act-contract-expired", "pending"),
        ("act-contract-stale", "executing"),
        ("act-contract-mail", "executing"),
        ("act-contract-cancelled", "cancelled"),
    ] {
        let persisted_status: String =
            sqlx::query_scalar("SELECT status FROM app.ai_pending_actions WHERE id = $1")
                .bind(action_id)
                .fetch_one(&pool)
                .await
                .expect("persisted action status");
        assert_eq!(persisted_status, expected_status);
    }

    cleanup(&pool).await;
}
