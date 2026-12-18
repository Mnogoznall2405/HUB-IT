#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use chatd_core::domain::ChatSchema;
use sqlx::postgres::PgPoolOptions;
use sqlx::{Executor, PgConnection, PgPool, Row};
use thiserror::Error;

mod delivery;
mod folders;
mod group_push;
mod message_delete;
mod message_edit;
mod send;
mod task_metadata;

pub use delivery::DeliveryStateApplication;
pub use folders::OwnedFolder;
pub use message_delete::{DeleteMessageInput, DeletedMessage};
pub use message_edit::{EditMessageInput, EditedMessage};
pub use send::{SendMessageInput, SenderDisplay, SentMessage};

#[derive(Debug, Error)]
pub enum StoreError {
    #[error(transparent)]
    Sqlx(#[from] sqlx::Error),
    #[error(
        "chat schema not found: expected chat.chat_conversations or public.chat_conversations"
    )]
    SchemaNotFound,
    #[error("chat schema write contract missing: {0}")]
    SchemaContractMissing(String),
    #[error("Conversation not found")]
    ConversationNotFound,
    #[error("Conversation access denied")]
    ConversationAccessDenied,
    #[error("Message not found")]
    MessageNotFound,
    #[error("before_message_id and after_message_id cannot be used together")]
    ConflictingHistoryAnchors,
    #[error("{0}")]
    Validation(String),
    #[error("{0}")]
    WriteForbidden(String),
    #[error("Quoted message not found")]
    QuotedMessageNotFound,
    #[error("Медленный режим: следующее сообщение можно отправить через {retry_after_seconds} с")]
    SlowMode { retry_after_seconds: i64 },
    #[error("duplicate client_message_id conflict but existing message was not found")]
    DuplicateResolutionFailed,
}

impl StoreError {
    pub fn is_infrastructure(&self) -> bool {
        match self {
            Self::SchemaNotFound
            | Self::SchemaContractMissing(_)
            | Self::ConversationNotFound
            | Self::ConversationAccessDenied
            | Self::MessageNotFound
            | Self::ConflictingHistoryAnchors
            | Self::Validation(_)
            | Self::WriteForbidden(_)
            | Self::QuotedMessageNotFound
            | Self::SlowMode { .. }
            | Self::DuplicateResolutionFailed => false,
            Self::Sqlx(error) => match error {
                sqlx::Error::Io(_)
                | sqlx::Error::Tls(_)
                | sqlx::Error::PoolTimedOut
                | sqlx::Error::PoolClosed
                | sqlx::Error::WorkerCrashed => true,
                sqlx::Error::Database(database_error) => {
                    database_error.code().is_some_and(|code| {
                        code.starts_with("08")
                            || matches!(code.as_ref(), "53300" | "55P03" | "57014")
                    })
                }
                _ => false,
            },
        }
    }
}

#[derive(Clone)]
pub struct ChatStore {
    pub(crate) pool: PgPool,
    pub(crate) schema: ChatSchema,
    pub(crate) group_push_preferences: Option<sqlx::SqlitePool>,
    lab_delivery_lane: bool,
    lab_python_relay: bool,
    internal_cidrs: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct PersistedAuthState {
    pub user_exists: bool,
    pub user_active: bool,
    pub username: String,
    pub role: String,
    pub session_exists: bool,
    pub session_owner_matches: bool,
    pub session_active: bool,
    pub jti_revoked: bool,
    pub token_device_valid: bool,
}

impl Default for PersistedAuthState {
    fn default() -> Self {
        Self {
            user_exists: false,
            user_active: false,
            username: String::new(),
            role: String::new(),
            session_exists: false,
            session_owner_matches: false,
            session_active: false,
            jti_revoked: false,
            token_device_valid: true,
        }
    }
}

fn normalize_ip_value(value: &str) -> Option<IpAddr> {
    let raw = value.trim().trim_matches('"').trim_matches('\'').trim();
    if raw.is_empty() {
        return None;
    }
    if raw.starts_with('[') {
        if let Some(end) = raw.find(']') {
            if let Ok(ip) = raw[1..end].trim().parse::<IpAddr>() {
                return Some(ip);
            }
        }
    }
    if let Ok(ip) = raw.parse::<IpAddr>() {
        return Some(ip);
    }
    if raw.matches(':').count() == 1 {
        let (host, port) = raw.rsplit_once(':')?;
        if !port.is_empty() && port.chars().all(|ch| ch.is_ascii_digit()) {
            return host.parse::<IpAddr>().ok();
        }
    }
    None
}

fn ip_matches_cidr(ip: IpAddr, cidr: &str) -> bool {
    let (network_raw, prefix_raw) = cidr.trim().split_once('/').unwrap_or((cidr.trim(), ""));
    let Ok(network) = network_raw.parse::<IpAddr>() else {
        return false;
    };
    let (ip_octets, network_octets, max_bits) = match (ip, network) {
        (IpAddr::V4(ip), IpAddr::V4(network)) => {
            (ip.octets().to_vec(), network.octets().to_vec(), 32_u8)
        }
        (IpAddr::V6(ip), IpAddr::V6(network)) => {
            (ip.octets().to_vec(), network.octets().to_vec(), 128_u8)
        }
        _ => return false,
    };
    let bits = if prefix_raw.is_empty() {
        max_bits
    } else {
        match prefix_raw.parse::<u8>() {
            Ok(value) if value <= max_bits => value,
            _ => return false,
        }
    };
    let full_bytes = usize::from(bits / 8);
    let remaining_bits = bits % 8;
    if ip_octets[..full_bytes] != network_octets[..full_bytes] {
        return false;
    }
    if remaining_bits == 0 {
        return true;
    }
    let shift = 8 - remaining_bits;
    (ip_octets[full_bytes] >> shift) == (network_octets[full_bytes] >> shift)
}

fn ip_in_cidrs(ip_value: Option<&String>, cidrs: &[String]) -> bool {
    let Some(ip) = ip_value.and_then(|value| normalize_ip_value(value)) else {
        return false;
    };
    cidrs.iter().any(|cidr| ip_matches_cidr(ip, cidr))
}

type ReadStateKey = (String, i64);
type ReadStateValue = (
    i64,
    Option<sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>>,
);
type GroupStateValue = (
    Option<String>,
    i32,
    bool,
    Option<bool>,
    Option<sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>>,
);

#[derive(Debug, Clone)]
pub struct ConversationCursor {
    pub pinned_rank: i32,
    pub archived: bool,
    pub last_message_at: Option<sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>>,
    pub id: String,
}

#[derive(Debug, Clone)]
pub struct ConversationMember {
    pub user_id: i64,
    pub username: String,
    pub full_name: Option<String>,
    pub department: Option<String>,
    pub job_title: Option<String>,
    pub role: String,
    pub is_active: bool,
    pub avatar_url: Option<String>,
    pub member_role: String,
    pub joined_at: sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>,
    pub session_last_seen_at: Option<sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>>,
    pub session_online: bool,
}

#[derive(Debug, Clone, Default)]
pub struct MessageAttachmentPreview {
    pub count: i64,
    pub first_file_name: Option<String>,
    pub first_media_kind: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ConversationListItem {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub avatar_url: Option<String>,
    pub task_id: Option<String>,
    pub task_missing: bool,
    pub task_title: Option<String>,
    pub task_status: Option<String>,
    pub task_assignee_full_name: Option<String>,
    pub task_due_at: Option<String>,
    pub task_completed_at: Option<String>,
    pub ai_bot_id: Option<String>,
    pub created_at: sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>,
    pub updated_at: sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>,
    pub last_message_at: Option<sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>>,
    pub last_message_id: Option<String>,
    pub last_message_seq: i64,
    pub viewer_last_read_seq: i64,
    pub last_message_preview: String,
    pub last_message_kind: String,
    pub last_message_is_own: bool,
    pub last_message_sender_user_id: Option<i64>,
    pub last_message_is_deleted: bool,
    pub last_message_attachment_preview: MessageAttachmentPreview,
    pub last_message_forward_from_message_id: Option<String>,
    pub last_message_task_preview_json: Option<String>,
    pub last_message_exists: bool,
    pub last_message_created_at: Option<sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>>,
    pub last_message_conversation_seq: i64,
    pub last_message_delivery_status: Option<&'static str>,
    pub unread_count: i32,
    pub unread_mention_count: i32,
    pub member_count: i64,
    pub is_pinned: bool,
    pub is_muted: bool,
    pub muted_until: Option<sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>>,
    pub is_archived: bool,
    pub pinned_message_id: Option<String>,
    pub pinned_at: Option<sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>>,
    pub viewer_member_role: String,
    pub pinned_rank: i32,
    pub conversation_archived: bool,
    pub posting_policy: Option<String>,
    pub slow_mode_seconds: Option<i32>,
    pub members_send_files: Option<bool>,
    pub viewer_restricted: Option<bool>,
    pub viewer_restricted_until: Option<sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>>,
    pub members: Arc<Vec<ConversationMember>>,
}

#[derive(Debug, Clone)]
pub struct ConversationListPage {
    pub items: Vec<ConversationListItem>,
    pub has_more: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InboxSnapshot {
    pub messages_unread_total: i64,
    pub conversations_unread: i64,
    pub mentions_unread_total: i64,
    pub muted_conversation_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct UnreadSummary {
    pub messages_unread_total: i64,
    pub conversations_unread: i64,
    pub mentions_unread_total: i64,
}

type UtcDateTime = sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>;

#[derive(Debug, Clone)]
pub struct ThreadMessage {
    pub id: String,
    pub conversation_id: String,
    pub sender_user_id: i64,
    pub kind: String,
    pub body: String,
    pub reply_to_message_id: Option<String>,
    pub task_id: Option<String>,
    pub task_preview_json: Option<String>,
    pub created_at: UtcDateTime,
    pub edited_at: Option<UtcDateTime>,
    pub forward_from_message_id: Option<String>,
    pub client_message_id: Option<String>,
    pub conversation_seq: i64,
    pub is_deleted: bool,
    pub deleted_at: Option<UtcDateTime>,
    pub deleted_by_user_id: Option<i64>,
    pub deleted_reason: Option<String>,
    pub body_format: String,
}

#[derive(Debug, Clone)]
pub struct ThreadAttachment {
    pub id: String,
    pub message_id: String,
    pub conversation_id: String,
    pub file_name: String,
    pub mime_type: Option<String>,
    pub media_kind: Option<String>,
    pub file_size: i64,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub duration_seconds: Option<i32>,
    pub created_at: UtcDateTime,
}

#[derive(Debug, Clone)]
pub struct ThreadReaction {
    pub message_id: String,
    pub user_id: i64,
    pub emoji: String,
}

#[derive(Debug, Clone)]
pub struct ThreadUserRef {
    pub user_id: i64,
    pub username: String,
    pub full_name: Option<String>,
    pub department: Option<String>,
    pub job_title: Option<String>,
    pub role: String,
    pub is_active: bool,
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ThreadPollVote {
    pub message_id: String,
    pub user_id: i64,
    pub option_index: i32,
}

#[derive(Debug, Clone)]
pub struct ThreadActionCard {
    pub id: String,
    pub action_type: String,
    pub status: String,
    pub conversation_id: String,
    pub message_id: Option<String>,
    pub requester_user_id: i64,
    pub database_id: Option<String>,
    pub preview_json: String,
    pub result_json: String,
    pub error_text: Option<String>,
    pub expires_at: UtcDateTime,
    pub executed_by_user_id: Option<i64>,
    pub created_at: UtcDateTime,
    pub updated_at: UtcDateTime,
}

#[derive(Debug, Clone)]
pub struct ThreadReadState {
    pub user_id: i64,
    pub last_read_message_id: Option<String>,
    pub last_read_at: Option<UtcDateTime>,
    pub last_read_seq: i64,
}

#[derive(Debug, Clone)]
pub struct ThreadMessageRead {
    pub message_id: String,
    pub user_id: i64,
    pub read_at: UtcDateTime,
}

#[derive(Debug, Clone)]
pub struct ThreadHistoryPage {
    pub conversation_id: String,
    pub conversation_kind: String,
    pub items: Vec<ThreadMessage>,
    pub has_older: bool,
    pub has_newer: bool,
    pub cursor_invalid: bool,
    pub older_cursor_message_id: Option<String>,
    pub newer_cursor_message_id: Option<String>,
    pub viewer_last_read_message_id: Option<String>,
    pub viewer_last_read_at: Option<UtcDateTime>,
    pub members: Vec<ConversationMember>,
    pub states: Vec<ThreadReadState>,
    pub reads: Vec<ThreadMessageRead>,
    pub read_count_overrides: HashMap<String, usize>,
    pub attachments: Vec<ThreadAttachment>,
    pub reactions: Vec<ThreadReaction>,
    pub reference_messages: Vec<ThreadMessage>,
    pub reference_attachments: Vec<ThreadAttachment>,
    pub reference_users: Vec<ThreadUserRef>,
    pub poll_votes: Vec<ThreadPollVote>,
    pub action_cards: Vec<ThreadActionCard>,
    pub lightweight: bool,
}

#[derive(Debug, Clone)]
pub struct ThreadBootstrapPage {
    pub history: ThreadHistoryPage,
    pub initial_anchor_mode: String,
    pub initial_anchor_message_id: Option<String>,
    pub pinned_message_id: Option<String>,
    pub pinned_message_ids: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ThreadHydratePage {
    pub items: Vec<ThreadMessage>,
    pub members: Vec<ConversationMember>,
    pub states: Vec<ThreadReadState>,
    pub reads: Vec<ThreadMessageRead>,
    pub reactions: Vec<ThreadReaction>,
    pub action_cards: Vec<ThreadActionCard>,
}

#[derive(Debug, Clone)]
pub struct MessageEnrichmentPage {
    pub page: ThreadHistoryPage,
    pub member_user_ids: Vec<i64>,
    pub conversation_task_id: Option<String>,
}

struct ThreadPageRequest<'a> {
    viewer_user_id: i64,
    conversation_id: &'a str,
    conversation_kind: String,
    messages: Vec<ThreadMessage>,
    has_older: bool,
    has_newer: bool,
    cursor_invalid: bool,
    lightweight: bool,
    extra_reference_ids: &'a [String],
}

impl ChatStore {
    pub async fn connect(database_url: &str, max_connections: u32) -> Result<Self, StoreError> {
        let pool = PgPoolOptions::new()
            .max_connections(max_connections.max(1))
            .acquire_timeout(Duration::from_secs(5))
            .after_connect(|conn, _meta| {
                Box::pin(async move {
                    conn.execute(
                        "SET statement_timeout = '15s'; \
                         SET lock_timeout = '3s'; \
                         SET idle_in_transaction_session_timeout = '30s'; \
                         SET application_name = 'hubit-chat-rust'",
                    )
                    .await?;
                    Ok(())
                })
            })
            .connect(database_url)
            .await?;
        let schema = detect_chat_schema(&pool).await?;
        validate_write_schema_contract(&pool, schema).await?;
        Ok(Self {
            pool,
            schema,
            group_push_preferences: None,
            lab_delivery_lane: false,
            lab_python_relay: false,
            internal_cidrs: vec!["10.0.0.0/8".to_string()],
        })
    }

    pub fn with_lab_delivery_lane(mut self) -> Self {
        self.lab_delivery_lane = true;
        self
    }

    pub fn with_lab_python_relay(mut self) -> Self {
        self.lab_python_relay = true;
        self
    }

    pub fn with_internal_cidrs(mut self, cidrs: Vec<String>) -> Self {
        if !cidrs.is_empty() {
            self.internal_cidrs = cidrs;
        }
        self
    }

    pub fn schema(&self) -> ChatSchema {
        self.schema
    }

    pub async fn ping(&self) -> Result<(), StoreError> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }

    pub async fn load_persisted_auth_state(
        &self,
        user_id: i64,
        username: &str,
        session_id: &str,
        jti: Option<&str>,
        token_device_id: Option<&str>,
    ) -> Result<PersistedAuthState, StoreError> {
        let mut state = PersistedAuthState::default();
        if let Some(user) = sqlx::query(
            "SELECT id, username, role, is_active FROM app.users \
             WHERE id = $1 OR lower(username) = lower($2) \
             ORDER BY CASE WHEN id = $1 THEN 0 ELSE 1 END LIMIT 1",
        )
        .bind(user_id)
        .bind(username)
        .fetch_optional(&self.pool)
        .await?
        {
            let persisted_id = i64::from(user.get::<i32, _>("id"));
            if persisted_id == user_id {
                state.user_exists = true;
                state.username = user.get("username");
                state.role = user.get("role");
                state.user_active = user.get("is_active");
            }
        }

        if let Some(session) = sqlx::query(
            "SELECT user_id, status, is_active, trusted_device_id, client_device_key_hash, \
                    login_network_zone, ip_address, last_seen_at, created_at, \
                    (expires_at IS NULL OR expires_at > now()) AS absolute_valid \
             FROM app.sessions WHERE session_id = $1",
        )
        .bind(session_id)
        .fetch_optional(&self.pool)
        .await?
        {
            state.session_exists = true;
            let owner: i32 = session.get("user_id");
            state.session_owner_matches = i64::from(owner) == user_id;
            let session_trusted_device: Option<String> = session.get("trusted_device_id");
            let session_device_valid = self
                .trusted_device_valid(owner.into(), session_trusted_device.as_deref())
                .await?;
            let device_key_hash: Option<String> = session.get("client_device_key_hash");
            let biometric_trusted = if let Some(hash) = device_key_hash
                .as_deref()
                .map(str::trim)
                .filter(|value| value.len() == 64)
            {
                sqlx::query(
                    "SELECT EXISTS (\
                        SELECT 1 FROM app.mobile_biometric_credentials \
                        WHERE user_id = $1 AND lower(client_device_key_hash) = lower($2) \
                          AND is_active AND revoked_at IS NULL\
                    ) AS valid",
                )
                .bind(owner)
                .bind(hash)
                .fetch_one(&self.pool)
                .await?
                .get("valid")
            } else {
                false
            };
            let ip_address: Option<String> = session.get("ip_address");
            let internal_login = session
                .get::<Option<String>, _>("login_network_zone")
                .as_deref()
                .map(str::trim)
                .is_some_and(|zone| zone.eq_ignore_ascii_case("internal"))
                || ip_in_cidrs(ip_address.as_ref(), &self.internal_cidrs);
            let long_idle = internal_login
                || (session_trusted_device.is_some() && session_device_valid)
                || biometric_trusted;
            let idle_timeout = if long_idle { 7 * 24 * 60 * 60 } else { 30 * 60 };
            let anchor = session
                .get::<Option<sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>>, _>(
                    "last_seen_at",
                )
                .or_else(|| {
                    session
                        .get::<Option<sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>>, _>(
                            "created_at",
                        )
                });
            let idle_valid = anchor
                .map(|seen_at| {
                    seen_at.timestamp() + idle_timeout > sqlx::types::chrono::Utc::now().timestamp()
                })
                .unwrap_or(false);
            state.session_active = session.get::<String, _>("status") == "active"
                && session.get::<bool, _>("is_active")
                && session.get::<bool, _>("absolute_valid")
                && idle_valid
                && session_device_valid;
        }

        if let Some(jti) = jti.filter(|value| !value.trim().is_empty()) {
            state.jti_revoked = sqlx::query(
                "SELECT EXISTS (\
                    SELECT 1 FROM system.auth_runtime_items \
                    WHERE namespace = 'revoked_jti' AND item_key = $1 \
                      AND (expires_at IS NULL OR expires_at > now())\
                ) AS revoked",
            )
            .bind(jti)
            .fetch_one(&self.pool)
            .await?
            .get("revoked");
        }

        state.token_device_valid = self.trusted_device_valid(user_id, token_device_id).await?;
        Ok(state)
    }

    pub async fn touch_session_activity(&self, session_id: &str) -> Result<(), StoreError> {
        sqlx::query(
            "UPDATE app.sessions \
             SET last_seen_at = now() \
             WHERE session_id = $1 AND is_active AND status = 'active' \
               AND (last_seen_at IS NULL OR last_seen_at <= now() - interval '60 seconds')",
        )
        .bind(session_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn trusted_device_valid(
        &self,
        user_id: i64,
        token_device_id: Option<&str>,
    ) -> Result<bool, StoreError> {
        let Some(raw) = token_device_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            return Ok(true);
        };
        let Some(device_id) = raw
            .strip_prefix("trusted:")
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            return Ok(!raw.starts_with("trusted:"));
        };
        let valid = sqlx::query(
            "SELECT EXISTS (\
                SELECT 1 FROM app.trusted_devices \
                WHERE id = $1 AND user_id = $2 AND is_active \
                  AND revoked_at IS NULL \
                  AND (expires_at IS NULL OR expires_at > now())\
            ) AS valid",
        )
        .bind(device_id)
        .bind(user_id as i32)
        .fetch_one(&self.pool)
        .await?
        .get("valid");
        Ok(valid)
    }

    pub async fn conversation_member_role(
        &self,
        user_id: i64,
        conversation_id: &str,
    ) -> Result<Option<String>, StoreError> {
        let members = self.schema.qualified_table("chat_members");
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT member_role FROM {members} \
             WHERE conversation_id = $1 AND user_id = $2 AND left_at IS NULL"
        )))
        .bind(conversation_id)
        .bind(user_id as i32)
        .fetch_optional(&self.pool)
        .await
        .map(|row| row.map(|value| value.get("member_role")))
        .map_err(StoreError::from)
    }

