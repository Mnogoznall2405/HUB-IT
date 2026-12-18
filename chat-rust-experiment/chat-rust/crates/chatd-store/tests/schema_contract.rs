#![forbid(unsafe_code)]

use chatd_store::{ChatStore, StoreError};

const LEGACY_DATABASE: &str = "hubit_chat_rust_legacy_schema_test";
static FIXTURE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn database_url(base: &str, database: &str) -> String {
    let Some((prefix, _)) = base.rsplit_once('/') else {
        panic!("test database URL has no database path");
    };
    format!("{prefix}/{database}")
}

async fn ensure_legacy_database(base_url: &str) -> sqlx::PgPool {
    let admin = sqlx::PgPool::connect(&database_url(base_url, "postgres"))
        .await
        .expect("isolated admin database must be reachable when schema test database URL is set");
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname=$1)")
            .bind(LEGACY_DATABASE)
            .fetch_one(&admin)
            .await
            .expect("must inspect isolated legacy schema database");
    if !exists {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "CREATE DATABASE {LEGACY_DATABASE}"
        )))
        .execute(&admin)
        .await
        .expect("must create isolated legacy schema database");
    }
    sqlx::PgPool::connect(&database_url(base_url, LEGACY_DATABASE))
        .await
        .expect("isolated legacy schema database must be reachable")
}

