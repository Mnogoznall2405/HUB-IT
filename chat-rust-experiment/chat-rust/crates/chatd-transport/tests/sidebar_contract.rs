#![forbid(unsafe_code)]

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use chatd_store::ChatStore;
use chatd_transport::{app, AppState};
use serde_json::Value;
use tower::ServiceExt;

const USER_ID: i32 = 960_001;
const PEER_ID: i32 = 960_002;
const CONVERSATION_ID: &str = "conv-rust-sidebar-task";
const TASK_ID: &str = "task-rust-sidebar-contract";
static FIXTURE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn fixture() -> Option<(ChatStore, sqlx::PgPool)> {
    let url = std::env::var("CHAT_RUST_TEST_DATABASE_URL").ok()?;
    if !url.contains("hubit_chat_rust_test") {
        panic!("sidebar contract test refuses non-isolated database URL");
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
        "DELETE FROM app.ai_bot_conversations WHERE conversation_id='conv-rust-sidebar-task'",
        "DELETE FROM app.hub_tasks WHERE id='task-rust-sidebar-contract'",
        "DELETE FROM chat.chat_event_outbox WHERE conversation_id='conv-rust-sidebar-task'",
        "DELETE FROM chat.chat_conversation_user_state WHERE conversation_id='conv-rust-sidebar-task'",
        "DELETE FROM chat.chat_members WHERE conversation_id='conv-rust-sidebar-task'",
        "DELETE FROM chat.chat_message_attachments WHERE conversation_id='conv-rust-sidebar-task'",
        "DELETE FROM chat.chat_messages WHERE conversation_id='conv-rust-sidebar-task'",
        "DELETE FROM chat.chat_conversations WHERE id='conv-rust-sidebar-task'",
        "DELETE FROM app.users WHERE id IN (960001,960002)",
    ] {
        sqlx::query(query)
            .execute(pool)
            .await
            .expect("cleanup sidebar fixture");
    }
    for (id, username, full_name) in [
        (USER_ID, "rust-sidebar-user", "Rust Sidebar User"),
        (PEER_ID, "rust-sidebar-peer", "Rust Sidebar Peer"),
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
        .expect("seed sidebar user");
    }
    sqlx::query(
        "INSERT INTO chat.chat_conversations (id,kind,title,task_id,created_by_user_id,created_at,updated_at,last_message_id,last_message_at,is_archived,last_message_seq) \
         VALUES ($1,'task',NULL,$2,$3,now(),now(),NULL,NULL,false,0)",
    )
    .bind(CONVERSATION_ID)
    .bind(TASK_ID)
    .bind(USER_ID)
    .execute(pool)
    .await
    .expect("seed sidebar task conversation");
    for user_id in [USER_ID, PEER_ID] {
        sqlx::query(
            "INSERT INTO chat.chat_members (conversation_id,user_id,member_role,joined_at,left_at) VALUES ($1,$2,'member',now(),NULL)",
        )
        .bind(CONVERSATION_ID)
        .bind(user_id)
        .execute(pool)
        .await
        .expect("seed sidebar member");
    }
    sqlx::query(
        "INSERT INTO app.hub_tasks (id,title,description,status,due_at,assignee_user_id,assignee_username,assignee_full_name,controller_user_id,controller_username,controller_full_name,created_by_user_id,created_by_username,created_by_full_name,created_at,updated_at,priority,reviewer_full_name,visibility_scope,assignee_user_ids,observer_user_ids) \
         VALUES ($1,'Sidebar Task','description','in_progress','2026-07-01T10:00:00Z',$2,'rust-sidebar-user','Rust Sidebar User',0,'','',$2,'rust-sidebar-user','Rust Sidebar User','2026-06-01T10:00:00Z','2026-06-02T10:00:00Z','normal','','private','[960001]','[]')",
    )
    .bind(TASK_ID)
    .bind(USER_ID)
    .execute(pool)
    .await
    .expect("seed sidebar task");
    sqlx::query(
        "INSERT INTO app.ai_bot_conversations (bot_id,user_id,conversation_id,rolling_summary,summary_until_seq,context_reset_seq,use_personal_memory,title_source,created_at,updated_at) \
         VALUES ('bot-rust-sidebar',$1,$2,'',0,0,false,'default',now(),now())",
    )
    .bind(USER_ID)
    .bind(CONVERSATION_ID)
    .execute(pool)
    .await
    .expect("seed sidebar ai mapping");
}