    pub async fn load_inbox_snapshot(&self, user_id: i64) -> Result<InboxSnapshot, StoreError> {
        let conversations = self.schema.qualified_table("chat_conversations");
        let members = self.schema.qualified_table("chat_members");
        let states = self.schema.qualified_table("chat_conversation_user_state");
        let summary_row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT COALESCE(sum(s.unread_count), 0) AS messages_unread_total, \
                    count(s.conversation_id) AS conversations_unread, \
                    COALESCE(sum(s.unread_mention_count), 0) AS mentions_unread_total \
             FROM {states} s \
             JOIN {members} m ON m.conversation_id = s.conversation_id \
                AND m.user_id = s.user_id AND m.left_at IS NULL \
             JOIN {conversations} c ON c.id = s.conversation_id \
             WHERE s.user_id = $1 AND s.unread_count > 0 \
               AND NOT s.is_archived AND NOT c.is_archived \
               AND (NOT s.is_muted OR (s.muted_until IS NOT NULL AND s.muted_until <= now()))"
        )))
        .bind(user_id as i32)
        .fetch_one(&self.pool)
        .await?;
        let muted_rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT s.conversation_id \
             FROM {states} s \
             JOIN {members} m ON m.conversation_id = s.conversation_id \
                AND m.user_id = s.user_id AND m.left_at IS NULL \
             WHERE s.user_id = $1 AND s.is_muted \
               AND (s.muted_until IS NULL OR s.muted_until > now()) \
             ORDER BY s.conversation_id"
        )))
        .bind(user_id as i32)
        .fetch_all(&self.pool)
        .await?;
        Ok(InboxSnapshot {
            messages_unread_total: summary_row.get::<i64, _>("messages_unread_total"),
            conversations_unread: summary_row.get::<i64, _>("conversations_unread"),
            mentions_unread_total: summary_row.get::<i64, _>("mentions_unread_total"),
            muted_conversation_ids: muted_rows
                .iter()
                .map(|row| row.get::<String, _>("conversation_id"))
                .collect(),
        })
    }

    pub async fn load_active_member_user_ids(
        &self,
        conversation_id: &str,
    ) -> Result<Vec<i64>, StoreError> {
        let members = self.schema.qualified_table("chat_members");
        let rows = sqlx::query_scalar::<_, i32>(sqlx::AssertSqlSafe(format!(
            "SELECT user_id FROM {members} \
             WHERE conversation_id = $1 AND left_at IS NULL AND user_id > 0 ORDER BY user_id"
        )))
        .bind(conversation_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(i64::from).collect())
    }

    pub async fn load_unread_summaries(
        &self,
        user_ids: &[i64],
    ) -> Result<HashMap<i64, UnreadSummary>, StoreError> {
        let mut normalized = user_ids
            .iter()
            .copied()
            .filter(|user_id| *user_id > 0)
            .collect::<Vec<_>>();
        normalized.sort_unstable();
        normalized.dedup();
        let mut result = normalized
            .iter()
            .copied()
            .map(|user_id| (user_id, UnreadSummary::default()))
            .collect::<HashMap<_, _>>();
        if normalized.is_empty() {
            return Ok(result);
        }
        let conversations = self.schema.qualified_table("chat_conversations");
        let members = self.schema.qualified_table("chat_members");
        let states = self.schema.qualified_table("chat_conversation_user_state");
        let user_ids_i32 = normalized
            .iter()
            .copied()
            .map(|user_id| user_id as i32)
            .collect::<Vec<_>>();
        let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT s.user_id, \
                    COALESCE(sum(s.unread_count), 0) AS messages_unread_total, \
                    count(s.conversation_id) AS conversations_unread, \
                    COALESCE(sum(s.unread_mention_count), 0) AS mentions_unread_total \
             FROM {states} s \
             JOIN {members} m ON m.conversation_id = s.conversation_id \
                AND m.user_id = s.user_id AND m.left_at IS NULL \
             JOIN {conversations} c ON c.id = s.conversation_id \
             WHERE s.user_id = ANY($1) AND s.unread_count > 0 \
               AND NOT s.is_archived AND NOT c.is_archived \
               AND (NOT s.is_muted OR (s.muted_until IS NOT NULL AND s.muted_until <= now())) \
             GROUP BY s.user_id"
        )))
        .bind(&user_ids_i32)
        .fetch_all(&self.pool)
        .await?;
        for row in rows {
            result.insert(
                i64::from(row.get::<i32, _>("user_id")),
                UnreadSummary {
                    messages_unread_total: row.get::<i64, _>("messages_unread_total").max(0),
                    conversations_unread: row.get::<i64, _>("conversations_unread").max(0),
                    mentions_unread_total: row.get::<i64, _>("mentions_unread_total").max(0),
                },
            );
        }
        Ok(result)
    }

    async fn load_message_attachment_previews(
        &self,
        message_ids: &[String],
    ) -> Result<HashMap<String, MessageAttachmentPreview>, StoreError> {
        let mut normalized_ids = message_ids
            .iter()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>();
        normalized_ids.sort();
        normalized_ids.dedup();
        if normalized_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let attachments = self.schema.qualified_table("chat_message_attachments");
        let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT message_id, count(*)::bigint AS attachment_count,                     (array_agg(file_name ORDER BY created_at ASC, file_name ASC))[1] AS first_file_name,                     (array_agg(media_kind ORDER BY created_at ASC, file_name ASC))[1] AS first_media_kind              FROM {attachments}              WHERE message_id = ANY($1)              GROUP BY message_id"
        )))
        .bind(&normalized_ids)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|row| {
                (
                    row.get::<String, _>("message_id"),
                    MessageAttachmentPreview {
                        count: row.get("attachment_count"),
                        first_file_name: row.get("first_file_name"),
                        first_media_kind: row.get("first_media_kind"),
                    },
                )
            })
            .collect())
    }

    pub async fn list_conversations(
        &self,
        viewer_user_id: i64,
        query_text: &str,
        limit: i64,
        cursor: Option<ConversationCursor>,
    ) -> Result<ConversationListPage, StoreError> {
        let conversations = self.schema.qualified_table("chat_conversations");
        let members = self.schema.qualified_table("chat_members");
        let states = self.schema.qualified_table("chat_conversation_user_state");
        let messages = self.schema.qualified_table("chat_messages");
        let reads = self.schema.qualified_table("chat_message_reads");
        let group_settings = self.schema.qualified_table("chat_group_settings");
        let group_limits = self.schema.qualified_table("chat_group_limits");
        let group_permissions = self.schema.qualified_table("chat_group_permissions");
        let group_restrictions = self.schema.qualified_table("chat_group_restrictions");
        let page_size = limit.clamp(1, 200);
        let cursor_active = cursor.is_some();
        let cursor_pinned_rank = cursor.as_ref().map(|item| item.pinned_rank).unwrap_or(1);
        let cursor_archived_rank = cursor
            .as_ref()
            .map(|item| i32::from(item.archived))
            .unwrap_or(0);
        let cursor_last_message_at = cursor.as_ref().and_then(|item| item.last_message_at);
        let cursor_ts_is_null = cursor_last_message_at.is_none();
        let cursor_id = cursor
            .as_ref()
            .map(|item| item.id.clone())
            .unwrap_or_default();
        let search = query_text.trim().to_lowercase();
        let sql = format!(
            "SELECT \
                c.id, c.kind, COALESCE(c.title, '') AS title, c.avatar_url, c.task_id, \
                c.created_at, c.updated_at, c.last_message_id, c.last_message_at, c.last_message_seq, \
                COALESCE(s.last_read_seq, 0) AS viewer_last_read_seq, \
                COALESCE(s.unread_count, 0) AS unread_count, \
                COALESCE(s.unread_mention_count, 0) AS unread_mention_count, \
                COALESCE(s.is_pinned, false) AS is_pinned, \
                COALESCE(s.is_muted, false) AS is_muted, \
                s.muted_until, \
                COALESCE(s.is_archived, false) AS is_archived, \
                c.pinned_message_id, c.pinned_at, m.member_role, \
                CASE WHEN COALESCE(s.is_pinned, false) THEN 0 ELSE 1 END AS pinned_rank, \
                c.is_archived AS conversation_archived, \
                COALESCE(lm.body, '') AS last_message_preview, \
                    COALESCE(lm.kind, 'text') AS last_message_kind, \
                lm.sender_user_id AS last_message_sender_user_id, \
                COALESCE(lm.is_deleted, false) AS last_message_is_deleted, \
                lm.forward_from_message_id AS last_message_forward_from_message_id, \
                lm.task_preview_json AS last_message_task_preview_json, \
                COALESCE(lm.id IS NOT NULL, false) AS last_message_exists, \
                lm.created_at AS last_message_created_at, \
                COALESCE(lm.conversation_seq, 0) AS last_message_conversation_seq, \
                COALESCE(lm.sender_user_id = $1, false) AS last_message_is_own \
             FROM {conversations} c \
             JOIN {members} m ON m.conversation_id = c.id AND m.user_id = $1 AND m.left_at IS NULL \
             LEFT JOIN {states} s ON s.conversation_id = c.id AND s.user_id = $1 \
             LEFT JOIN {messages} lm ON lm.id = c.last_message_id \
             WHERE c.is_archived = false \
               AND ( \
                 $2 = '' \
                 OR lower(COALESCE(c.title, '')) LIKE '%' || $2 || '%' \
                 OR lower(COALESCE(lm.body, '')) LIKE '%' || $2 || '%' \
                 OR (c.kind = 'direct' AND EXISTS ( \
                   SELECT 1 FROM {members} dm \
                   JOIN app.users du ON du.id = dm.user_id \
                   WHERE dm.conversation_id = c.id \
                     AND dm.left_at IS NULL \
                     AND dm.user_id <> $1 \
                     AND ( \
                       lower(du.username) LIKE '%' || $2 || '%' \
                       OR lower(COALESCE(du.full_name, '')) LIKE '%' || $2 || '%' \
                       OR lower(COALESCE(du.email, '')) LIKE '%' || $2 || '%' \
                       OR lower(COALESCE(du.mailbox_email, '')) LIKE '%' || $2 || '%' \
                       OR lower(COALESCE(du.mailbox_login, '')) LIKE '%' || $2 || '%' \
                     ) \
                 )) \
               ) \
               AND ( \
                 NOT $4::boolean \
                 OR (CASE WHEN COALESCE(s.is_pinned, false) THEN 0 ELSE 1 END) > $5 \
                 OR ((CASE WHEN COALESCE(s.is_pinned, false) THEN 0 ELSE 1 END) = $5 \
                     AND (CASE WHEN c.is_archived THEN 1 ELSE 0 END) > $6) \
                 OR ((CASE WHEN COALESCE(s.is_pinned, false) THEN 0 ELSE 1 END) = $5 \
                     AND (CASE WHEN c.is_archived THEN 1 ELSE 0 END) = $6 \
                     AND ( \
                       ($9 AND c.last_message_at IS NULL AND c.id < $8) \
                       OR ((NOT $9) AND c.last_message_at IS NULL) \
                       OR ((NOT $9) AND c.last_message_at < $7) \
                       OR ((NOT $9) AND c.last_message_at = $7 AND c.id < $8) \
                     )) \
               ) \
             ORDER BY pinned_rank ASC, c.is_archived ASC, c.last_message_at DESC NULLS LAST, c.id DESC \
             LIMIT $3"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(viewer_user_id)
            .bind(search)
            .bind(page_size + 1)
            .bind(cursor_active)
            .bind(cursor_pinned_rank)
            .bind(cursor_archived_rank)
            .bind(cursor_last_message_at)
            .bind(cursor_id)
            .bind(cursor_ts_is_null)
            .fetch_all(&self.pool)
            .await?;
        let has_more = rows.len() as i64 > page_size;
        let last_message_ids = rows
            .iter()
            .filter_map(|row| row.get::<Option<String>, _>("last_message_id"))
            .collect::<Vec<_>>();
        let attachment_previews = self
            .load_message_attachment_previews(&last_message_ids)
            .await?;
        let mut items = rows
            .into_iter()
            .take(page_size as usize)
            .map(|row| ConversationListItem {
                id: row.get("id"),
                kind: row.get("kind"),
                title: row.get("title"),
                avatar_url: row.get("avatar_url"),
                task_id: row.get("task_id"),
                task_missing: false,
                task_title: None,
                task_status: None,
                task_assignee_full_name: None,
                task_due_at: None,
                task_completed_at: None,
                ai_bot_id: None,
                created_at: row.get("created_at"),
                updated_at: row.get("updated_at"),
                last_message_at: row.get("last_message_at"),
                last_message_id: row.get("last_message_id"),
                last_message_seq: row.get("last_message_seq"),
                viewer_last_read_seq: row.get("viewer_last_read_seq"),
                last_message_preview: row.get("last_message_preview"),
                last_message_kind: row.get("last_message_kind"),
                last_message_is_own: row.get("last_message_is_own"),
                last_message_sender_user_id: row
                    .get::<Option<i32>, _>("last_message_sender_user_id")
                    .map(i64::from),
                last_message_is_deleted: row.get("last_message_is_deleted"),
                last_message_attachment_preview: row
                    .get::<Option<String>, _>("last_message_id")
                    .and_then(|message_id| attachment_previews.get(&message_id).cloned())
                    .unwrap_or_default(),
                last_message_forward_from_message_id: row
                    .get("last_message_forward_from_message_id"),
                last_message_task_preview_json: row.get("last_message_task_preview_json"),
                last_message_exists: row.get("last_message_exists"),
                last_message_created_at: row.get("last_message_created_at"),
                last_message_conversation_seq: row.get("last_message_conversation_seq"),
                last_message_delivery_status: None,
                unread_count: row.get("unread_count"),
                unread_mention_count: row.get("unread_mention_count"),
                member_count: 0,
                is_pinned: row.get("is_pinned"),
                is_muted: row.get("is_muted"),
                muted_until: row.get("muted_until"),
                is_archived: row.get("is_archived"),
                pinned_message_id: row.get("pinned_message_id"),
                pinned_at: row.get("pinned_at"),
                viewer_member_role: row.get("member_role"),
                pinned_rank: row.get("pinned_rank"),
                conversation_archived: row.get("conversation_archived"),
                posting_policy: None,
                slow_mode_seconds: None,
                members_send_files: None,
                viewer_restricted: None,
                viewer_restricted_until: None,
                members: Arc::new(Vec::new()),
            })
            .collect::<Vec<_>>();
        if items.is_empty() {
            return Ok(ConversationListPage {
                items,
                has_more: false,
            });
        }

        let conversation_ids = items.iter().map(|item| item.id.clone()).collect::<Vec<_>>();
        let member_sql = format!(
            "SELECT m.conversation_id, m.user_id, m.member_role, m.joined_at, \
                    u.username, u.full_name, u.department, u.job_title, u.role, u.is_active, u.avatar_url, \
                    (SELECT max(s.last_seen_at) FROM app.sessions s \
                      WHERE s.user_id = m.user_id AND s.status = 'active') AS session_last_seen_at, \
                    EXISTS (SELECT 1 FROM app.sessions s \
                      WHERE s.user_id = m.user_id AND s.status = 'active' \
                        AND s.last_seen_at >= now() - interval '2 minutes') AS session_online \
             FROM {members} m \
             JOIN app.users u ON u.id = m.user_id \
             WHERE m.conversation_id = ANY($1) AND m.left_at IS NULL"
        );
        let member_rows = sqlx::query(sqlx::AssertSqlSafe(member_sql))
            .bind(&conversation_ids)
            .fetch_all(&self.pool)
            .await?;
        let mut members_by_conversation: HashMap<String, Vec<ConversationMember>> = HashMap::new();
        for row in member_rows {
            let member = ConversationMember {
                user_id: i64::from(row.get::<i32, _>("user_id")),
                username: row.get("username"),
                full_name: row.get("full_name"),
                department: row.get("department"),
                job_title: row.get("job_title"),
                role: row.get("role"),
                is_active: row.get("is_active"),
                avatar_url: row.get("avatar_url"),
                member_role: row.get("member_role"),
                joined_at: row.get("joined_at"),
                session_last_seen_at: row.get("session_last_seen_at"),
                session_online: row.get("session_online"),
            };
            members_by_conversation
                .entry(row.get::<String, _>("conversation_id"))
                .or_default()
                .push(member);
        }

        let state_rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT conversation_id, user_id, last_read_seq, last_read_at \
             FROM {states} WHERE conversation_id = ANY($1)"
        )))
        .bind(&conversation_ids)
        .fetch_all(&self.pool)
        .await?;
        let mut states_by_key: HashMap<ReadStateKey, ReadStateValue> = HashMap::new();
        for row in state_rows {
            states_by_key.insert(
                (
                    row.get::<String, _>("conversation_id"),
                    i64::from(row.get::<i32, _>("user_id")),
                ),
                (row.get::<i64, _>("last_read_seq"), row.get("last_read_at")),
            );
        }

        let last_message_ids = items
            .iter()
            .filter_map(|item| {
                if item.last_message_is_own
                    && item.kind == "direct"
                    && !item.last_message_is_deleted
                {
                    // The message id is not part of the public item, but the base query order means
                    // last_message_seq identifies the row; exact receipts below are keyed by conversation.
                    Some(item.id.clone())
                } else {
                    None
                }
            })
            .collect::<Vec<_>>();
        let exact_read_conversations = if last_message_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT r.conversation_id, r.user_id \
                 FROM {reads} r \
                 JOIN {messages} msg ON msg.id = r.message_id \
                 JOIN {conversations} c ON c.id = r.conversation_id AND c.last_message_id = r.message_id \
                 WHERE r.conversation_id = ANY($1)"
            )))
            .bind(&conversation_ids)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|row| {
                (
                    row.get::<String, _>("conversation_id"),
                    i64::from(row.get::<i32, _>("user_id")),
                )
            })
            .collect::<Vec<_>>()
        };
        let exact_reads: HashSet<(String, i64)> = exact_read_conversations.into_iter().collect();

        let group_ids = items
            .iter()
            .filter(|item| item.kind == "group")
            .map(|item| item.id.clone())
            .collect::<Vec<_>>();
        let mut group_state: HashMap<String, GroupStateValue> = HashMap::new();
        if !group_ids.is_empty() {
            let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT ids.conversation_id, gs.posting_policy, \
                        COALESCE(gl.slow_mode_seconds, 0) AS slow_mode_seconds, \
                        COALESCE(gp.members_send_files, true) AS members_send_files, \
                        CASE WHEN r.conversation_id IS NOT NULL AND (r.restricted_until IS NULL OR r.restricted_until > now()) \
                             THEN true END AS viewer_restricted, \
                        CASE WHEN r.conversation_id IS NOT NULL AND (r.restricted_until IS NULL OR r.restricted_until > now()) \
                             THEN r.restricted_until END AS viewer_restricted_until \
                 FROM (SELECT unnest($1::text[]) AS conversation_id) ids \
                 LEFT JOIN {group_settings} gs ON gs.conversation_id = ids.conversation_id \
                 LEFT JOIN {group_limits} gl ON gl.conversation_id = ids.conversation_id \
                 LEFT JOIN {group_permissions} gp ON gp.conversation_id = ids.conversation_id \
                 LEFT JOIN {group_restrictions} r ON r.conversation_id = ids.conversation_id AND r.user_id = $2"
            )))
            .bind(&group_ids)
            .bind(viewer_user_id as i32)
            .fetch_all(&self.pool)
            .await?;
            for row in rows {
                let policy = row
                    .get::<Option<String>, _>("posting_policy")
                    .map(|value| value.trim().to_ascii_lowercase())
                    .filter(|value| matches!(value.as_str(), "all" | "managers" | "closed"))
                    .or_else(|| Some("all".to_string()));
                let slow = row.get::<i32, _>("slow_mode_seconds");
                group_state.insert(
                    row.get::<String, _>("conversation_id"),
                    (
                        policy,
                        if matches!(slow, 0 | 10 | 30 | 60 | 300 | 900 | 3600) {
                            slow
                        } else {
                            0
                        },
                        row.get::<bool, _>("members_send_files"),
                        row.get::<Option<bool>, _>("viewer_restricted"),
                        row.get("viewer_restricted_until"),
                    ),
                );
            }
        }

        let sidebar_task_ids = items
            .iter()
            .filter_map(|item| item.task_id.clone())
            .collect::<Vec<_>>();
        let sidebar_metadata = self
            .load_sidebar_metadata_batch(&sidebar_task_ids, &conversation_ids, &[viewer_user_id])
            .await?;

        for item in &mut items {
            if let Some(task_id) = item.task_id.clone() {
                if let Some(metadata) = sidebar_metadata
                    .tasks
                    .get(&(viewer_user_id, task_id.clone()))
                    .cloned()
                {
                    item.task_missing = metadata.missing;
                    item.task_title = metadata.title;
                    item.task_status = metadata.status;
                    item.task_assignee_full_name = metadata.assignee_full_name;
                    item.task_due_at = metadata.due_at;
                    item.task_completed_at = metadata.completed_at;
                } else {
                    item.task_missing = true;
                }
            }
            item.ai_bot_id = sidebar_metadata
                .ai_bot_ids
                .get(&(viewer_user_id, item.id.clone()))
                .cloned();
            if let Some((policy, slow_mode, send_files, restricted, restricted_until)) =
                group_state.remove(&item.id)
            {
                item.posting_policy = policy;
                item.slow_mode_seconds = Some(slow_mode);
                item.members_send_files = Some(send_files);
                item.viewer_restricted = restricted;
                item.viewer_restricted_until = restricted_until;
            }
            let members = members_by_conversation.remove(&item.id).unwrap_or_default();
            item.member_count = members.len() as i64;
            if item.kind == "direct"
                && item.last_message_is_own
                && !item.last_message_is_deleted
                && item.last_message_created_at.is_some()
            {
                let sender = item.last_message_sender_user_id.unwrap_or(viewer_user_id);
                let is_read = members.iter().any(|member| {
                    if member.user_id == sender {
                        return false;
                    }
                    if exact_reads.contains(&(item.id.clone(), member.user_id)) {
                        return true;
                    }
                    let Some((last_read_seq, last_read_at)) =
                        states_by_key.get(&(item.id.clone(), member.user_id))
                    else {
                        return false;
                    };
                    if *last_read_seq > 0
                        && item.last_message_conversation_seq > 0
                        && *last_read_seq >= item.last_message_conversation_seq
                        && last_read_at.is_some()
                    {
                        return true;
                    }
                    last_read_at.is_some_and(|read_at| {
                        item.last_message_created_at
                            .is_some_and(|created_at| read_at >= created_at)
                    })
                });
                item.last_message_delivery_status = Some(if is_read { "read" } else { "sent" });
            }
            item.members = Arc::new(members);
        }

        Ok(ConversationListPage { items, has_more })
    }

    pub async fn load_conversation_summaries_for_users(
        &self,
        conversation_id: &str,
        user_ids: &[i64],
    ) -> Result<HashMap<i64, ConversationListItem>, StoreError> {
        let mut normalized_user_ids = user_ids
            .iter()
            .copied()
            .filter(|user_id| *user_id > 0)
            .collect::<Vec<_>>();
        normalized_user_ids.sort_unstable();
        normalized_user_ids.dedup();
        if conversation_id.trim().is_empty() || normalized_user_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let conversations = self.schema.qualified_table("chat_conversations");
        let members = self.schema.qualified_table("chat_members");
        let states = self.schema.qualified_table("chat_conversation_user_state");
        let messages = self.schema.qualified_table("chat_messages");
        let reads = self.schema.qualified_table("chat_message_reads");
        let group_settings = self.schema.qualified_table("chat_group_settings");
        let group_limits = self.schema.qualified_table("chat_group_limits");
        let group_permissions = self.schema.qualified_table("chat_group_permissions");
        let group_restrictions = self.schema.qualified_table("chat_group_restrictions");

        let conversation = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT c.id, c.kind, COALESCE(c.title, '') AS title, c.avatar_url, c.task_id, \
                    c.created_at, c.updated_at, c.last_message_id, c.last_message_at, c.last_message_seq, \
                    c.pinned_message_id, c.pinned_at, c.is_archived AS conversation_archived, \
                    COALESCE(lm.body, '') AS last_message_preview, \
                    COALESCE(lm.kind, 'text') AS last_message_kind, \
                    lm.sender_user_id AS last_message_sender_user_id, \
                    COALESCE(lm.is_deleted, false) AS last_message_is_deleted, \
                    lm.forward_from_message_id AS last_message_forward_from_message_id, \
                    lm.task_preview_json AS last_message_task_preview_json, \
                    COALESCE(lm.id IS NOT NULL, false) AS last_message_exists, \
                    lm.created_at AS last_message_created_at, \
                    COALESCE(lm.conversation_seq, 0) AS last_message_conversation_seq \
             FROM {conversations} c \
             LEFT JOIN {messages} lm ON lm.id = c.last_message_id \
             WHERE c.id = $1"
        )))
        .bind(conversation_id)
        .fetch_optional(&self.pool)
        .await?;
        let Some(conversation) = conversation else {
            return Err(StoreError::ConversationNotFound);
        };

        let member_rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT m.user_id, m.member_role, m.joined_at, \
                    u.username, u.full_name, u.department, u.job_title, u.role, u.is_active, u.avatar_url, \
                    (SELECT max(s.last_seen_at) FROM app.sessions s \
                      WHERE s.user_id = m.user_id AND s.status = 'active') AS session_last_seen_at, \
                    EXISTS (SELECT 1 FROM app.sessions s \
                      WHERE s.user_id = m.user_id AND s.status = 'active' \
                        AND s.last_seen_at >= now() - interval '2 minutes') AS session_online \
             FROM {members} m \
             JOIN app.users u ON u.id = m.user_id \
             WHERE m.conversation_id = $1 AND m.left_at IS NULL \
             ORDER BY m.joined_at, m.user_id"
        )))
        .bind(conversation_id)
        .fetch_all(&self.pool)
        .await?;
        let members_list = member_rows
            .into_iter()
            .map(|row| ConversationMember {
                user_id: i64::from(row.get::<i32, _>("user_id")),
                username: row.get("username"),
                full_name: row.get("full_name"),
                department: row.get("department"),
                job_title: row.get("job_title"),
                role: row.get("role"),
                is_active: row.get("is_active"),
                avatar_url: row.get("avatar_url"),
                member_role: row.get("member_role"),
                joined_at: row.get("joined_at"),
                session_last_seen_at: row.get("session_last_seen_at"),
                session_online: row.get("session_online"),
            })
            .collect::<Vec<_>>();
        let member_ids = members_list
            .iter()
            .map(|member| member.user_id)
            .collect::<HashSet<_>>();
        let allowed_user_ids = normalized_user_ids
            .iter()
            .copied()
            .filter(|user_id| member_ids.contains(user_id))
            .collect::<Vec<_>>();
        if allowed_user_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let members_list = Arc::new(members_list);
        let member_user_ids_i32 = members_list
            .iter()
            .map(|member| member.user_id as i32)
            .collect::<Vec<_>>();

        #[derive(Clone, Copy)]
        struct ViewerState {
            last_read_seq: i64,
            last_read_at: Option<UtcDateTime>,
            unread_count: i32,
            unread_mention_count: i32,
            is_pinned: bool,
            is_muted: bool,
            muted_until: Option<UtcDateTime>,
            is_archived: bool,
        }

        let state_rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT user_id, last_read_seq, last_read_at, unread_count, unread_mention_count, \
                    is_pinned, is_muted, muted_until, is_archived \
             FROM {states} WHERE conversation_id = $1 AND user_id = ANY($2)"
        )))
        .bind(conversation_id)
        .bind(&member_user_ids_i32)
        .fetch_all(&self.pool)
        .await?;
        let mut states_by_user: HashMap<i64, ViewerState> = HashMap::new();
        for row in state_rows {
            states_by_user.insert(
                i64::from(row.get::<i32, _>("user_id")),
                ViewerState {
                    last_read_seq: row.get("last_read_seq"),
                    last_read_at: row.get("last_read_at"),
                    unread_count: row.get("unread_count"),
                    unread_mention_count: row.get("unread_mention_count"),
                    is_pinned: row.get("is_pinned"),
                    is_muted: row.get("is_muted"),
                    muted_until: row.get("muted_until"),
                    is_archived: row.get("is_archived"),
                },
            );
        }

        let kind: String = conversation.get("kind");
        let last_message_id: Option<String> = conversation.get("last_message_id");
        let last_message_attachment_preview = if let Some(message_id) = last_message_id.as_deref() {
            self.load_message_attachment_previews(&[message_id.to_string()])
                .await?
                .remove(message_id)
                .unwrap_or_default()
        } else {
            MessageAttachmentPreview::default()
        };
        let last_message_sender_user_id = conversation
            .get::<Option<i32>, _>("last_message_sender_user_id")
            .map(i64::from);
        let last_message_created_at: Option<UtcDateTime> =
            conversation.get("last_message_created_at");
        let last_message_conversation_seq: i64 = conversation.get("last_message_conversation_seq");
        let last_message_is_deleted: bool = conversation.get("last_message_is_deleted");
        let exact_reads = if let Some(message_id) = last_message_id.as_deref() {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT user_id FROM {reads} WHERE conversation_id = $1 AND message_id = $2"
            )))
            .bind(conversation_id)
            .bind(message_id)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|row| i64::from(row.get::<i32, _>("user_id")))
            .collect::<HashSet<_>>()
        } else {
            HashSet::new()
        };

        let mut group_policy: Option<String> = None;
        let mut slow_mode_seconds = 0;
        let mut members_send_files = true;
        let mut restrictions_by_user: HashMap<i64, Option<UtcDateTime>> = HashMap::new();
        if kind == "group" {
            if let Some(row) = sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT gs.posting_policy, COALESCE(gl.slow_mode_seconds, 0) AS slow_mode_seconds, \
                        COALESCE(gp.members_send_files, true) AS members_send_files \
                 FROM (SELECT $1::text AS conversation_id) ids \
                 LEFT JOIN {group_settings} gs ON gs.conversation_id = ids.conversation_id \
                 LEFT JOIN {group_limits} gl ON gl.conversation_id = ids.conversation_id \
                 LEFT JOIN {group_permissions} gp ON gp.conversation_id = ids.conversation_id"
            )))
            .bind(conversation_id)
            .fetch_optional(&self.pool)
            .await?
            {
                group_policy = row
                    .get::<Option<String>, _>("posting_policy")
                    .map(|value| value.trim().to_ascii_lowercase())
                    .filter(|value| matches!(value.as_str(), "all" | "managers" | "closed"))
                    .or_else(|| Some("all".to_string()));
                let slow = row.get::<i32, _>("slow_mode_seconds");
                slow_mode_seconds = if matches!(slow, 0 | 10 | 30 | 60 | 300 | 900 | 3600) {
                    slow
                } else {
                    0
                };
                members_send_files = row.get("members_send_files");
            }
            let allowed_i32 = allowed_user_ids
                .iter()
                .copied()
                .map(|user_id| user_id as i32)
                .collect::<Vec<_>>();
            let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT user_id, restricted_until FROM {group_restrictions} \
                 WHERE conversation_id = $1 AND user_id = ANY($2) \
                   AND (restricted_until IS NULL OR restricted_until > now())"
            )))
            .bind(conversation_id)
            .bind(&allowed_i32)
            .fetch_all(&self.pool)
            .await?;
            for row in rows {
                restrictions_by_user.insert(
                    i64::from(row.get::<i32, _>("user_id")),
                    row.get("restricted_until"),
                );
            }
        }

        let conversation_task_id: Option<String> = conversation.get("task_id");
        let sidebar_task_ids = conversation_task_id.clone().into_iter().collect::<Vec<_>>();
        let sidebar_metadata = self
            .load_sidebar_metadata_batch(
                &sidebar_task_ids,
                &[conversation_id.to_string()],
                &allowed_user_ids,
            )
            .await?;

        let mut result = HashMap::new();
        for user_id in allowed_user_ids {
            let state = states_by_user.get(&user_id).copied();
            let viewer_member_role = members_list
                .iter()
                .find(|member| member.user_id == user_id)
                .map(|member| member.member_role.clone())
                .unwrap_or_else(|| "member".to_string());
            let last_message_is_own = last_message_sender_user_id == Some(user_id);
            let mut last_message_delivery_status = None;
            if kind == "direct"
                && last_message_is_own
                && !last_message_is_deleted
                && last_message_created_at.is_some()
            {
                let is_read = members_list.iter().any(|member| {
                    if member.user_id == user_id {
                        return false;
                    }
                    if exact_reads.contains(&member.user_id) {
                        return true;
                    }
                    let Some(member_state) = states_by_user.get(&member.user_id) else {
                        return false;
                    };
                    if member_state.last_read_seq > 0
                        && last_message_conversation_seq > 0
                        && member_state.last_read_seq >= last_message_conversation_seq
                        && member_state.last_read_at.is_some()
                    {
                        return true;
                    }
                    member_state.last_read_at.is_some_and(|read_at| {
                        last_message_created_at.is_some_and(|created_at| read_at >= created_at)
                    })
                });
                last_message_delivery_status = Some(if is_read { "read" } else { "sent" });
            }
            let viewer_state = state.unwrap_or(ViewerState {
                last_read_seq: 0,
                last_read_at: None,
                unread_count: 0,
                unread_mention_count: 0,
                is_pinned: false,
                is_muted: false,
                muted_until: None,
                is_archived: false,
            });
            let is_group = kind == "group";
            let task_metadata = conversation_task_id.as_ref().and_then(|task_id| {
                sidebar_metadata
                    .tasks
                    .get(&(user_id, task_id.clone()))
                    .cloned()
            });
            let ai_bot_id = sidebar_metadata
                .ai_bot_ids
                .get(&(user_id, conversation_id.to_string()))
                .cloned();
            result.insert(
                user_id,
                ConversationListItem {
                    id: conversation.get("id"),
                    kind: kind.clone(),
                    title: conversation.get("title"),
                    avatar_url: conversation.get("avatar_url"),
                    task_id: conversation_task_id.clone(),
                    task_missing: task_metadata
                        .as_ref()
                        .is_some_and(|metadata| metadata.missing),
                    task_title: task_metadata
                        .as_ref()
                        .and_then(|metadata| metadata.title.clone()),
                    task_status: task_metadata
                        .as_ref()
                        .and_then(|metadata| metadata.status.clone()),
                    task_assignee_full_name: task_metadata
                        .as_ref()
                        .and_then(|metadata| metadata.assignee_full_name.clone()),
                    task_due_at: task_metadata
                        .as_ref()
                        .and_then(|metadata| metadata.due_at.clone()),
                    task_completed_at: task_metadata
                        .as_ref()
                        .and_then(|metadata| metadata.completed_at.clone()),
                    ai_bot_id,
                    created_at: conversation.get("created_at"),
                    updated_at: conversation.get("updated_at"),
                    last_message_at: conversation.get("last_message_at"),
                    last_message_id: conversation.get("last_message_id"),
                    last_message_seq: conversation.get("last_message_seq"),
                    viewer_last_read_seq: viewer_state.last_read_seq,
                    last_message_preview: conversation.get("last_message_preview"),
                    last_message_kind: conversation.get("last_message_kind"),
                    last_message_is_own,
                    last_message_sender_user_id,
                    last_message_is_deleted,
                    last_message_attachment_preview: last_message_attachment_preview.clone(),
                    last_message_forward_from_message_id: conversation
                        .get("last_message_forward_from_message_id"),
                    last_message_task_preview_json: conversation
                        .get("last_message_task_preview_json"),
                    last_message_exists: conversation.get("last_message_exists"),
                    last_message_created_at,
                    last_message_conversation_seq,
                    last_message_delivery_status,
                    unread_count: viewer_state.unread_count,
                    unread_mention_count: viewer_state.unread_mention_count,
                    member_count: members_list.len() as i64,
                    is_pinned: viewer_state.is_pinned,
                    is_muted: viewer_state.is_muted,
                    muted_until: viewer_state.muted_until,
                    is_archived: viewer_state.is_archived,
                    pinned_message_id: conversation.get("pinned_message_id"),
                    pinned_at: conversation.get("pinned_at"),
                    viewer_member_role,
                    pinned_rank: i32::from(!viewer_state.is_pinned),
                    conversation_archived: conversation.get("conversation_archived"),
                    posting_policy: if is_group { group_policy.clone() } else { None },
                    slow_mode_seconds: is_group.then_some(slow_mode_seconds),
                    members_send_files: is_group.then_some(members_send_files),
                    viewer_restricted: is_group
                        .then_some(restrictions_by_user.contains_key(&user_id)),
                    viewer_restricted_until: if is_group {
                        restrictions_by_user.get(&user_id).copied().flatten()
                    } else {
                        None
                    },
                    members: members_list.clone(),
                },
            );
        }
        Ok(result)
    }

    async fn has_thread_message_relative(
        &self,
        conversation_id: &str,
        anchor: &ThreadMessage,
        before: bool,
    ) -> Result<bool, StoreError> {
        let messages = self.schema.qualified_table("chat_messages");
        let comparison = if before { "<" } else { ">" };
        let sql = format!(
            "SELECT 1 FROM {messages} m \
             WHERE m.conversation_id = $1 \
               AND ( \
                 ($2::boolean AND m.conversation_seq {comparison} $3) \
                 OR ((NOT $2::boolean) AND ( \
                   m.created_at {comparison} $4 \
                   OR (m.created_at = $4 AND m.id {comparison} $5) \
                 )) \
               ) \
             LIMIT 1"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(conversation_id)
            .bind(anchor.conversation_seq > 0)
            .bind(anchor.conversation_seq)
            .bind(anchor.created_at)
            .bind(&anchor.id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.is_some())
    }

    async fn load_thread_action_cards(
        &self,
        message_ids: &[String],
    ) -> Result<Vec<ThreadActionCard>, StoreError> {
        let mut conn = self.pool.acquire().await?;
        self.load_thread_action_cards_on_conn(&mut conn, message_ids)
            .await
    }

    async fn load_thread_action_cards_on_conn(
        &self,
        conn: &mut PgConnection,
        message_ids: &[String],
    ) -> Result<Vec<ThreadActionCard>, StoreError> {
        if message_ids.is_empty() {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            "SELECT DISTINCT ON (message_id) \
                    id, action_type, status, conversation_id, message_id, requester_user_id, \
                    database_id, preview_json, result_json, error_text, expires_at, \
                    executed_by_user_id, created_at, updated_at \
             FROM app.ai_pending_actions \
             WHERE message_id = ANY($1) \
             ORDER BY message_id ASC, created_at DESC",
        )
        .bind(message_ids)
        .fetch_all(&mut *conn)
        .await?;
        let mut cards = rows
            .into_iter()
            .map(|row| ThreadActionCard {
                id: row.get("id"),
                action_type: row.get("action_type"),
                status: row.get("status"),
                conversation_id: row.get("conversation_id"),
                message_id: row.get("message_id"),
                requester_user_id: i64::from(row.get::<i32, _>("requester_user_id")),
                database_id: row.get("database_id"),
                preview_json: row.get("preview_json"),
                result_json: row.get("result_json"),
                error_text: row.get("error_text"),
                expires_at: row.get("expires_at"),
                executed_by_user_id: row
                    .get::<Option<i32>, _>("executed_by_user_id")
                    .map(i64::from),
                created_at: row.get("created_at"),
                updated_at: row.get("updated_at"),
            })
            .collect::<Vec<_>>();
        if cards.is_empty() {
            return Ok(cards);
        }

        let now = sqlx::types::chrono::Utc::now();
        let is_mail_action =
            |action_type: &str| matches!(action_type, "office.mail.send" | "office.mail.reply");
        let mut ledger_user_ids = HashSet::new();
        let mut ledger_keys = HashSet::new();
        for card in &cards {
            if !is_mail_action(&card.action_type) {
                continue;
            }
            let failed_unknown = serde_json::from_str::<serde_json::Value>(&card.result_json)
                .ok()
                .and_then(|value| {
                    value
                        .get("send_outcome")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string)
                })
                .as_deref()
                == Some("unknown");
            if card.status == "executing" || (card.status == "failed" && failed_unknown) {
                ledger_user_ids.insert(card.requester_user_id as i32);
                ledger_keys.insert(format!("ai-action:{}", card.id));
            }
        }
        let mut ledger_rows = Vec::new();
        if !ledger_keys.is_empty() {
            let user_ids = ledger_user_ids.into_iter().collect::<Vec<_>>();
            let keys = ledger_keys.into_iter().collect::<Vec<_>>();
            ledger_rows = sqlx::query(
                "SELECT user_id, idempotency_key, status, response_json \
                 FROM app.mail_send_idempotency \
                 WHERE user_id = ANY($1) AND idempotency_key = ANY($2)",
            )
            .bind(&user_ids)
            .bind(&keys)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .map(|row| {
                (
                    i64::from(row.get::<i32, _>("user_id")),
                    row.get::<String, _>("idempotency_key"),
                    row.get::<String, _>("status"),
                    row.get::<String, _>("response_json"),
                )
            })
            .collect::<Vec<_>>();
        }

        for card in &mut cards {
            let mail_action = is_mail_action(&card.action_type);
            if card.status == "executing"
                && !mail_action
                && (now - card.updated_at).num_milliseconds() >= 300_000
            {
                let text = "Результат действия неизвестен. Проверьте результат вручную; повторное выполнение заблокировано.";
                card.status = "failed".to_string();
                card.result_json = serde_json::json!({
                    "success": false,
                    "outcome": "unknown",
                    "message": text,
                })
                .to_string();
                card.error_text = Some(text.to_string());
                card.updated_at = now;
            }

            if mail_action {
                let failed_unknown = serde_json::from_str::<serde_json::Value>(&card.result_json)
                    .ok()
                    .and_then(|value| {
                        value
                            .get("send_outcome")
                            .and_then(serde_json::Value::as_str)
                            .map(str::to_string)
                    })
                    .as_deref()
                    == Some("unknown");
                if card.status == "executing" || (card.status == "failed" && failed_unknown) {
                    let key = format!("ai-action:{}", card.id);
                    let matches = ledger_rows
                        .iter()
                        .filter(|(user_id, ledger_key, _, _)| {
                            *user_id == card.requester_user_id && ledger_key == &key
                        })
                        .collect::<Vec<_>>();
                    if matches.len() == 1 {
                        let (_, _, ledger_status, response_json) = matches[0];
                        let response = serde_json::from_str::<serde_json::Value>(response_json)
                            .unwrap_or(serde_json::Value::Null);
                        let send_ok =
                            response.get("ok").and_then(serde_json::Value::as_bool) == Some(true);
                        if ledger_status == "sent" && send_ok {
                            let mut merged = serde_json::Map::new();
                            merged.insert("success".to_string(), serde_json::Value::Bool(true));
                            if let serde_json::Value::Object(response_object) = response {
                                for (key, value) in response_object {
                                    merged.insert(key, value);
                                }
                            }
                            card.status = "confirmed".to_string();
                            card.result_json = serde_json::Value::Object(merged).to_string();
                            card.error_text = None;
                            card.updated_at = now;
                        } else if card.status == "executing"
                            && (now - card.updated_at).num_milliseconds() >= 300_000
                        {
                            let text = "Результат отправки неизвестен. Проверьте папку «Отправленные»; повторная отправка заблокирована.";
                            card.status = "failed".to_string();
                            card.result_json = serde_json::json!({
                                "success": false,
                                "send_outcome": "unknown",
                                "message": text,
                            })
                            .to_string();
                            card.error_text = Some(text.to_string());
                            card.updated_at = now;
                        }
                    } else if card.status == "executing"
                        && (now - card.updated_at).num_milliseconds() >= 300_000
                    {
                        let text = "Результат отправки неизвестен. Проверьте папку «Отправленные»; повторная отправка заблокирована.";
                        card.status = "failed".to_string();
                        card.result_json = serde_json::json!({
                            "success": false,
                            "send_outcome": "unknown",
                            "message": text,
                        })
                        .to_string();
                        card.error_text = Some(text.to_string());
                        card.updated_at = now;
                    }
                }
            }

            if card.status == "pending" && card.expires_at <= now {
                card.status = "expired".to_string();
                card.updated_at = now;
            }
        }
        Ok(cards)
    }

    async fn load_thread_page_data(
        &self,
        request: ThreadPageRequest<'_>,
    ) -> Result<ThreadHistoryPage, StoreError> {
        let mut conn = self.pool.acquire().await?;
        self.load_thread_page_data_on_conn(&mut conn, request).await
    }

    async fn load_thread_page_data_on_conn(
        &self,
        conn: &mut PgConnection,
        request: ThreadPageRequest<'_>,
    ) -> Result<ThreadHistoryPage, StoreError> {
        let ThreadPageRequest {
            viewer_user_id,
            conversation_id,
            conversation_kind,
            messages,
            has_older,
            has_newer,
            cursor_invalid,
            lightweight,
            extra_reference_ids,
        } = request;
        let members_table = self.schema.qualified_table("chat_members");
        let states_table = self.schema.qualified_table("chat_conversation_user_state");
        let messages_table = self.schema.qualified_table("chat_messages");
        let reads_table = self.schema.qualified_table("chat_message_reads");
        let attachments_table = self.schema.qualified_table("chat_message_attachments");
        let reactions_table = self.schema.qualified_table("chat_message_reactions");
        let poll_votes_table = self.schema.qualified_table("chat_poll_votes");

        let members = if lightweight {
            Vec::new()
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT m.conversation_id, m.user_id, m.member_role, m.joined_at, \
                        u.username, u.full_name, u.department, u.job_title, u.role, u.is_active, u.avatar_url, \
                        (SELECT max(s.last_seen_at) FROM app.sessions s \
                          WHERE s.user_id = m.user_id AND s.status = 'active') AS session_last_seen_at, \
                        EXISTS (SELECT 1 FROM app.sessions s \
                          WHERE s.user_id = m.user_id AND s.status = 'active' \
                            AND s.last_seen_at >= now() - interval '2 minutes') AS session_online \
                 FROM {members_table} m \
                 JOIN app.users u ON u.id = m.user_id \
                 WHERE m.conversation_id = $1 AND m.left_at IS NULL"
            )))
            .bind(conversation_id)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .map(|row| ConversationMember {
                user_id: i64::from(row.get::<i32, _>("user_id")),
                username: row.get("username"),
                full_name: row.get("full_name"),
                department: row.get("department"),
                job_title: row.get("job_title"),
                role: row.get("role"),
                is_active: row.get("is_active"),
                avatar_url: row.get("avatar_url"),
                member_role: row.get("member_role"),
                joined_at: row.get("joined_at"),
                session_last_seen_at: row.get("session_last_seen_at"),
                session_online: row.get("session_online"),
            })
            .collect::<Vec<_>>()
        };
        let member_ids = members
            .iter()
            .map(|member| member.user_id as i32)
            .collect::<Vec<_>>();

        let states = if lightweight {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT user_id, last_read_message_id, last_read_at, last_read_seq \
                 FROM {states_table} WHERE conversation_id = $1 AND user_id = $2"
            )))
            .bind(conversation_id)
            .bind(viewer_user_id)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .map(|row| ThreadReadState {
                user_id: i64::from(row.get::<i32, _>("user_id")),
                last_read_message_id: row.get("last_read_message_id"),
                last_read_at: row.get("last_read_at"),
                last_read_seq: row.get("last_read_seq"),
            })
            .collect::<Vec<_>>()
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT user_id, last_read_message_id, last_read_at, last_read_seq \
                 FROM {states_table} WHERE conversation_id = $1 AND user_id = ANY($2)"
            )))
            .bind(conversation_id)
            .bind(&member_ids)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .map(|row| ThreadReadState {
                user_id: i64::from(row.get::<i32, _>("user_id")),
                last_read_message_id: row.get("last_read_message_id"),
                last_read_at: row.get("last_read_at"),
                last_read_seq: row.get("last_read_seq"),
            })
            .collect::<Vec<_>>()
        };
        let viewer_state = states.iter().find(|state| state.user_id == viewer_user_id);

        let message_ids = messages
            .iter()
            .map(|message| message.id.clone())
            .collect::<Vec<_>>();
        let reads = if lightweight || message_ids.is_empty() || member_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT message_id, user_id, read_at \
                 FROM {reads_table} \
                 WHERE conversation_id = $1 AND message_id = ANY($2) AND user_id = ANY($3)"
            )))
            .bind(conversation_id)
            .bind(&message_ids)
            .bind(&member_ids)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .map(|row| ThreadMessageRead {
                message_id: row.get("message_id"),
                user_id: i64::from(row.get::<i32, _>("user_id")),
                read_at: row.get("read_at"),
            })
            .collect::<Vec<_>>()
        };

        let attachments = if message_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT id, message_id, conversation_id, file_name, mime_type, media_kind, file_size, \
                        width, height, duration_seconds, created_at \
                 FROM {attachments_table} WHERE message_id = ANY($1) \
                 ORDER BY message_id, created_at, file_name, id"
            )))
            .bind(&message_ids)
            .fetch_all(&mut *conn)
            .await?
            .iter()
            .map(thread_attachment_from_row)
            .collect::<Vec<_>>()
        };
        let reactions = if lightweight || message_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT message_id, user_id, emoji \
                 FROM {reactions_table} WHERE message_id = ANY($1) \
                 ORDER BY message_id, created_at, id"
            )))
            .bind(&message_ids)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .map(|row| ThreadReaction {
                message_id: row.get("message_id"),
                user_id: i64::from(row.get::<i32, _>("user_id")),
                emoji: row.get("emoji"),
            })
            .collect::<Vec<_>>()
        };
        let poll_votes = if message_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT message_id, user_id, option_index \
                 FROM {poll_votes_table} WHERE message_id = ANY($1)"
            )))
            .bind(&message_ids)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .map(|row| ThreadPollVote {
                message_id: row.get("message_id"),
                user_id: i64::from(row.get::<i32, _>("user_id")),
                option_index: row.get("option_index"),
            })
            .collect::<Vec<_>>()
        };

        let mut reference_id_set = messages
            .iter()
            .flat_map(|message| {
                [
                    message.reply_to_message_id.clone(),
                    message.forward_from_message_id.clone(),
                ]
            })
            .flatten()
            .collect::<HashSet<_>>();
        reference_id_set.extend(extra_reference_ids.iter().cloned());
        let reference_ids = reference_id_set.into_iter().collect::<Vec<_>>();
        let select_messages = format!(
            "SELECT id, conversation_id, sender_user_id, kind, body, reply_to_message_id, task_id, \
                    task_preview_json, created_at, edited_at, forward_from_message_id, client_message_id, \
                    conversation_seq, is_deleted, deleted_at, deleted_by_user_id, deleted_reason, body_format \
             FROM {messages_table}"
        );
        let reference_messages = if reference_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "{select_messages} WHERE id = ANY($1)"
            )))
            .bind(&reference_ids)
            .fetch_all(&mut *conn)
            .await?
            .iter()
            .map(thread_message_from_row)
            .collect::<Vec<_>>()
        };
        let reference_attachments = if reference_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT id, message_id, conversation_id, file_name, mime_type, media_kind, file_size, \
                        width, height, duration_seconds, created_at \
                 FROM {attachments_table} WHERE message_id = ANY($1) \
                 ORDER BY message_id, created_at, file_name, id"
            )))
            .bind(&reference_ids)
            .fetch_all(&mut *conn)
            .await?
            .iter()
            .map(thread_attachment_from_row)
            .collect::<Vec<_>>()
        };
        let reference_user_ids = messages
            .iter()
            .chain(reference_messages.iter())
            .map(|message| message.sender_user_id as i32)
            .collect::<HashSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let reference_users = if reference_user_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query(
                "SELECT id, username, full_name, department, job_title, role, is_active, avatar_url \
                 FROM app.users WHERE id = ANY($1)",
            )
            .bind(&reference_user_ids)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .map(|row| ThreadUserRef {
                user_id: i64::from(row.get::<i32, _>("id")),
                username: row.get("username"),
                full_name: row.get("full_name"),
                department: row.get("department"),
                job_title: row.get("job_title"),
                role: row.get("role"),
                is_active: row.get("is_active"),
                avatar_url: row.get("avatar_url"),
            })
            .collect::<Vec<_>>()
        };

        let action_message_ids = messages
            .iter()
            .filter(|message| !message.is_deleted)
            .map(|message| message.id.clone())
            .collect::<Vec<_>>();
        let action_cards = self
            .load_thread_action_cards_on_conn(conn, &action_message_ids)
            .await?;

        Ok(ThreadHistoryPage {
            conversation_id: conversation_id.to_string(),
            conversation_kind,
            older_cursor_message_id: if has_older {
                messages.first().map(|message| message.id.clone())
            } else {
                None
            },
            newer_cursor_message_id: if has_newer {
                messages.last().map(|message| message.id.clone())
            } else {
                None
            },
            viewer_last_read_message_id: viewer_state
                .and_then(|state| state.last_read_message_id.clone()),
            viewer_last_read_at: viewer_state.and_then(|state| state.last_read_at),
            has_older,
            has_newer,
            cursor_invalid,
            items: messages,
            members,
            states,
            reads,
            read_count_overrides: HashMap::new(),
            attachments,
            reactions,
            reference_messages,
            reference_attachments,
            reference_users,
            poll_votes,
            action_cards,
            lightweight,
        })
    }

    async fn load_message_response_page_on_conn(
        &self,
        conn: &mut PgConnection,
        viewer_user_id: i64,
        conversation_id: &str,
        conversation_kind: String,
        message_id: &str,
    ) -> Result<ThreadHistoryPage, StoreError> {
        let row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "{} WHERE id = $1 AND conversation_id = $2",
            self.thread_message_select_sql()
        )))
        .bind(message_id)
        .bind(conversation_id)
        .fetch_optional(&mut *conn)
        .await?;
        let Some(row) = row else {
            return Err(StoreError::MessageNotFound);
        };
        let message = thread_message_from_row(&row);

        let members_table = self.schema.qualified_table("chat_members");
        let states_table = self.schema.qualified_table("chat_conversation_user_state");
        let messages_table = self.schema.qualified_table("chat_messages");
        let reads_table = self.schema.qualified_table("chat_message_reads");
        let attachments_table = self.schema.qualified_table("chat_message_attachments");
        let reactions_table = self.schema.qualified_table("chat_message_reactions");
        let poll_votes_table = self.schema.qualified_table("chat_poll_votes");

        let mut reference_id_set = HashSet::new();
        reference_id_set.extend(message.reply_to_message_id.clone());
        reference_id_set.extend(message.forward_from_message_id.clone());
        let reference_ids = reference_id_set.iter().cloned().collect::<Vec<_>>();
        let select_messages = format!(
            "SELECT id, conversation_id, sender_user_id, kind, body, reply_to_message_id, task_id, \
                    task_preview_json, created_at, edited_at, forward_from_message_id, client_message_id, \
                    conversation_seq, is_deleted, deleted_at, deleted_by_user_id, deleted_reason, body_format \
             FROM {messages_table}"
        );
        let reference_messages = if reference_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "{select_messages} WHERE id = ANY($1)"
            )))
            .bind(&reference_ids)
            .fetch_all(&mut *conn)
            .await?
            .iter()
            .map(thread_message_from_row)
            .collect::<Vec<_>>()
        };

        let mut detail_user_id_set = HashSet::new();
        detail_user_id_set.insert(message.sender_user_id as i32);
        for reference in &reference_messages {
            detail_user_id_set.insert(reference.sender_user_id as i32);
        }
        let detail_user_ids = detail_user_id_set.into_iter().collect::<Vec<_>>();
        let members = if detail_user_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT m.conversation_id, m.user_id, m.member_role, m.joined_at, \
                        u.username, u.full_name, u.department, u.job_title, u.role, u.is_active, u.avatar_url, \
                        (SELECT max(s.last_seen_at) FROM app.sessions s \
                          WHERE s.user_id = m.user_id AND s.status = 'active') AS session_last_seen_at, \
                        EXISTS (SELECT 1 FROM app.sessions s \
                          WHERE s.user_id = m.user_id AND s.status = 'active' \
                            AND s.last_seen_at >= now() - interval '2 minutes') AS session_online \
                 FROM {members_table} m \
                 JOIN app.users u ON u.id = m.user_id \
                 WHERE m.conversation_id = $1 AND m.left_at IS NULL AND m.user_id = ANY($2)"
            )))
            .bind(conversation_id)
            .bind(&detail_user_ids)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .map(|row| ConversationMember {
                user_id: i64::from(row.get::<i32, _>("user_id")),
                username: row.get("username"),
                full_name: row.get("full_name"),
                department: row.get("department"),
                job_title: row.get("job_title"),
                role: row.get("role"),
                is_active: row.get("is_active"),
                avatar_url: row.get("avatar_url"),
                member_role: row.get("member_role"),
                joined_at: row.get("joined_at"),
                session_last_seen_at: row.get("session_last_seen_at"),
                session_online: row.get("session_online"),
            })
            .collect::<Vec<_>>()
        };

        let mut read_count_overrides = HashMap::new();
        if viewer_user_id == message.sender_user_id {
            let read_count = sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(format!(
                "SELECT count(*)::bigint FROM {members_table} m \
                 WHERE m.conversation_id = $1 AND m.left_at IS NULL AND m.user_id <> $2 \
                   AND (\
                     EXISTS(\
                       SELECT 1 FROM {reads_table} r \
                       WHERE r.conversation_id = $1 AND r.message_id = $3 AND r.user_id = m.user_id\
                     ) OR EXISTS(\
                       SELECT 1 FROM {states_table} s \
                       WHERE s.conversation_id = $1 AND s.user_id = m.user_id \
                         AND (\
                           (s.last_read_seq > 0 AND $4 > 0 AND s.last_read_seq >= $4 AND s.last_read_at IS NOT NULL) \
                           OR (s.last_read_at IS NOT NULL AND s.last_read_at >= $5)\
                         )\
                     )\
                   )"
            )))
            .bind(conversation_id)
            .bind(message.sender_user_id as i32)
            .bind(&message.id)
            .bind(message.conversation_seq)
            .bind(message.created_at)
            .fetch_one(&mut *conn)
            .await?;
            read_count_overrides.insert(message.id.clone(), read_count.max(0) as usize);
        }

        let mut attachment_owner_ids = reference_id_set;
        attachment_owner_ids.insert(message.id.clone());
        let attachment_owner_ids = attachment_owner_ids.into_iter().collect::<Vec<_>>();
        let all_attachments = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT id, message_id, conversation_id, file_name, mime_type, media_kind, file_size, \
                    width, height, duration_seconds, created_at \
             FROM {attachments_table} WHERE message_id = ANY($1) \
             ORDER BY message_id, created_at, file_name, id"
        )))
        .bind(&attachment_owner_ids)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(thread_attachment_from_row)
        .collect::<Vec<_>>();
        let (attachments, reference_attachments): (Vec<_>, Vec<_>) = all_attachments
            .into_iter()
            .partition(|attachment| attachment.message_id == message.id);

        let reactions = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT message_id, user_id, emoji \
             FROM {reactions_table} WHERE message_id = $1 \
             ORDER BY created_at, id"
        )))
        .bind(&message.id)
        .fetch_all(&mut *conn)
        .await?
        .into_iter()
        .map(|row| ThreadReaction {
            message_id: row.get("message_id"),
            user_id: i64::from(row.get::<i32, _>("user_id")),
            emoji: row.get("emoji"),
        })
        .collect::<Vec<_>>();
        let poll_votes = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT message_id, user_id, option_index \
             FROM {poll_votes_table} WHERE message_id = $1"
        )))
        .bind(&message.id)
        .fetch_all(&mut *conn)
        .await?
        .into_iter()
        .map(|row| ThreadPollVote {
            message_id: row.get("message_id"),
            user_id: i64::from(row.get::<i32, _>("user_id")),
            option_index: row.get("option_index"),
        })
        .collect::<Vec<_>>();

        let reference_users = if detail_user_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query(
                "SELECT id, username, full_name, department, job_title, role, is_active, avatar_url \
                 FROM app.users WHERE id = ANY($1)",
            )
            .bind(&detail_user_ids)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .map(|row| ThreadUserRef {
                user_id: i64::from(row.get::<i32, _>("id")),
                username: row.get("username"),
                full_name: row.get("full_name"),
                department: row.get("department"),
                job_title: row.get("job_title"),
                role: row.get("role"),
                is_active: row.get("is_active"),
                avatar_url: row.get("avatar_url"),
            })
            .collect::<Vec<_>>()
        };
        let action_message_ids = if message.is_deleted {
            Vec::new()
        } else {
            vec![message.id.clone()]
        };
        let action_cards = self
            .load_thread_action_cards_on_conn(conn, &action_message_ids)
            .await?;

        Ok(ThreadHistoryPage {
            conversation_id: conversation_id.to_string(),
            conversation_kind,
            older_cursor_message_id: None,
            newer_cursor_message_id: None,
            viewer_last_read_message_id: None,
            viewer_last_read_at: None,
            has_older: false,
            has_newer: false,
            cursor_invalid: false,
            items: vec![message],
            members,
            states: Vec::new(),
            reads: Vec::new(),
            read_count_overrides,
            attachments,
            reactions,
            reference_messages,
            reference_attachments,
            reference_users,
            poll_votes,
            action_cards,
            lightweight: false,
        })
    }

    pub async fn get_thread_messages(
        &self,
        viewer_user_id: i64,
        conversation_id: &str,
        before_message_id: Option<&str>,
        after_message_id: Option<&str>,
        limit: i64,
    ) -> Result<ThreadHistoryPage, StoreError> {
        let before_message_id = before_message_id
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let after_message_id = after_message_id
            .map(str::trim)
            .filter(|value| !value.is_empty());
        if before_message_id.is_some() && after_message_id.is_some() {
            return Err(StoreError::ConflictingHistoryAnchors);
        }

        let conversations = self.schema.qualified_table("chat_conversations");
        let members_table = self.schema.qualified_table("chat_members");
        let messages_table = self.schema.qualified_table("chat_messages");

        let membership_row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT c.id, c.kind \
             FROM {conversations} c \
             JOIN {members_table} m ON m.conversation_id = c.id \
              AND m.user_id = $2 AND m.left_at IS NULL \
             WHERE c.id = $1 AND c.is_archived = false"
        )))
        .bind(conversation_id)
        .bind(viewer_user_id)
        .fetch_optional(&self.pool)
        .await?;
        let Some(membership_row) = membership_row else {
            let conversation_row = sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT is_archived FROM {conversations} WHERE id = $1"
            )))
            .bind(conversation_id)
            .fetch_optional(&self.pool)
            .await?;
            return if conversation_row
                .map(|row| row.get::<bool, _>("is_archived"))
                .is_some_and(|archived| !archived)
            {
                Err(StoreError::ConversationAccessDenied)
            } else {
                Err(StoreError::ConversationNotFound)
            };
        };
        let conversation_kind: String = membership_row.get("kind");
        let page_size = limit.clamp(1, 200) as usize;
        let direction = if before_message_id.is_some() {
            1
        } else if after_message_id.is_some() {
            2
        } else {
            0
        };

        let select_messages = format!(
            "SELECT id, conversation_id, sender_user_id, kind, body, reply_to_message_id, task_id, \
                    task_preview_json, created_at, edited_at, forward_from_message_id, client_message_id, \
                    conversation_seq, is_deleted, deleted_at, deleted_by_user_id, deleted_reason, body_format \
             FROM {messages_table}"
        );
        let anchor = if let Some(anchor_id) = before_message_id.or(after_message_id) {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "{select_messages} WHERE id = $1"
            )))
            .bind(anchor_id)
            .fetch_optional(&self.pool)
            .await?
            .map(|row| thread_message_from_row(&row))
        } else {
            None
        };
        let cursor_invalid = anchor
            .as_ref()
            .is_some_and(|message| direction != 0 && message.conversation_id != conversation_id)
            || (direction != 0 && anchor.is_none());

        let mut raw_messages = Vec::new();
        if direction == 0 || !cursor_invalid {
            let order = if direction == 2 {
                "ORDER BY m.conversation_seq ASC, m.created_at ASC, m.id ASC"
            } else {
                "ORDER BY m.conversation_seq DESC, m.created_at DESC, m.id DESC"
            };
            let mut sql = format!("{select_messages} m WHERE m.conversation_id = $1");
            if direction != 0 {
                let comparison = if direction == 1 { "<" } else { ">" };
                sql.push_str(&format!(
                    " AND ( \
                       ($3::boolean AND m.conversation_seq {comparison} $4) \
                       OR ((NOT $3::boolean) AND ( \
                         m.created_at {comparison} $5 \
                         OR (m.created_at = $5 AND m.id {comparison} $6) \
                       )) \
                     )"
                ));
            }
            sql.push(' ');
            sql.push_str(order);
            sql.push_str(" LIMIT $2");
            let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(conversation_id)
                .bind((page_size + 1) as i64);
            if direction != 0 {
                let anchor = anchor.as_ref().expect("valid history anchor");
                query = query
                    .bind(anchor.conversation_seq > 0)
                    .bind(anchor.conversation_seq)
                    .bind(anchor.created_at)
                    .bind(&anchor.id);
            }
            raw_messages = query
                .fetch_all(&self.pool)
                .await?
                .iter()
                .map(thread_message_from_row)
                .collect::<Vec<_>>();
        }

        let overfetch = raw_messages.len() > page_size;
        let mut messages = raw_messages.into_iter().take(page_size).collect::<Vec<_>>();
        if direction != 2 {
            messages.reverse();
        }
        let mut has_older = false;
        let mut has_newer = false;
        if !cursor_invalid {
            match direction {
                0 => has_older = overfetch,
                1 => {
                    has_older = overfetch;
                    has_newer = true;
                }
                _ => {
                    has_newer = overfetch;
                    has_older = true;
                }
            }
            if !messages.is_empty() {
                if !has_older {
                    has_older = self
                        .has_thread_message_relative(conversation_id, &messages[0], true)
                        .await?;
                }
                if !has_newer {
                    has_newer = self
                        .has_thread_message_relative(
                            conversation_id,
                            messages.last().expect("nonempty messages"),
                            false,
                        )
                        .await?;
                }
            }
        }

        self.load_thread_page_data(ThreadPageRequest {
            viewer_user_id,
            conversation_id,
            conversation_kind,
            messages,
            has_older,
            has_newer,
            cursor_invalid,
            lightweight: false,
            extra_reference_ids: &[],
        })
        .await
    }

    fn thread_message_select_sql(&self) -> String {
        let messages_table = self.schema.qualified_table("chat_messages");
        format!(
            "SELECT id, conversation_id, sender_user_id, kind, body, reply_to_message_id, task_id, \
                    task_preview_json, created_at, edited_at, forward_from_message_id, client_message_id, \
                    conversation_seq, is_deleted, deleted_at, deleted_by_user_id, deleted_reason, body_format \
             FROM {messages_table}"
        )
    }

    async fn load_thread_message_by_id(
        &self,
        message_id: &str,
    ) -> Result<Option<ThreadMessage>, StoreError> {
        let row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "{} WHERE id = $1",
            self.thread_message_select_sql()
        )))
        .bind(message_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.as_ref().map(thread_message_from_row))
    }

    async fn fetch_latest_thread_messages(
        &self,
        conversation_id: &str,
        limit: usize,
    ) -> Result<Vec<ThreadMessage>, StoreError> {
        let sql = format!(
            "{} m WHERE m.conversation_id = $1 \
             ORDER BY m.conversation_seq DESC, m.created_at DESC, m.id DESC LIMIT $2",
            self.thread_message_select_sql()
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(conversation_id)
            .bind(limit as i64)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows.iter().map(thread_message_from_row).collect())
    }

    async fn fetch_thread_messages_relative(
        &self,
        conversation_id: &str,
        anchor: &ThreadMessage,
        before: bool,
        limit: usize,
    ) -> Result<Vec<ThreadMessage>, StoreError> {
        let comparison = if before { "<" } else { ">" };
        let order = if before {
            "ORDER BY m.conversation_seq DESC, m.created_at DESC, m.id DESC"
        } else {
            "ORDER BY m.conversation_seq ASC, m.created_at ASC, m.id ASC"
        };
        let sql = format!(
            "{} m WHERE m.conversation_id = $1 \
             AND ( \
               ($3::boolean AND m.conversation_seq {comparison} $4) \
               OR ((NOT $3::boolean) AND ( \
                 m.created_at {comparison} $5 \
                 OR (m.created_at = $5 AND m.id {comparison} $6) \
               )) \
             ) \
             {order} LIMIT $2",
            self.thread_message_select_sql()
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(conversation_id)
            .bind(limit as i64)
            .bind(anchor.conversation_seq > 0)
            .bind(anchor.conversation_seq)
            .bind(anchor.created_at)
            .bind(&anchor.id)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows.iter().map(thread_message_from_row).collect())
    }

    async fn find_first_unread_message(
        &self,
        viewer_user_id: i64,
        conversation_id: &str,
        last_read_message_id: Option<&str>,
        last_read_seq: i64,
    ) -> Result<Option<ThreadMessage>, StoreError> {
        if last_read_seq > 0 {
            let sql = format!(
                "{} m WHERE m.conversation_id = $1 AND m.sender_user_id <> $2 \
                 AND m.conversation_seq > $3 \
                 ORDER BY m.conversation_seq ASC, m.id ASC LIMIT 1",
                self.thread_message_select_sql()
            );
            let row = sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(conversation_id)
                .bind(viewer_user_id)
                .bind(last_read_seq)
                .fetch_optional(&self.pool)
                .await?;
            return Ok(row.as_ref().map(thread_message_from_row));
        }
        let Some(last_read_message_id) = last_read_message_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            return Ok(None);
        };
        let Some(anchor) = self.load_thread_message_by_id(last_read_message_id).await? else {
            return Ok(None);
        };
        if anchor.conversation_id != conversation_id {
            return Ok(None);
        }
        let comparison = ">";
        let order = "ORDER BY m.created_at ASC, m.id ASC";
        let sql = format!(
            "{} m WHERE m.conversation_id = $1 AND m.sender_user_id <> $2 \
             AND ( \
               ($3::boolean AND m.conversation_seq {comparison} $4) \
               OR ((NOT $3::boolean) AND ( \
                 m.created_at {comparison} $5 \
                 OR (m.created_at = $5 AND m.id {comparison} $6) \
               )) \
             ) \
             {order} LIMIT 1",
            self.thread_message_select_sql()
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(conversation_id)
            .bind(viewer_user_id)
            .bind(anchor.conversation_seq > 0)
            .bind(anchor.conversation_seq)
            .bind(anchor.created_at)
            .bind(&anchor.id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(thread_message_from_row))
    }

    async fn require_thread_membership(
        &self,
        viewer_user_id: i64,
        conversation_id: &str,
    ) -> Result<(String, Option<String>), StoreError> {
        let conversations = self.schema.qualified_table("chat_conversations");
        let members_table = self.schema.qualified_table("chat_members");
        let membership_row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT c.id, c.kind, c.pinned_message_id \
             FROM {conversations} c \
             JOIN {members_table} m ON m.conversation_id = c.id \
              AND m.user_id = $2 AND m.left_at IS NULL \
             WHERE c.id = $1 AND c.is_archived = false"
        )))
        .bind(conversation_id)
        .bind(viewer_user_id)
        .fetch_optional(&self.pool)
        .await?;
        let Some(membership_row) = membership_row else {
            let conversation_row = sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT is_archived FROM {conversations} WHERE id = $1"
            )))
            .bind(conversation_id)
            .fetch_optional(&self.pool)
            .await?;
            return if conversation_row
                .map(|row| row.get::<bool, _>("is_archived"))
                .is_some_and(|archived| !archived)
            {
                Err(StoreError::ConversationAccessDenied)
            } else {
                Err(StoreError::ConversationNotFound)
            };
        };
        Ok((
            membership_row.get("kind"),
            membership_row.get("pinned_message_id"),
        ))
    }

    async fn list_pin_ids(
        &self,
        conversation_id: &str,
        legacy_pinned_message_id: Option<&str>,
    ) -> Result<Vec<String>, StoreError> {
        let pins_table = self.schema.qualified_table("chat_message_pins");
        let messages_table = self.schema.qualified_table("chat_messages");
        let table_available: bool = sqlx::query_scalar("SELECT to_regclass($1) IS NOT NULL")
            .bind(&pins_table)
            .fetch_one(&self.pool)
            .await?;
        let mut ids = if table_available {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT p.message_id \
                 FROM {pins_table} p \
                 JOIN {messages_table} m ON m.id = p.message_id \
                 WHERE p.conversation_id = $1 AND m.conversation_id = $1 AND m.is_deleted = false \
                 ORDER BY p.pinned_at DESC, p.message_id DESC"
            )))
            .bind(conversation_id)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|row| row.get::<String, _>("message_id"))
            .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        if let Some(legacy_id) = legacy_pinned_message_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            let live_legacy = sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT 1 FROM {messages_table} \
                 WHERE id = $1 AND conversation_id = $2 AND is_deleted = false LIMIT 1"
            )))
            .bind(legacy_id)
            .bind(conversation_id)
            .fetch_optional(&self.pool)
            .await?
            .is_some();
            if live_legacy && !ids.iter().any(|id| id == legacy_id) {
                ids.insert(0, legacy_id.to_string());
            }
        }
        Ok(ids)
    }

    pub async fn get_thread_bootstrap(
        &self,
        viewer_user_id: i64,
        conversation_id: &str,
        focus_message_id: Option<&str>,
        limit: i64,
        lightweight: bool,
    ) -> Result<ThreadBootstrapPage, StoreError> {
        let focus_message_id = focus_message_id
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let page_size = limit.clamp(1, 100) as usize;
        let (conversation_kind, pinned_message_id) = self
            .require_thread_membership(viewer_user_id, conversation_id)
            .await?;

        let focus_anchor = if let Some(focus_id) = focus_message_id {
            self.load_thread_message_by_id(focus_id).await?
        } else {
            None
        };
        let mut anchor_message =
            focus_anchor.filter(|message| message.conversation_id == conversation_id);
        let mut anchor_is_first_unread = false;
        if anchor_message.is_none() && focus_message_id.is_none() {
            let states_table = self.schema.qualified_table("chat_conversation_user_state");
            let viewer_state_row = sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT last_read_message_id, last_read_seq, unread_count \
                 FROM {states_table} WHERE conversation_id = $1 AND user_id = $2"
            )))
            .bind(conversation_id)
            .bind(viewer_user_id)
            .fetch_optional(&self.pool)
            .await?;
            if let Some(row) = viewer_state_row {
                let unread_count = row.get::<i32, _>("unread_count");
                let last_read_seq = row.get::<i64, _>("last_read_seq");
                let last_read_message_id: Option<String> = row.get("last_read_message_id");
                let boundary_known = last_read_seq > 0
                    || last_read_message_id
                        .as_deref()
                        .is_some_and(|value| !value.trim().is_empty());
                if unread_count > 0 && boundary_known {
                    anchor_message = self
                        .find_first_unread_message(
                            viewer_user_id,
                            conversation_id,
                            last_read_message_id.as_deref(),
                            last_read_seq,
                        )
                        .await?;
                    anchor_is_first_unread = anchor_message.is_some();
                }
            }
        }

        let mut has_older: bool;
        let mut has_newer = false;
        let messages = if let Some(anchor) = anchor_message.clone() {
            let older_limit = (page_size - 1) / 2;
            let newer_limit = (page_size - older_limit).max(1);
            let older_raw = self
                .fetch_thread_messages_relative(conversation_id, &anchor, true, older_limit + 1)
                .await?;
            let after_probe_limit = newer_limit;
            let after_raw = self
                .fetch_thread_messages_relative(conversation_id, &anchor, false, after_probe_limit)
                .await?;
            let mut older_messages = older_raw
                .iter()
                .take(older_limit)
                .cloned()
                .collect::<Vec<_>>();
            older_messages.reverse();
            let after_capacity = newer_limit.saturating_sub(1);
            has_newer = after_raw.len() > after_capacity;
            let after_messages = after_raw
                .into_iter()
                .take(after_capacity)
                .collect::<Vec<_>>();
            let mut messages = older_messages;
            messages.push(anchor);
            messages.extend(after_messages);
            has_older = older_raw.len() > older_limit;
            if !messages.is_empty() {
                if !has_older {
                    has_older = self
                        .has_thread_message_relative(conversation_id, &messages[0], true)
                        .await?;
                }
                if !has_newer {
                    has_newer = self
                        .has_thread_message_relative(
                            conversation_id,
                            messages.last().expect("nonempty anchor window"),
                            false,
                        )
                        .await?;
                }
            }
            messages
        } else {
            let latest_raw = self
                .fetch_latest_thread_messages(conversation_id, page_size + 1)
                .await?;
            has_older = latest_raw.len() > page_size;
            let mut messages = latest_raw.into_iter().take(page_size).collect::<Vec<_>>();
            messages.reverse();
            messages
        };

        let pinned_message_ids = self
            .list_pin_ids(conversation_id, pinned_message_id.as_deref())
            .await?;
        let history = self
            .load_thread_page_data(ThreadPageRequest {
                viewer_user_id,
                conversation_id,
                conversation_kind,
                messages,
                has_older,
                has_newer,
                cursor_invalid: false,
                lightweight,
                extra_reference_ids: &pinned_message_ids,
            })
            .await?;
        Ok(ThreadBootstrapPage {
            history,
            initial_anchor_mode: if anchor_is_first_unread {
                "first_unread".to_string()
            } else if anchor_message.is_some() {
                "message".to_string()
            } else {
                "bottom".to_string()
            },
            initial_anchor_message_id: anchor_message.map(|message| message.id),
            pinned_message_id: pinned_message_id
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            pinned_message_ids,
        })
    }

    pub async fn load_message_enrichment_page(
        &self,
        conversation_id: &str,
        message_id: &str,
        member_user_ids: &[i64],
    ) -> Result<Option<MessageEnrichmentPage>, StoreError> {
        let mut requested_user_ids = member_user_ids
            .iter()
            .copied()
            .filter(|user_id| *user_id > 0)
            .collect::<Vec<_>>();
        requested_user_ids.sort_unstable();
        requested_user_ids.dedup();
        if conversation_id.trim().is_empty()
            || message_id.trim().is_empty()
            || requested_user_ids.is_empty()
        {
            return Ok(None);
        }
        let conversations = self.schema.qualified_table("chat_conversations");
        let message_sql = format!(
            "{} WHERE conversation_id = $1 AND id = $2",
            self.thread_message_select_sql()
        );
        let Some(message) = sqlx::query(sqlx::AssertSqlSafe(message_sql))
            .bind(conversation_id)
            .bind(message_id)
            .fetch_optional(&self.pool)
            .await?
            .map(|row| thread_message_from_row(&row))
        else {
            return Ok(None);
        };
        let Some(conversation_row) = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT kind, task_id FROM {conversations} WHERE id = $1"
        )))
        .bind(conversation_id)
        .fetch_optional(&self.pool)
        .await?
        else {
            return Ok(None);
        };
        let conversation_kind: String = conversation_row.get("kind");
        let conversation_task_id: Option<String> = conversation_row.get("task_id");
        let viewer_user_id = requested_user_ids[0];
        let extra_reference_ids: [String; 0] = [];
        let page = self
            .load_thread_page_data(ThreadPageRequest {
                viewer_user_id,
                conversation_id,
                conversation_kind,
                messages: vec![message],
                has_older: false,
                has_newer: false,
                cursor_invalid: false,
                lightweight: false,
                extra_reference_ids: &extra_reference_ids,
            })
            .await?;
        let active_member_ids = page
            .members
            .iter()
            .map(|member| member.user_id)
            .collect::<HashSet<_>>();
        let member_user_ids = requested_user_ids
            .into_iter()
            .filter(|user_id| active_member_ids.contains(user_id))
            .collect::<Vec<_>>();
        if member_user_ids.is_empty() {
            return Ok(None);
        }
        Ok(Some(MessageEnrichmentPage {
            page,
            member_user_ids,
            conversation_task_id,
        }))
    }

    pub async fn hydrate_thread_messages(
        &self,
        viewer_user_id: i64,
        conversation_id: &str,
        message_ids: &[String],
    ) -> Result<ThreadHydratePage, StoreError> {
        self.require_thread_membership(viewer_user_id, conversation_id)
            .await?;
        if message_ids.is_empty() {
            return Ok(ThreadHydratePage {
                items: Vec::new(),
                members: Vec::new(),
                states: Vec::new(),
                reads: Vec::new(),
                reactions: Vec::new(),
                action_cards: Vec::new(),
            });
        }
        let members_table = self.schema.qualified_table("chat_members");
        let states_table = self.schema.qualified_table("chat_conversation_user_state");
        let reads_table = self.schema.qualified_table("chat_message_reads");
        let reactions_table = self.schema.qualified_table("chat_message_reactions");
        let messages_sql = format!(
            "{} WHERE conversation_id = $1 AND id = ANY($2)",
            self.thread_message_select_sql()
        );
        let items = sqlx::query(sqlx::AssertSqlSafe(messages_sql))
            .bind(conversation_id)
            .bind(message_ids)
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(thread_message_from_row)
            .collect::<Vec<_>>();
        if items.is_empty() {
            return Ok(ThreadHydratePage {
                items,
                members: Vec::new(),
                states: Vec::new(),
                reads: Vec::new(),
                reactions: Vec::new(),
                action_cards: Vec::new(),
            });
        }

        let member_rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT m.conversation_id, m.user_id, m.member_role, m.joined_at, \
                    u.username, u.full_name, u.department, u.job_title, u.role, u.is_active, u.avatar_url, \
                    (SELECT max(s.last_seen_at) FROM app.sessions s \
                      WHERE s.user_id = m.user_id AND s.status = 'active') AS session_last_seen_at, \
                    EXISTS (SELECT 1 FROM app.sessions s \
                      WHERE s.user_id = m.user_id AND s.status = 'active' \
                        AND s.last_seen_at >= now() - interval '2 minutes') AS session_online \
             FROM {members_table} m \
             JOIN app.users u ON u.id = m.user_id \
             WHERE m.conversation_id = $1 AND m.left_at IS NULL"
        )))
        .bind(conversation_id)
        .fetch_all(&self.pool)
        .await?;
        let members = member_rows
            .into_iter()
            .map(|row| ConversationMember {
                user_id: i64::from(row.get::<i32, _>("user_id")),
                username: row.get("username"),
                full_name: row.get("full_name"),
                department: row.get("department"),
                job_title: row.get("job_title"),
                role: row.get("role"),
                is_active: row.get("is_active"),
                avatar_url: row.get("avatar_url"),
                member_role: row.get("member_role"),
                joined_at: row.get("joined_at"),
                session_last_seen_at: row.get("session_last_seen_at"),
                session_online: row.get("session_online"),
            })
            .collect::<Vec<_>>();
        let member_ids = members
            .iter()
            .map(|member| member.user_id as i32)
            .collect::<Vec<_>>();
        let states = if member_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT user_id, last_read_message_id, last_read_at, last_read_seq \
                 FROM {states_table} WHERE conversation_id = $1 AND user_id = ANY($2)"
            )))
            .bind(conversation_id)
            .bind(&member_ids)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|row| ThreadReadState {
                user_id: i64::from(row.get::<i32, _>("user_id")),
                last_read_message_id: row.get("last_read_message_id"),
                last_read_at: row.get("last_read_at"),
                last_read_seq: row.get("last_read_seq"),
            })
            .collect::<Vec<_>>()
        };
        let hydrate_message_ids = items
            .iter()
            .map(|message| message.id.clone())
            .collect::<Vec<_>>();
        let reads = if member_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT message_id, user_id, read_at \
                 FROM {reads_table} \
                 WHERE conversation_id = $1 AND message_id = ANY($2) AND user_id = ANY($3)"
            )))
            .bind(conversation_id)
            .bind(&hydrate_message_ids)
            .bind(&member_ids)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|row| ThreadMessageRead {
                message_id: row.get("message_id"),
                user_id: i64::from(row.get::<i32, _>("user_id")),
                read_at: row.get("read_at"),
            })
            .collect::<Vec<_>>()
        };
        let reactions = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT message_id, user_id, emoji \
             FROM {reactions_table} WHERE message_id = ANY($1) \
             ORDER BY message_id, created_at, id"
        )))
        .bind(&hydrate_message_ids)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(|row| ThreadReaction {
            message_id: row.get("message_id"),
            user_id: i64::from(row.get::<i32, _>("user_id")),
            emoji: row.get("emoji"),
        })
        .collect::<Vec<_>>();
        let action_message_ids = items
            .iter()
            .filter(|message| !message.is_deleted)
            .map(|message| message.id.clone())
            .collect::<Vec<_>>();
        let action_cards = self.load_thread_action_cards(&action_message_ids).await?;
        Ok(ThreadHydratePage {
            items,
            members,
            states,
            reads,
            reactions,
            action_cards,
        })
    }
}