async fn reset_legacy_schema(pool: &sqlx::PgPool) {
    for query in [
        "DROP TABLE IF EXISTS app.ai_pending_actions CASCADE",
        "DROP TABLE IF EXISTS app.mail_send_idempotency CASCADE",
        "DROP TABLE IF EXISTS app.task_delegate_user_links CASCADE",
        "DROP TABLE IF EXISTS app.department_memberships CASCADE",
        "DROP TABLE IF EXISTS app.hub_tasks CASCADE",
        "DROP TABLE IF EXISTS app.mobile_biometric_credentials CASCADE",
        "DROP TABLE IF EXISTS app.trusted_devices CASCADE",
        "DROP TABLE IF EXISTS app.sessions CASCADE",
        "DROP TABLE IF EXISTS app.users CASCADE",
        "DROP TABLE IF EXISTS system.auth_runtime_items CASCADE",
        "DROP SCHEMA IF EXISTS app CASCADE",
        "DROP SCHEMA IF EXISTS system CASCADE",
        "CREATE SCHEMA app",
        "CREATE SCHEMA system",
        "CREATE TABLE app.users (id integer PRIMARY KEY, username varchar(50), full_name varchar(255), email varchar(255), mailbox_email varchar(255), mailbox_login varchar(255), avatar_url varchar(512), role varchar(20), is_active boolean, use_custom_permissions boolean, custom_permissions_json text, department varchar(255), job_title varchar(255))",
        "CREATE TABLE app.sessions (session_id varchar(64) PRIMARY KEY, user_id integer, status varchar(32), is_active boolean, trusted_device_id varchar(64), client_device_key_hash varchar(64), login_network_zone varchar(16), ip_address varchar(128), last_seen_at timestamptz, created_at timestamptz, expires_at timestamptz)",
        "CREATE TABLE app.trusted_devices (id varchar(64) PRIMARY KEY, user_id integer, is_active boolean, revoked_at timestamptz, expires_at timestamptz)",
        "CREATE TABLE app.mobile_biometric_credentials (user_id integer, client_device_key_hash varchar(64), is_active boolean, revoked_at timestamptz)",
        "CREATE TABLE system.auth_runtime_items (namespace varchar(64), item_key varchar(512), expires_at timestamptz, PRIMARY KEY(namespace,item_key))",
        "CREATE TABLE app.hub_tasks (id text PRIMARY KEY, title text, status text, assignee_full_name text, due_at text, completed_at text, reviewed_at text, submitted_at text, updated_at text, created_at text, assignee_user_id integer, assignee_user_ids text, created_by_user_id integer, controller_user_id integer, observer_user_ids text, department_id varchar(64), visibility_scope varchar(32))",
        "CREATE TABLE app.department_memberships (user_id integer, department_id varchar(64), role varchar(32), is_active boolean)",
        "CREATE TABLE app.task_delegate_user_links (owner_user_id integer, delegate_user_id integer, is_active boolean)",
        "CREATE TABLE app.ai_pending_actions (id varchar(64) PRIMARY KEY, action_type varchar(64), status varchar(24), conversation_id varchar(36), message_id varchar(36), requester_user_id integer, database_id varchar(128), preview_json text, result_json text, error_text text, expires_at timestamptz, executed_by_user_id integer, created_at timestamptz, updated_at timestamptz)",
        "CREATE TABLE app.mail_send_idempotency (user_id integer, idempotency_key varchar(128), status varchar(16), response_json text)",
    ] {
        sqlx::query(query)
            .execute(pool)
            .await
            .expect("reset app runtime schema fixture");
    }
    for table in [
        "chat_message_pins",
        "chat_poll_votes",
        "chat_message_reactions",
        "chat_message_reads",
        "chat_group_permissions",
        "chat_group_restrictions",
        "chat_group_limits",
        "chat_group_settings",
        "chat_message_attachments",
        "chat_message_mentions",
        "chat_conversation_user_state",
        "chat_event_outbox",
        "chat_messages",
        "chat_members",
        "chat_conversations",
    ] {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP TABLE IF EXISTS public.{table} CASCADE"
        )))
        .execute(pool)
        .await
        .expect("drop legacy schema fixture table");
    }
    for query in [
        "CREATE TABLE public.chat_conversations (id varchar(64) PRIMARY KEY, kind varchar(32) NOT NULL, title varchar(255), avatar_url text, task_id varchar(64), is_archived boolean NOT NULL DEFAULT false, last_message_seq bigint NOT NULL DEFAULT 0, last_message_id varchar(64), last_message_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), pinned_message_id varchar(64), pinned_at timestamptz)",
        "CREATE TABLE public.chat_members (conversation_id varchar(64) NOT NULL, user_id integer NOT NULL, member_role varchar(32), joined_at timestamptz, left_at timestamptz)",
        "CREATE TABLE public.chat_messages (id varchar(64) PRIMARY KEY, conversation_id varchar(64) NOT NULL, sender_user_id integer NOT NULL, kind varchar(32) NOT NULL, body_format varchar(16), body text, conversation_seq bigint, client_message_id varchar(128), reply_to_message_id varchar(64), forward_from_message_id varchar(64), task_id varchar(64), task_preview_json text, created_at timestamptz, edited_at timestamptz, is_deleted boolean, deleted_at timestamptz, deleted_by_user_id integer, deleted_reason text)",
        "CREATE TABLE public.chat_event_outbox (id serial PRIMARY KEY, event_type varchar(128) NOT NULL, target_scope varchar(32), target_user_id integer, conversation_id varchar(64), message_id varchar(64), payload_json text, dedupe_key varchar(255), status varchar(32), attempt_count integer, next_attempt_at timestamptz, last_error text, created_at timestamptz, updated_at timestamptz)",
        "CREATE TABLE public.chat_conversation_user_state (conversation_id varchar(64) NOT NULL, user_id integer NOT NULL, last_read_message_id varchar(64), last_read_seq bigint, last_read_at timestamptz, unread_count integer, unread_mention_count integer, is_pinned boolean NOT NULL DEFAULT false, is_muted boolean NOT NULL DEFAULT false, muted_until timestamptz, is_archived boolean NOT NULL DEFAULT false, opened_at timestamptz, updated_at timestamptz)",
        "CREATE TABLE public.chat_message_mentions (message_id varchar(64) NOT NULL, conversation_id varchar(64), user_id integer NOT NULL, created_at timestamptz)",
        "CREATE TABLE public.chat_message_attachments (id varchar(64) PRIMARY KEY, message_id varchar(64) NOT NULL, conversation_id varchar(64), file_name varchar(255), mime_type varchar(128), media_kind varchar(32), file_size integer, width integer, height integer, duration_seconds integer, created_at timestamptz)",
        "CREATE TABLE public.chat_group_settings (conversation_id varchar(64) PRIMARY KEY, posting_policy varchar(32) NOT NULL DEFAULT 'all')",
        "CREATE TABLE public.chat_group_limits (conversation_id varchar(64) PRIMARY KEY, slow_mode_seconds integer NOT NULL DEFAULT 0)",
        "CREATE TABLE public.chat_group_restrictions (conversation_id varchar(64) NOT NULL, user_id integer NOT NULL, restricted_until timestamptz)",
        "CREATE TABLE public.chat_group_permissions (conversation_id varchar(64) PRIMARY KEY, members_send_files boolean NOT NULL DEFAULT true)",
        "CREATE TABLE public.chat_message_reads (id serial PRIMARY KEY, conversation_id varchar(64) NOT NULL, user_id integer NOT NULL, message_id varchar(64) NOT NULL, read_at timestamptz NOT NULL DEFAULT now())",
        "CREATE TABLE public.chat_message_reactions (id serial PRIMARY KEY, message_id varchar(64) NOT NULL, conversation_id varchar(64) NOT NULL, user_id integer NOT NULL, emoji varchar(32) NOT NULL, created_at timestamptz NOT NULL DEFAULT now())",
        "CREATE TABLE public.chat_poll_votes (id varchar(64) PRIMARY KEY, message_id varchar(64) NOT NULL, conversation_id varchar(64) NOT NULL, user_id integer NOT NULL, option_index integer NOT NULL, created_at timestamptz NOT NULL DEFAULT now())",
        "CREATE TABLE public.chat_message_pins (conversation_id varchar(64) NOT NULL, message_id varchar(64) NOT NULL, pinned_by_user_id integer, pinned_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (conversation_id, message_id))",
        "CREATE UNIQUE INDEX idx_chat_messages_conversation_sender_client_message ON public.chat_messages(conversation_id, sender_user_id, client_message_id)",
        "CREATE UNIQUE INDEX idx_chat_messages_conversation_seq ON public.chat_messages(conversation_id, conversation_seq)",
        "CREATE UNIQUE INDEX idx_chat_event_outbox_dedupe_key ON public.chat_event_outbox(dedupe_key)",
        "CREATE UNIQUE INDEX idx_chat_conversation_user_state_conversation_user ON public.chat_conversation_user_state(conversation_id, user_id)",
        "CREATE UNIQUE INDEX idx_chat_message_mentions_message_user ON public.chat_message_mentions(message_id, user_id)",
    ] {
        sqlx::query(query)
            .execute(pool)
            .await
            .expect("create legacy schema fixture");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn legacy_public_unique_indexes_and_required_columns_define_write_readiness() {
    let _fixture_guard = FIXTURE_LOCK.lock().await;
    let Ok(base_url) = std::env::var("CHAT_RUST_TEST_DATABASE_URL") else {
        return;
    };
    if !base_url.contains("hubit_chat_rust_test") {
        panic!("schema contract test refuses non-isolated database URL");
    }
    let pool = ensure_legacy_database(&base_url).await;
    reset_legacy_schema(&pool).await;

    let store = ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2)
        .await
        .expect("legacy unique indexes satisfy write readiness");
    assert_eq!(store.schema().as_str(), "public");

    sqlx::query("DROP INDEX public.idx_chat_messages_conversation_sender_client_message")
        .execute(&pool)
        .await
        .expect("drop canonical client dedupe index");
    sqlx::query(
        "CREATE UNIQUE INDEX idx_chat_messages_conversation_sender_client_message \
         ON public.chat_messages(sender_user_id, conversation_id, client_message_id)",
    )
    .execute(&pool)
    .await
    .expect("create reordered but equivalent client dedupe index");
    ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2)
        .await
        .expect("unique key column order is not a correctness requirement");

    reset_legacy_schema(&pool).await;
    sqlx::query("ALTER TABLE public.chat_messages DROP COLUMN body_format")
        .execute(&pool)
        .await
        .expect("drop required write column");
    let error = match ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2).await {
        Ok(_) => panic!("missing body_format must fail closed"),
        Err(error) => error,
    };
    assert!(
        matches!(error, StoreError::SchemaContractMissing(ref detail) if detail.contains("chat_messages.body_format")),
        "unexpected readiness error: {error}"
    );

    reset_legacy_schema(&pool).await;
    sqlx::query("ALTER TABLE public.chat_messages ALTER COLUMN conversation_seq TYPE integer")
        .execute(&pool)
        .await
        .expect("change critical sequence column type");
    let error = match ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2).await {
        Ok(_) => panic!("wrong conversation_seq type must fail closed"),
        Err(error) => error,
    };
    assert!(
        matches!(error, StoreError::SchemaContractMissing(ref detail) if detail.contains("chat_messages.conversation_seq expected bigint")),
        "unexpected readiness error: {error}"
    );

    reset_legacy_schema(&pool).await;
    sqlx::query(
        "ALTER TABLE public.chat_message_attachments ALTER COLUMN media_kind TYPE integer USING NULL::integer",
    )
    .execute(&pool)
    .await
    .expect("change attachment media_kind column type");
    let error = match ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2).await {
        Ok(_) => panic!("wrong attachment media_kind type must fail closed"),
        Err(error) => error,
    };
    assert!(
        matches!(error, StoreError::SchemaContractMissing(ref detail) if detail.contains("chat_message_attachments.media_kind expected text-compatible")),
        "unexpected readiness error: {error}"
    );

    reset_legacy_schema(&pool).await;
    sqlx::query("ALTER TABLE public.chat_conversation_user_state DROP COLUMN is_muted")
        .execute(&pool)
        .await
        .expect("drop required sidebar state column");
    let error = match ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2).await {
        Ok(_) => panic!("missing conversation state is_muted must fail closed"),
        Err(error) => error,
    };
    assert!(
        matches!(error, StoreError::SchemaContractMissing(ref detail) if detail.contains("chat_conversation_user_state.is_muted")),
        "unexpected readiness error: {error}"
    );

    reset_legacy_schema(&pool).await;
    sqlx::query("DROP TABLE public.chat_message_reads")
        .execute(&pool)
        .await
        .expect("drop required read receipts table");
    let error = match ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2).await {
        Ok(_) => panic!("missing chat_message_reads must fail closed"),
        Err(error) => error,
    };
    assert!(
        matches!(error, StoreError::SchemaContractMissing(ref detail) if detail.contains("table public.chat_message_reads")),
        "unexpected readiness error: {error}"
    );

    reset_legacy_schema(&pool).await;
    sqlx::query(
        "ALTER TABLE public.chat_conversation_user_state ALTER COLUMN muted_until TYPE timestamp",
    )
    .execute(&pool)
    .await
    .expect("change muted_until to legacy timestamp without time zone");
    let error = match ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2).await {
        Ok(_) => panic!("timestamp without time zone muted_until must fail closed"),
        Err(error) => error,
    };
    assert!(
        matches!(error, StoreError::SchemaContractMissing(ref detail) if detail.contains("chat_conversation_user_state.muted_until expected timestamp with time zone")),
        "unexpected readiness error: {error}"
    );

    reset_legacy_schema(&pool).await;
    sqlx::query("ALTER TABLE public.chat_message_attachments ALTER COLUMN file_size TYPE bigint")
        .execute(&pool)
        .await
        .expect("change attachment file_size type");
    let error = match ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2).await {
        Ok(_) => panic!("wrong attachment file_size type must fail closed"),
        Err(error) => error,
    };
    assert!(
        matches!(error, StoreError::SchemaContractMissing(ref detail) if detail.contains("chat_message_attachments.file_size expected integer")),
        "unexpected readiness error: {error}"
    );

    reset_legacy_schema(&pool).await;
    sqlx::query("DROP INDEX public.idx_chat_messages_conversation_seq")
        .execute(&pool)
        .await
        .expect("drop required conversation sequence unique index");
    let error = match ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2).await {
        Ok(_) => panic!("missing conversation sequence unique key must fail closed"),
        Err(error) => error,
    };
    assert!(
        matches!(error, StoreError::SchemaContractMissing(ref detail) if detail.contains("unique constraint public.chat_messages(conversation_id,conversation_seq)")),
        "unexpected readiness error: {error}"
    );

    reset_legacy_schema(&pool).await;
    sqlx::query("ALTER TABLE public.chat_message_pins DROP COLUMN pinned_at")
        .execute(&pool)
        .await
        .expect("drop optional pins ordering column");
    let error = match ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2).await {
        Ok(_) => panic!("existing pins table without pinned_at must fail closed"),
        Err(error) => error,
    };
    assert!(
        matches!(error, StoreError::SchemaContractMissing(ref detail) if detail.contains("chat_message_pins.pinned_at")),
        "unexpected readiness error: {error}"
    );

    reset_legacy_schema(&pool).await;
    sqlx::query("ALTER TABLE app.users DROP COLUMN mailbox_email")
        .execute(&pool)
        .await
        .expect("drop required direct-search user column");
    let error = match ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2).await {
        Ok(_) => panic!("missing app user mailbox_email must fail closed"),
        Err(error) => error,
    };
    assert!(
        matches!(error, StoreError::SchemaContractMissing(ref detail) if detail.contains("app.users.mailbox_email")),
        "unexpected readiness error: {error}"
    );

    reset_legacy_schema(&pool).await;
    sqlx::query("ALTER TABLE app.hub_tasks ALTER COLUMN due_at TYPE timestamptz USING NULL")
        .execute(&pool)
        .await
        .expect("change hub task due_at away from canonical text storage");
    let error = match ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2).await {
        Ok(_) => panic!("timestamptz hub task due_at must fail closed"),
        Err(error) => error,
    };
    assert!(
        matches!(error, StoreError::SchemaContractMissing(ref detail) if detail.contains("app.hub_tasks.due_at expected text-compatible")),
        "unexpected readiness error: {error}"
    );

    reset_legacy_schema(&pool).await;
    sqlx::query("ALTER TABLE app.sessions DROP COLUMN expires_at")
        .execute(&pool)
        .await
        .expect("drop required app session expiry column");
    let error = match ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2).await {
        Ok(_) => panic!("missing app session expiry column must fail closed"),
        Err(error) => error,
    };
    assert!(
        matches!(error, StoreError::SchemaContractMissing(ref detail) if detail.contains("app.sessions.expires_at")),
        "unexpected readiness error: {error}"
    );

    reset_legacy_schema(&pool).await;
    sqlx::query("ALTER TABLE app.users DROP CONSTRAINT users_pkey")
        .execute(&pool)
        .await
        .expect("drop app user primary key");
    let error = match ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2).await {
        Ok(_) => panic!("missing app user unique identity must fail closed"),
        Err(error) => error,
    };
    assert!(
        matches!(error, StoreError::SchemaContractMissing(ref detail) if detail.contains("unique constraint app.users(id)")),
        "unexpected readiness error: {error}"
    );

    reset_legacy_schema(&pool).await;
    sqlx::query("DROP TABLE public.chat_message_pins")
        .execute(&pool)
        .await
        .expect("drop optional legacy pins table");
    ChatStore::connect(&database_url(&base_url, LEGACY_DATABASE), 2)
        .await
        .expect("missing optional chat_message_pins uses legacy single-pin fallback");
}