async fn get_conversations(store: &ChatStore, user_id: i32) -> Value {
    let mut state = AppState::test_state();
    state.store = Some(store.clone());
    let response = app(state)
        .oneshot(
            Request::builder()
                .uri("/api/v1/chat/conversations?limit=50")
                .header("x-chat-user-id", user_id.to_string())
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), 1024 * 1024)
        .await
        .expect("body");
    serde_json::from_slice(&bytes).expect("json body")
}

fn conversation_payload(body: &Value) -> &Value {
    body["items"]
        .as_array()
        .expect("items array")
        .iter()
        .find(|item| item["id"] == CONVERSATION_ID)
        .expect("sidebar task conversation in page")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conversation_sidebar_task_metadata_is_per_viewer_acl_sensitive() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;

    let participant_body = get_conversations(&store, USER_ID).await;
    let participant = conversation_payload(&participant_body);
    assert_eq!(participant["task_missing"], false);
    assert_eq!(participant["task_title"], "Sidebar Task");
    assert_eq!(participant["task_status"], "in_progress");
    assert_eq!(participant["task_assignee_full_name"], "Rust Sidebar User");
    assert_eq!(participant["task_due_at"], "2026-07-01T10:00:00Z");
    assert_eq!(participant["title"], "Задача: Sidebar Task");
    assert_eq!(participant["ai_bot_id"], "bot-rust-sidebar");

    let outsider_body = get_conversations(&store, PEER_ID).await;
    let outsider = conversation_payload(&outsider_body);
    assert_eq!(outsider["task_missing"], false);
    assert_eq!(outsider["task_title"], Value::Null);
    assert_eq!(outsider["task_status"], Value::Null);
    assert_eq!(outsider["task_assignee_full_name"], Value::Null);
    assert_eq!(outsider["task_due_at"], Value::Null);
    assert_eq!(outsider["title"], "Чат по задаче");
    assert_eq!(outsider["ai_bot_id"], Value::Null);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conversation_sidebar_marks_physically_missing_task_without_acl_confusion() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;
    sqlx::query("DELETE FROM app.hub_tasks WHERE id=$1")
        .bind(TASK_ID)
        .execute(&pool)
        .await
        .expect("delete sidebar task row");

    let body = get_conversations(&store, USER_ID).await;
    let item = conversation_payload(&body);
    assert_eq!(item["task_missing"], true);
    assert_eq!(item["task_title"], Value::Null);
    assert_eq!(item["title"], "Чат по задаче");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conversation_sidebar_file_preview_uses_exact_attachment_metadata() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;

    async fn set_file_tip(pool: &sqlx::PgPool, message_id: &str) {
        sqlx::query(
            "INSERT INTO chat.chat_messages (id,conversation_id,sender_user_id,kind,body_format,body,conversation_seq,client_message_id,reply_to_message_id,forward_from_message_id,task_id,task_preview_json,created_at,edited_at,is_deleted,deleted_at,deleted_by_user_id,deleted_reason)              VALUES ($1,$2,$3,'file','plain','',1,NULL,NULL,NULL,NULL,NULL,now(),NULL,false,NULL,NULL,NULL)",
        )
        .bind(message_id)
        .bind(CONVERSATION_ID)
        .bind(PEER_ID)
        .execute(pool)
        .await
        .expect("insert file tip message");
        sqlx::query(
            "UPDATE chat.chat_conversations SET last_message_id=$2,last_message_at=now(),last_message_seq=1,updated_at=now() WHERE id=$1",
        )
        .bind(CONVERSATION_ID)
        .bind(message_id)
        .execute(pool)
        .await
        .expect("point conversation at file tip");
    }

    async fn add_attachment(
        pool: &sqlx::PgPool,
        id: &str,
        message_id: &str,
        file_name: &str,
        media_kind: Option<&str>,
    ) {
        sqlx::query(
            "INSERT INTO chat.chat_message_attachments (id,message_id,conversation_id,storage_name,file_name,mime_type,media_kind,file_size,width,height,duration_seconds,uploaded_by_user_id,created_at)              VALUES ($1,$2,$3,$4,$5,'application/octet-stream',$6,10,NULL,NULL,NULL,$7,now())",
        )
        .bind(id)
        .bind(message_id)
        .bind(CONVERSATION_ID)
        .bind(format!("storage-{file_name}"))
        .bind(file_name)
        .bind(media_kind)
        .bind(PEER_ID)
        .execute(pool)
        .await
        .expect("insert attachment metadata");
    }

    let long_file_name = format!("{}.pdf", "x".repeat(190));
    set_file_tip(&pool, "msg-sidebar-file-one").await;
    add_attachment(
        &pool,
        "att-sidebar-file-one",
        "msg-sidebar-file-one",
        &long_file_name,
        Some("image"),
    )
    .await;
    let body = get_conversations(&store, USER_ID).await;
    assert_eq!(
        conversation_payload(&body)["last_message_preview"],
        format!("Файл: {long_file_name}")
    );

    sqlx::query(
        "UPDATE chat.chat_messages SET body='Посмотри отчёт' WHERE id='msg-sidebar-file-one'",
    )
    .execute(&pool)
    .await
    .expect("add file caption");
    let body = get_conversations(&store, USER_ID).await;
    assert_eq!(
        conversation_payload(&body)["last_message_preview"],
        "Посмотри отчёт"
    );
    sqlx::query("UPDATE chat.chat_messages SET body='' WHERE id='msg-sidebar-file-one'")
        .execute(&pool)
        .await
        .expect("clear file caption");

    sqlx::query("UPDATE chat.chat_messages SET forward_from_message_id='origin-message' WHERE id='msg-sidebar-file-one'")
        .execute(&pool)
        .await
        .expect("mark file tip as forwarded");
    let body = get_conversations(&store, USER_ID).await;
    assert_eq!(
        conversation_payload(&body)["last_message_preview"],
        format!("Переслано: Файл: {long_file_name}")
    );

    sqlx::query("DELETE FROM chat.chat_messages WHERE conversation_id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("replace file tip");
    set_file_tip(&pool, "msg-sidebar-file-many").await;
    for (id, file_name) in [
        ("att-sidebar-file-many-a", "a.xlsx"),
        ("att-sidebar-file-many-b", "b.xlsx"),
    ] {
        add_attachment(
            &pool,
            id,
            "msg-sidebar-file-many",
            file_name,
            Some("document"),
        )
        .await;
    }
    let body = get_conversations(&store, USER_ID).await;
    assert_eq!(
        conversation_payload(&body)["last_message_preview"],
        "Файлы: 2"
    );

    sqlx::query("DELETE FROM chat.chat_messages WHERE conversation_id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("replace file tip");
    set_file_tip(&pool, "msg-sidebar-sticker").await;
    add_attachment(
        &pool,
        "att-sidebar-sticker",
        "msg-sidebar-sticker",
        "sticker.webp",
        Some(" Sticker "),
    )
    .await;
    let body = get_conversations(&store, USER_ID).await;
    assert_eq!(
        conversation_payload(&body)["last_message_preview"],
        "Стикер"
    );

    sqlx::query("DELETE FROM chat.chat_messages WHERE conversation_id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("replace file tip");
    set_file_tip(&pool, "msg-sidebar-file-missing").await;
    let body = get_conversations(&store, USER_ID).await;
    assert_eq!(conversation_payload(&body)["last_message_preview"], "Файлы");

    sqlx::query("DELETE FROM chat.chat_messages WHERE conversation_id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("replace file tip");
    sqlx::query(
        "INSERT INTO chat.chat_messages (id,conversation_id,sender_user_id,kind,body_format,body,conversation_seq,client_message_id,reply_to_message_id,forward_from_message_id,task_id,task_preview_json,created_at,edited_at,is_deleted,deleted_at,deleted_by_user_id,deleted_reason)          VALUES ('msg-sidebar-task-share',$1,$2,'task_share','plain','',1,NULL,NULL,NULL,NULL,$3,now(),NULL,false,NULL,NULL,NULL)",
    )
    .bind(CONVERSATION_ID)
    .bind(PEER_ID)
    .bind(r#"{"id":"task-preview","title":"Preview Task","status":"new"}"#)
    .execute(&pool)
    .await
    .expect("insert task share tip");
    sqlx::query(
        "UPDATE chat.chat_conversations SET last_message_id='msg-sidebar-task-share',last_message_at=now(),last_message_seq=1,updated_at=now() WHERE id=$1",
    )
    .bind(CONVERSATION_ID)
    .execute(&pool)
    .await
    .expect("point conversation at task share tip");
    let body = get_conversations(&store, USER_ID).await;
    assert_eq!(
        conversation_payload(&body)["last_message_preview"],
        "Задача: Preview Task"
    );

    sqlx::query(
        "UPDATE chat.chat_messages SET task_preview_json=$1 WHERE id='msg-sidebar-task-share'",
    )
    .bind(r#"{"title":"Preview Task","status":"new"}"#)
    .execute(&pool)
    .await
    .expect("remove task id from preview snapshot");
    let body = get_conversations(&store, USER_ID).await;
    assert_eq!(
        conversation_payload(&body)["last_message_preview"],
        "Поделились задачей"
    );

    sqlx::query(
        "UPDATE chat.chat_messages SET task_preview_json=$1 WHERE id='msg-sidebar-task-share'",
    )
    .bind(r#"{"id":"task-preview","status":"new"}"#)
    .execute(&pool)
    .await
    .expect("remove task title from preview snapshot");
    let body = get_conversations(&store, USER_ID).await;
    assert_eq!(
        conversation_payload(&body)["last_message_preview"],
        "Задача: Задача"
    );

    sqlx::query(
        "UPDATE chat.chat_messages SET task_preview_json=$1 WHERE id='msg-sidebar-task-share'",
    )
    .bind(r#"{"id":123,"title":456}"#)
    .execute(&pool)
    .await
    .expect("write scalar task preview snapshot");
    let body = get_conversations(&store, USER_ID).await;
    assert_eq!(
        conversation_payload(&body)["last_message_preview"],
        "Задача: 456",
        "numeric legacy task preview scalars must use Python normalize_text coercion"
    );

    sqlx::query("DELETE FROM chat.chat_messages WHERE conversation_id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("replace task share tip");
    sqlx::query(
        "INSERT INTO chat.chat_messages (id,conversation_id,sender_user_id,kind,body_format,body,conversation_seq,client_message_id,reply_to_message_id,forward_from_message_id,task_id,task_preview_json,created_at,edited_at,is_deleted,deleted_at,deleted_by_user_id,deleted_reason)          VALUES ('msg-sidebar-deleted-forward',$1,$2,'text','plain','secret body',1,NULL,NULL,'origin-message',NULL,NULL,now(),NULL,true,now(),$2,NULL)",
    )
    .bind(CONVERSATION_ID)
    .bind(USER_ID)
    .execute(&pool)
    .await
    .expect("insert deleted forwarded tip");
    sqlx::query(
        "UPDATE chat.chat_conversations SET last_message_id='msg-sidebar-deleted-forward',last_message_at=now(),last_message_seq=1,updated_at=now() WHERE id=$1",
    )
    .bind(CONVERSATION_ID)
    .execute(&pool)
    .await
    .expect("point conversation at deleted forwarded tip");
    let body = get_conversations(&store, USER_ID).await;
    assert_eq!(
        conversation_payload(&body)["last_message_preview"],
        "Вы: Переслано: Сообщение удалено"
    );

    sqlx::query("UPDATE chat.chat_conversations SET kind='group' WHERE id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("mark conversation as group");
    sqlx::query("DELETE FROM chat.chat_messages WHERE conversation_id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("replace deleted forwarded tip");
    sqlx::query(
        "INSERT INTO chat.chat_messages (id,conversation_id,sender_user_id,kind,body_format,body,conversation_seq,client_message_id,reply_to_message_id,forward_from_message_id,task_id,task_preview_json,created_at,edited_at,is_deleted,deleted_at,deleted_by_user_id,deleted_reason)          VALUES ('msg-sidebar-empty-group',$1,$2,'text','plain','',1,NULL,NULL,'   ',NULL,NULL,now(),NULL,false,NULL,NULL,NULL)",
    )
    .bind(CONVERSATION_ID)
    .bind(USER_ID)
    .execute(&pool)
    .await
    .expect("insert empty whitespace-forwarded group tip");
    sqlx::query(
        "UPDATE chat.chat_conversations SET last_message_id='msg-sidebar-empty-group',last_message_at=now(),last_message_seq=1,updated_at=now() WHERE id=$1",
    )
    .bind(CONVERSATION_ID)
    .execute(&pool)
    .await
    .expect("point conversation at empty group tip");

    for viewer_id in [USER_ID, PEER_ID] {
        let body = get_conversations(&store, viewer_id).await;
        assert_eq!(
            conversation_payload(&body)["last_message_preview"],
            "",
            "empty group preview must remain empty for viewer {viewer_id}; whitespace-only forward id is not a forward"
        );
    }

    sqlx::query("DELETE FROM chat.chat_messages WHERE conversation_id=$1")
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("replace empty group tip");
    sqlx::query(
        "INSERT INTO chat.chat_messages (id,conversation_id,sender_user_id,kind,body_format,body,conversation_seq,client_message_id,reply_to_message_id,forward_from_message_id,task_id,task_preview_json,created_at,edited_at,is_deleted,deleted_at,deleted_by_user_id,deleted_reason)          VALUES ('msg-sidebar-group-username',$1,$2,'text','plain','group body',1,NULL,NULL,NULL,NULL,NULL,now(),NULL,false,NULL,NULL,NULL)",
    )
    .bind(CONVERSATION_ID)
    .bind(PEER_ID)
    .execute(&pool)
    .await
    .expect("insert nonempty group username tip");
    sqlx::query(
        "UPDATE chat.chat_conversations SET last_message_id='msg-sidebar-group-username',last_message_at=now(),last_message_seq=1,updated_at=now() WHERE id=$1",
    )
    .bind(CONVERSATION_ID)
    .execute(&pool)
    .await
    .expect("point conversation at group username tip");
    sqlx::query("UPDATE app.users SET full_name=NULL WHERE id=$1")
        .bind(PEER_ID)
        .execute(&pool)
        .await
        .expect("remove peer full name");

    for (username, expected) in [
        ("user-abc", "user-abc: group body"),
        ("USER-123", "group body"),
        (" user-abc ", "user-abc: group body"),
    ] {
        sqlx::query("UPDATE app.users SET username=$1 WHERE id=$2")
            .bind(username)
            .bind(PEER_ID)
            .execute(&pool)
            .await
            .expect("set peer username variant");
        let body = get_conversations(&store, USER_ID).await;
        assert_eq!(
            conversation_payload(&body)["last_message_preview"],
            expected,
            "synthetic username variant {username:?} must match Python group prefix semantics"
        );
    }

    sqlx::query("UPDATE chat.chat_messages SET forward_from_message_id=$1 WHERE id='msg-sidebar-group-username'")
        .bind("	
")
        .execute(&pool)
        .await
        .expect("set tab-newline forward id");
    let body = get_conversations(&store, USER_ID).await;
    assert_eq!(
        conversation_payload(&body)["last_message_preview"],
        "user-abc: group body",
        "tab/newline-only forward id must not count as a forward"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conversation_sidebar_text_preview_uses_python_180_char_boundary() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;

    for body_len in [179usize, 180, 181] {
        let message_id = format!("msg-sidebar-text-boundary-{body_len}");
        let body_text = "я".repeat(body_len);
        sqlx::query("DELETE FROM chat.chat_messages WHERE conversation_id=$1")
            .bind(CONVERSATION_ID)
            .execute(&pool)
            .await
            .expect("replace text boundary tip");
        sqlx::query(
            "INSERT INTO chat.chat_messages (id,conversation_id,sender_user_id,kind,body_format,body,conversation_seq,client_message_id,reply_to_message_id,forward_from_message_id,task_id,task_preview_json,created_at,edited_at,is_deleted,deleted_at,deleted_by_user_id,deleted_reason) \
             VALUES ($1,$2,$3,'text','plain',$4,1,NULL,NULL,NULL,NULL,NULL,now(),NULL,false,NULL,NULL,NULL)",
        )
        .bind(&message_id)
        .bind(CONVERSATION_ID)
        .bind(USER_ID)
        .bind(&body_text)
        .execute(&pool)
        .await
        .expect("insert text boundary tip");
        sqlx::query(
            "UPDATE chat.chat_conversations SET last_message_id=$1,last_message_at=now(),last_message_seq=1,updated_at=now() WHERE id=$2",
        )
        .bind(&message_id)
        .bind(CONVERSATION_ID)
        .execute(&pool)
        .await
        .expect("point conversation at text boundary tip");

        let body = get_conversations(&store, USER_ID).await;
        let expected_body = "я".repeat(body_len.min(180));
        assert_eq!(
            conversation_payload(&body)["last_message_preview"],
            format!("Вы: {expected_body}"),
            "body length {body_len} must truncate exactly like Python without ellipsis"
        );
    }

    sqlx::query("UPDATE chat.chat_messages SET body='   ' WHERE id='msg-sidebar-text-boundary-181'")
        .execute(&pool)
        .await
        .expect("make direct own body whitespace-only");
    let body = get_conversations(&store, USER_ID).await;
    assert_eq!(
        conversation_payload(&body)["last_message_preview"],
        "Вы",
        "direct own whitespace-only preview must use the Python fallback"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn realtime_conversation_summary_loader_preserves_per_viewer_task_acl() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Some((store, pool)) = fixture().await else {
        return;
    };
    reset(&pool).await;

    let summaries = store
        .load_conversation_summaries_for_users(
            CONVERSATION_ID,
            &[i64::from(USER_ID), i64::from(PEER_ID)],
        )
        .await
        .expect("load per-viewer summaries");
    let participant = summaries
        .get(&i64::from(USER_ID))
        .expect("participant summary");
    let outsider = summaries
        .get(&i64::from(PEER_ID))
        .expect("outsider summary");
    assert_eq!(participant.task_title.as_deref(), Some("Sidebar Task"));
    assert_eq!(participant.ai_bot_id.as_deref(), Some("bot-rust-sidebar"));
    assert!(!participant.task_missing);
    assert_eq!(outsider.task_title, None);
    assert_eq!(outsider.ai_bot_id, None);
    assert!(!outsider.task_missing);
}