fn thread_message_from_row(row: &sqlx::postgres::PgRow) -> ThreadMessage {
    ThreadMessage {
        id: row.get("id"),
        conversation_id: row.get("conversation_id"),
        sender_user_id: i64::from(row.get::<i32, _>("sender_user_id")),
        kind: row.get("kind"),
        body: row.get("body"),
        reply_to_message_id: row.get("reply_to_message_id"),
        task_id: row.get("task_id"),
        task_preview_json: row.get("task_preview_json"),
        created_at: row.get("created_at"),
        edited_at: row.get("edited_at"),
        forward_from_message_id: row.get("forward_from_message_id"),
        client_message_id: row.get("client_message_id"),
        conversation_seq: row.get("conversation_seq"),
        is_deleted: row.get("is_deleted"),
        deleted_at: row.get("deleted_at"),
        deleted_by_user_id: row
            .get::<Option<i32>, _>("deleted_by_user_id")
            .map(i64::from),
        deleted_reason: row.get("deleted_reason"),
        body_format: row.get("body_format"),
    }
}

fn thread_attachment_from_row(row: &sqlx::postgres::PgRow) -> ThreadAttachment {
    ThreadAttachment {
        id: row.get("id"),
        message_id: row.get("message_id"),
        conversation_id: row.get("conversation_id"),
        file_name: row.get("file_name"),
        mime_type: row.get("mime_type"),
        media_kind: row.get("media_kind"),
        file_size: i64::from(row.get::<i32, _>("file_size")),
        width: row.get("width"),
        height: row.get("height"),
        duration_seconds: row.get("duration_seconds"),
        created_at: row.get("created_at"),
    }
}

async fn table_exists(pool: &PgPool, schema: &str) -> Result<bool, sqlx::Error> {
    let row = sqlx::query(
        "SELECT EXISTS (\
            SELECT 1 FROM information_schema.tables \
            WHERE table_schema = $1 AND table_name = 'chat_conversations'\
        ) AS exists",
    )
    .bind(schema)
    .fetch_one(pool)
    .await?;
    Ok(row.get::<bool, _>("exists"))
}

pub async fn detect_chat_schema(pool: &PgPool) -> Result<ChatSchema, StoreError> {
    if table_exists(pool, "chat").await? {
        return Ok(ChatSchema::Chat);
    }
    if table_exists(pool, "public").await? {
        return Ok(ChatSchema::PublicLegacy);
    }
    Err(StoreError::SchemaNotFound)
}

fn schema_type_matches(data_type: &str, type_kind: &str) -> bool {
    match type_kind {
        "text" => matches!(data_type, "character varying" | "character" | "text"),
        "integer" => data_type == "integer",
        "bigint" => data_type == "bigint",
        "boolean" => data_type == "boolean",
        "timestamptz" => data_type == "timestamp with time zone",
        _ => unreachable!("unknown schema column type kind"),
    }
}

async fn unique_column_sets(
    pool: &PgPool,
    schemas: &[&str],
) -> Result<Vec<sqlx::postgres::PgRow>, sqlx::Error> {
    let schema_values = schemas
        .iter()
        .map(|schema| (*schema).to_string())
        .collect::<Vec<_>>();
    let query = r"
        SELECT tc.table_schema, tc.table_name,
               array_agg(kcu.column_name ORDER BY kcu.ordinal_position) AS columns
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON kcu.table_schema = tc.table_schema
         AND kcu.table_name = tc.table_name
         AND kcu.constraint_name = tc.constraint_name
        WHERE tc.table_schema = ANY($1)
          AND tc.constraint_type IN ('UNIQUE', 'PRIMARY KEY')
        GROUP BY tc.table_schema, tc.table_name, tc.constraint_name
        UNION ALL
        SELECT nsp.nspname AS table_schema,
               tables.relname AS table_name,
               array_agg(att.attname ORDER BY keys.ord) AS columns
        FROM pg_index ix
        JOIN pg_class indexes ON indexes.oid = ix.indexrelid
        JOIN pg_class tables ON tables.oid = ix.indrelid
        JOIN pg_namespace nsp ON nsp.oid = tables.relnamespace
        JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS keys(attnum, ord)
          ON keys.ord <= ix.indnkeyatts
        JOIN pg_attribute att ON att.attrelid = tables.oid AND att.attnum = keys.attnum
        WHERE nsp.nspname = ANY($1)
          AND ix.indisunique
          AND ix.indpred IS NULL
          AND ix.indisvalid
          AND ix.indisready
          AND NOT EXISTS (
            SELECT 1
            FROM generate_subscripts(ix.indkey, 1) AS expression_key(ord)
            WHERE expression_key.ord <= ix.indnkeyatts
              AND ix.indkey[expression_key.ord] = 0
          )
        GROUP BY nsp.nspname, tables.relname, indexes.relname
    ";
    sqlx::query(query)
        .bind(&schema_values)
        .fetch_all(pool)
        .await
}

async fn validate_app_runtime_schema_contract(pool: &PgPool) -> Result<(), StoreError> {
    let required = vec![
        (
            "app",
            "users",
            vec![
                ("id", "integer"),
                ("username", "text"),
                ("full_name", "text"),
                ("email", "text"),
                ("mailbox_email", "text"),
                ("mailbox_login", "text"),
                ("avatar_url", "text"),
                ("role", "text"),
                ("is_active", "boolean"),
                ("use_custom_permissions", "boolean"),
                ("custom_permissions_json", "text"),
                ("department", "text"),
                ("job_title", "text"),
            ],
        ),
        (
            "app",
            "sessions",
            vec![
                ("session_id", "text"),
                ("user_id", "integer"),
                ("status", "text"),
                ("is_active", "boolean"),
                ("trusted_device_id", "text"),
                ("client_device_key_hash", "text"),
                ("login_network_zone", "text"),
                ("ip_address", "text"),
                ("last_seen_at", "timestamptz"),
                ("created_at", "timestamptz"),
                ("expires_at", "timestamptz"),
            ],
        ),
        (
            "app",
            "trusted_devices",
            vec![
                ("id", "text"),
                ("user_id", "integer"),
                ("is_active", "boolean"),
                ("revoked_at", "timestamptz"),
                ("expires_at", "timestamptz"),
            ],
        ),
        (
            "app",
            "mobile_biometric_credentials",
            vec![
                ("user_id", "integer"),
                ("client_device_key_hash", "text"),
                ("is_active", "boolean"),
                ("revoked_at", "timestamptz"),
            ],
        ),
        (
            "system",
            "auth_runtime_items",
            vec![
                ("namespace", "text"),
                ("item_key", "text"),
                ("expires_at", "timestamptz"),
            ],
        ),
        (
            "app",
            "hub_tasks",
            vec![
                ("id", "text"),
                ("title", "text"),
                ("status", "text"),
                ("assignee_full_name", "text"),
                ("due_at", "text"),
                ("completed_at", "text"),
                ("reviewed_at", "text"),
                ("submitted_at", "text"),
                ("updated_at", "text"),
                ("created_at", "text"),
                ("assignee_user_id", "integer"),
                ("assignee_user_ids", "text"),
                ("created_by_user_id", "integer"),
                ("controller_user_id", "integer"),
                ("observer_user_ids", "text"),
                ("department_id", "text"),
                ("visibility_scope", "text"),
            ],
        ),
        (
            "app",
            "department_memberships",
            vec![
                ("user_id", "integer"),
                ("department_id", "text"),
                ("role", "text"),
                ("is_active", "boolean"),
            ],
        ),
        (
            "app",
            "task_delegate_user_links",
            vec![
                ("owner_user_id", "integer"),
                ("delegate_user_id", "integer"),
                ("is_active", "boolean"),
            ],
        ),
        (
            "app",
            "ai_pending_actions",
            vec![
                ("id", "text"),
                ("action_type", "text"),
                ("status", "text"),
                ("conversation_id", "text"),
                ("message_id", "text"),
                ("requester_user_id", "integer"),
                ("database_id", "text"),
                ("preview_json", "text"),
                ("result_json", "text"),
                ("error_text", "text"),
                ("expires_at", "timestamptz"),
                ("executed_by_user_id", "integer"),
                ("created_at", "timestamptz"),
                ("updated_at", "timestamptz"),
            ],
        ),
        (
            "app",
            "mail_send_idempotency",
            vec![
                ("user_id", "integer"),
                ("idempotency_key", "text"),
                ("status", "text"),
                ("response_json", "text"),
            ],
        ),
    ];
    let table_names = required
        .iter()
        .map(|(schema, table, _)| format!("{schema}.{table}"))
        .collect::<Vec<_>>();
    let rows = sqlx::query(
        "SELECT table_schema, table_name, column_name, data_type \
         FROM information_schema.columns \
         WHERE table_schema || '.' || table_name = ANY($1)",
    )
    .bind(&table_names)
    .fetch_all(pool)
    .await?;
    let mut missing = Vec::new();
    let mut existing_tables = HashSet::new();
    for (schema, table, columns) in required {
        let table_rows = rows
            .iter()
            .filter(|row| {
                row.get::<String, _>("table_schema") == schema
                    && row.get::<String, _>("table_name") == table
            })
            .collect::<Vec<_>>();
        if table_rows.is_empty() {
            missing.push(format!("table {schema}.{table}"));
            continue;
        }
        existing_tables.insert((schema, table));
        for (column, type_kind) in columns {
            let Some(row) = table_rows
                .iter()
                .find(|row| row.get::<String, _>("column_name") == column)
            else {
                missing.push(format!("column {schema}.{table}.{column}"));
                continue;
            };
            let data_type = row.get::<String, _>("data_type");
            if !schema_type_matches(&data_type, type_kind) {
                let expected = match type_kind {
                    "text" => "text-compatible",
                    "timestamptz" => "timestamp with time zone",
                    other => other,
                };
                missing.push(format!(
                    "column type {schema}.{table}.{column} expected {expected}"
                ));
            }
        }
    }
    let constraint_rows = unique_column_sets(pool, &["app", "system"]).await?;
    let has_unique = |schema: &str, table: &str, columns: &[&str]| {
        let mut expected = columns.to_vec();
        expected.sort_unstable();
        constraint_rows.iter().any(|row| {
            if row.get::<String, _>("table_schema") != schema
                || row.get::<String, _>("table_name") != table
            {
                return false;
            }
            let mut actual = row.get::<Vec<String>, _>("columns");
            actual.sort_unstable();
            actual == expected
        })
    };
    for (schema, table, columns) in [
        ("app", "users", vec!["id"]),
        ("app", "sessions", vec!["session_id"]),
        (
            "system",
            "auth_runtime_items",
            vec!["namespace", "item_key"],
        ),
    ] {
        if existing_tables.contains(&(schema, table)) && !has_unique(schema, table, &columns) {
            missing.push(format!(
                "unique constraint {schema}.{table}({})",
                columns.join(",")
            ));
        }
    }
    if missing.is_empty() {
        Ok(())
    } else {
        Err(StoreError::SchemaContractMissing(missing.join("; ")))
    }
}

async fn validate_write_schema_contract(
    pool: &PgPool,
    schema: ChatSchema,
) -> Result<(), StoreError> {
    validate_app_runtime_schema_contract(pool).await?;
    let schema_name = schema.as_str();
    let required_tables = [
        "chat_conversations",
        "chat_members",
        "chat_messages",
        "chat_event_outbox",
        "chat_conversation_user_state",
        "chat_message_mentions",
        "chat_message_attachments",
        "chat_message_reads",
        "chat_message_reactions",
        "chat_poll_votes",
        "chat_group_settings",
        "chat_group_limits",
        "chat_group_restrictions",
        "chat_group_permissions",
    ];
    let introspected_tables = required_tables
        .iter()
        .copied()
        .chain(std::iter::once("chat_message_pins"))
        .collect::<Vec<_>>();
    let existing_tables = sqlx::query(
        "SELECT table_name FROM information_schema.tables \
         WHERE table_schema = $1 AND table_name = ANY($2)",
    )
    .bind(schema_name)
    .bind(introspected_tables.as_slice())
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|row| row.get::<String, _>("table_name"))
    .collect::<HashSet<_>>();
    let mut missing = required_tables
        .iter()
        .filter(|table| !existing_tables.contains(**table))
        .map(|table| format!("table {schema_name}.{table}"))
        .collect::<Vec<_>>();

    let required_columns = [
        (
            "chat_conversations",
            vec![
                "id",
                "kind",
                "title",
                "avatar_url",
                "task_id",
                "is_archived",
                "last_message_seq",
                "last_message_id",
                "last_message_at",
                "created_at",
                "updated_at",
                "pinned_message_id",
                "pinned_at",
            ],
        ),
        (
            "chat_members",
            vec![
                "conversation_id",
                "user_id",
                "member_role",
                "joined_at",
                "left_at",
            ],
        ),
        (
            "chat_group_settings",
            vec!["conversation_id", "posting_policy"],
        ),
        (
            "chat_group_limits",
            vec!["conversation_id", "slow_mode_seconds"],
        ),
        (
            "chat_group_restrictions",
            vec!["conversation_id", "user_id", "restricted_until"],
        ),
        (
            "chat_group_permissions",
            vec!["conversation_id", "members_send_files"],
        ),
        (
            "chat_messages",
            vec![
                "id",
                "conversation_id",
                "sender_user_id",
                "kind",
                "body_format",
                "body",
                "conversation_seq",
                "client_message_id",
                "reply_to_message_id",
                "forward_from_message_id",
                "task_id",
                "task_preview_json",
                "created_at",
                "edited_at",
                "is_deleted",
                "deleted_at",
                "deleted_by_user_id",
                "deleted_reason",
            ],
        ),
        (
            "chat_event_outbox",
            vec![
                "id",
                "event_type",
                "target_scope",
                "target_user_id",
                "conversation_id",
                "message_id",
                "payload_json",
                "dedupe_key",
                "status",
                "attempt_count",
                "next_attempt_at",
                "last_error",
                "created_at",
                "updated_at",
            ],
        ),
        (
            "chat_conversation_user_state",
            vec![
                "conversation_id",
                "user_id",
                "last_read_message_id",
                "last_read_seq",
                "last_read_at",
                "unread_count",
                "unread_mention_count",
                "is_pinned",
                "is_muted",
                "muted_until",
                "is_archived",
                "opened_at",
                "updated_at",
            ],
        ),
        (
            "chat_message_mentions",
            vec!["message_id", "conversation_id", "user_id", "created_at"],
        ),
        (
            "chat_message_attachments",
            vec![
                "id",
                "message_id",
                "conversation_id",
                "file_name",
                "mime_type",
                "media_kind",
                "file_size",
                "width",
                "height",
                "duration_seconds",
                "created_at",
            ],
        ),
        (
            "chat_message_reads",
            vec!["message_id", "conversation_id", "user_id", "read_at"],
        ),
        (
            "chat_message_reactions",
            vec![
                "id",
                "message_id",
                "conversation_id",
                "user_id",
                "emoji",
                "created_at",
            ],
        ),
        (
            "chat_poll_votes",
            vec![
                "id",
                "message_id",
                "conversation_id",
                "user_id",
                "option_index",
                "created_at",
            ],
        ),
        (
            "chat_message_pins",
            vec!["conversation_id", "message_id", "pinned_at"],
        ),
    ];
    let column_tables = required_columns
        .iter()
        .map(|(table, _)| *table)
        .collect::<Vec<_>>();
    let column_rows = sqlx::query(
        "SELECT table_name, column_name, data_type FROM information_schema.columns \
         WHERE table_schema = $1 AND table_name = ANY($2)",
    )
    .bind(schema_name)
    .bind(column_tables.as_slice())
    .fetch_all(pool)
    .await?;
    for (table, columns) in required_columns {
        if !existing_tables.contains(table) {
            continue;
        }
        for column in columns {
            if !column_rows.iter().any(|row| {
                row.get::<String, _>("table_name") == table
                    && row.get::<String, _>("column_name") == column
            }) {
                missing.push(format!("column {schema_name}.{table}.{column}"));
            }
        }
    }
    for (table, column, type_kind) in [
        ("chat_conversations", "id", "text"),
        ("chat_conversations", "kind", "text"),
        ("chat_conversations", "title", "text"),
        ("chat_conversations", "avatar_url", "text"),
        ("chat_conversations", "task_id", "text"),
        ("chat_conversations", "is_archived", "boolean"),
        ("chat_conversations", "last_message_seq", "bigint"),
        ("chat_conversations", "last_message_id", "text"),
        ("chat_conversations", "last_message_at", "timestamptz"),
        ("chat_conversations", "created_at", "timestamptz"),
        ("chat_conversations", "updated_at", "timestamptz"),
        ("chat_conversations", "pinned_message_id", "text"),
        ("chat_conversations", "pinned_at", "timestamptz"),
        ("chat_members", "conversation_id", "text"),
        ("chat_members", "user_id", "integer"),
        ("chat_members", "member_role", "text"),
        ("chat_members", "joined_at", "timestamptz"),
        ("chat_members", "left_at", "timestamptz"),
        ("chat_group_settings", "conversation_id", "text"),
        ("chat_group_settings", "posting_policy", "text"),
        ("chat_group_limits", "conversation_id", "text"),
        ("chat_group_limits", "slow_mode_seconds", "integer"),
        ("chat_group_restrictions", "conversation_id", "text"),
        ("chat_group_restrictions", "user_id", "integer"),
        ("chat_group_restrictions", "restricted_until", "timestamptz"),
        ("chat_group_permissions", "conversation_id", "text"),
        ("chat_group_permissions", "members_send_files", "boolean"),
        ("chat_messages", "id", "text"),
        ("chat_messages", "conversation_id", "text"),
        ("chat_messages", "sender_user_id", "integer"),
        ("chat_messages", "kind", "text"),
        ("chat_messages", "body_format", "text"),
        ("chat_messages", "body", "text"),
        ("chat_messages", "conversation_seq", "bigint"),
        ("chat_messages", "client_message_id", "text"),
        ("chat_messages", "reply_to_message_id", "text"),
        ("chat_messages", "forward_from_message_id", "text"),
        ("chat_messages", "task_id", "text"),
        ("chat_messages", "task_preview_json", "text"),
        ("chat_messages", "created_at", "timestamptz"),
        ("chat_messages", "edited_at", "timestamptz"),
        ("chat_messages", "is_deleted", "boolean"),
        ("chat_messages", "deleted_at", "timestamptz"),
        ("chat_messages", "deleted_by_user_id", "integer"),
        ("chat_messages", "deleted_reason", "text"),
        ("chat_event_outbox", "id", "integer"),
        ("chat_event_outbox", "event_type", "text"),
        ("chat_event_outbox", "target_scope", "text"),
        ("chat_event_outbox", "target_user_id", "integer"),
        ("chat_event_outbox", "conversation_id", "text"),
        ("chat_event_outbox", "message_id", "text"),
        ("chat_event_outbox", "payload_json", "text"),
        ("chat_event_outbox", "dedupe_key", "text"),
        ("chat_event_outbox", "status", "text"),
        ("chat_event_outbox", "attempt_count", "integer"),
        ("chat_event_outbox", "next_attempt_at", "timestamptz"),
        ("chat_event_outbox", "last_error", "text"),
        ("chat_event_outbox", "created_at", "timestamptz"),
        ("chat_event_outbox", "updated_at", "timestamptz"),
        ("chat_conversation_user_state", "conversation_id", "text"),
        ("chat_conversation_user_state", "user_id", "integer"),
        (
            "chat_conversation_user_state",
            "last_read_message_id",
            "text",
        ),
        ("chat_conversation_user_state", "last_read_seq", "bigint"),
        (
            "chat_conversation_user_state",
            "last_read_at",
            "timestamptz",
        ),
        ("chat_conversation_user_state", "unread_count", "integer"),
        (
            "chat_conversation_user_state",
            "unread_mention_count",
            "integer",
        ),
        ("chat_conversation_user_state", "is_pinned", "boolean"),
        ("chat_conversation_user_state", "is_muted", "boolean"),
        ("chat_conversation_user_state", "muted_until", "timestamptz"),
        ("chat_conversation_user_state", "is_archived", "boolean"),
        ("chat_conversation_user_state", "opened_at", "timestamptz"),
        ("chat_conversation_user_state", "updated_at", "timestamptz"),
        ("chat_message_mentions", "message_id", "text"),
        ("chat_message_mentions", "conversation_id", "text"),
        ("chat_message_mentions", "user_id", "integer"),
        ("chat_message_mentions", "created_at", "timestamptz"),
        ("chat_message_attachments", "id", "text"),
        ("chat_message_attachments", "message_id", "text"),
        ("chat_message_attachments", "conversation_id", "text"),
        ("chat_message_attachments", "file_name", "text"),
        ("chat_message_attachments", "mime_type", "text"),
        ("chat_message_attachments", "media_kind", "text"),
        ("chat_message_attachments", "file_size", "integer"),
        ("chat_message_attachments", "width", "integer"),
        ("chat_message_attachments", "height", "integer"),
        ("chat_message_attachments", "duration_seconds", "integer"),
        ("chat_message_attachments", "created_at", "timestamptz"),
        ("chat_message_reads", "message_id", "text"),
        ("chat_message_reads", "conversation_id", "text"),
        ("chat_message_reads", "user_id", "integer"),
        ("chat_message_reads", "read_at", "timestamptz"),
        ("chat_message_reactions", "id", "integer"),
        ("chat_message_reactions", "message_id", "text"),
        ("chat_message_reactions", "conversation_id", "text"),
        ("chat_message_reactions", "user_id", "integer"),
        ("chat_message_reactions", "emoji", "text"),
        ("chat_message_reactions", "created_at", "timestamptz"),
        ("chat_poll_votes", "id", "text"),
        ("chat_poll_votes", "message_id", "text"),
        ("chat_poll_votes", "conversation_id", "text"),
        ("chat_poll_votes", "user_id", "integer"),
        ("chat_poll_votes", "option_index", "integer"),
        ("chat_poll_votes", "created_at", "timestamptz"),
        ("chat_message_pins", "conversation_id", "text"),
        ("chat_message_pins", "message_id", "text"),
        ("chat_message_pins", "pinned_at", "timestamptz"),
    ] {
        if let Some(row) = column_rows.iter().find(|row| {
            row.get::<String, _>("table_name") == table
                && row.get::<String, _>("column_name") == column
        }) {
            let data_type = row.get::<String, _>("data_type");
            let (valid, expected) = match type_kind {
                "text" => (
                    matches!(
                        data_type.as_str(),
                        "character varying" | "character" | "text"
                    ),
                    "text-compatible",
                ),
                "integer" => (data_type == "integer", "integer"),
                "bigint" => (data_type == "bigint", "bigint"),
                "boolean" => (data_type == "boolean", "boolean"),
                "timestamptz" => (
                    data_type == "timestamp with time zone",
                    "timestamp with time zone",
                ),
                _ => unreachable!("unknown schema column type kind"),
            };
            if !valid {
                missing.push(format!(
                    "column type {schema_name}.{table}.{column} expected {expected}"
                ));
            }
        }
    }

    let constraint_rows = unique_column_sets(pool, &[schema_name]).await?;
    let has_unique = |table: &str, columns: &[&str]| {
        let mut expected = columns.to_vec();
        expected.sort_unstable();
        constraint_rows.iter().any(|row| {
            if row.get::<String, _>("table_name") != table {
                return false;
            }
            let mut actual = row
                .get::<Vec<String>, _>("columns")
                .into_iter()
                .collect::<Vec<_>>();
            actual.sort_unstable();
            actual == expected
        })
    };
    let required_unique = [
        (
            "chat_messages",
            vec!["conversation_id", "sender_user_id", "client_message_id"],
        ),
        ("chat_messages", vec!["conversation_id", "conversation_seq"]),
        ("chat_event_outbox", vec!["dedupe_key"]),
        ("chat_message_mentions", vec!["message_id", "user_id"]),
        (
            "chat_conversation_user_state",
            vec!["conversation_id", "user_id"],
        ),
    ];
    for (table, columns) in required_unique {
        if existing_tables.contains(table) && !has_unique(table, &columns) {
            missing.push(format!(
                "unique constraint {schema_name}.{table}({})",
                columns.join(",")
            ));
        }
    }
    if missing.is_empty() {
        Ok(())
    } else {
        Err(StoreError::SchemaContractMissing(missing.join("; ")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn optional_pg_ping() {
        let Ok(url) = std::env::var("CHAT_RUST_TEST_DATABASE_URL") else {
            return;
        };
        let store = ChatStore::connect(&url, 2)
            .await
            .expect("test postgres connects");
        store.ping().await.expect("ping succeeds");
    }
}
