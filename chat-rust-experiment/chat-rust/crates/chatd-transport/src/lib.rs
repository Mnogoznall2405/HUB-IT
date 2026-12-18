#![forbid(unsafe_code)]

mod post_commit;
mod write_metrics;

pub use write_metrics::WritePathMetrics;
use write_metrics::WriteStage;

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Instant;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chatd_auth::{AccessTokenValidator, AuthError, AuthPrincipal};
use chatd_core::config::{ChatdConfig, Environment};
use chatd_core::domain::UserId;
use chatd_realtime::{
    ConnectionHandle, ConnectionLimits, ConnectionRegistry, ConversationPublicationLane,
    MessageCreatedOrderer, OrderedWriteTurn, OutboundPop, OutboundReader, PublicationTicket,
    QueueCloseCause, RealtimeEvent,
};
use chatd_store::{
    ChatStore, ConversationCursor, ConversationListItem, ConversationMember, DeleteMessageInput,
    DeliveryStateApplication, EditMessageInput, EditedMessage, SendMessageInput, SenderDisplay,
    SentMessage, StoreError, ThreadActionCard, ThreadAttachment, ThreadBootstrapPage,
    ThreadHistoryPage, ThreadHydratePage, ThreadMessage, ThreadMessageRead, ThreadReaction,
    ThreadReadState, ThreadUserRef,
};
use chrono::{DateTime, Local, Utc};
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, OwnedSemaphorePermit, Semaphore};
use tokio::time::{timeout, Duration};
use tower_http::trace::TraceLayer;
use uuid::Uuid;

const WS_MAX_MESSAGE_SIZE: usize = 128 * 1024;
const WS_MAX_FRAME_SIZE: usize = 64 * 1024;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<ChatdConfig>,
    pub store: Option<ChatStore>,
    pub connections: Arc<ConnectionRegistry>,
    pub access_tokens: Option<AccessTokenValidator>,
    post_commit: post_commit::PostCommitScheduler,
    write_send_permits: Arc<Semaphore>,
    message_orderer: Arc<MessageCreatedOrderer>,
    pub write_metrics: Arc<WritePathMetrics>,
}

impl AppState {
    pub fn new(config: ChatdConfig, store: Option<ChatStore>) -> Self {
        let connections = ConnectionRegistry::new(ConnectionLimits {
            max_connections_per_user: config.max_connections_per_user,
            max_total_connections: config.max_total_connections,
            outbound_queue_capacity: config.outbound_queue_capacity,
            durable_dedupe_size: config.ws_durable_dedupe_size,
            ws_commands_per_second: config.ws_commands_per_second,
            ws_command_burst: config.ws_command_burst,
        });
        let access_tokens = AccessTokenValidator::new(config.jwt_secret_keys.clone());
        let write_send_permit_count = config.write_send_permits;
        Self {
            config: Arc::new(config),
            store,
            connections,
            access_tokens,
            post_commit: post_commit::PostCommitScheduler::new(),
            write_send_permits: Arc::new(Semaphore::new(write_send_permit_count)),
            message_orderer: Arc::new(MessageCreatedOrderer::new()),
            write_metrics: Arc::new(WritePathMetrics::default()),
        }
    }

    pub fn strict_preseeded_ordering_lane_for_benchmark(
        &self,
        conversation_id: &str,
        next_seq: i64,
    ) {
        self.message_orderer
            .strict_preseeded_lane_for_benchmark(conversation_id, next_seq);
    }

    pub fn schedule_prepared_delivery_metadata(
        &self,
        application: &DeliveryStateApplication,
    ) -> bool {
        self.post_commit
            .schedule_prepared_delivery(self, application)
    }

    pub fn test_state() -> Self {
        Self::new(
            ChatdConfig {
                environment: Environment::Test,
                bind_addr: SocketAddr::from(([127, 0, 0, 1], 8022)),
                database_url: None,
                database_max_connections: 2,
                jwt_secret_keys: Vec::new(),
                auth_cookie_name: "itinvent_access_token".to_string(),
                auth_internal_cidrs: vec!["10.0.0.0/8".to_string()],
                dev_auth_enabled: true,
                single_node_write_enabled: false,
                outbox_worker_enabled: true,
                write_send_permits: 1,
                write_send_acquire_timeout_ms: 2_000,
                write_lane_mutex_enabled: true,
                max_connections_per_user: 2,
                max_total_connections: 16,
                outbound_queue_capacity: 8,
                ws_durable_dedupe_size: 32,
                ws_ticket_ttl_seconds: 300,
                ws_auth_grace_seconds: 120,
                ws_auth_proof_window_seconds: 900,
                ws_session_revalidate_seconds: 60,
                ws_commands_per_second: 20,
                ws_command_burst: 40,
                ws_rate_limit_max_violations: 3,
            },
            None,
        )
    }
}

#[derive(Serialize)]
struct HealthResponse {
    status: &'static str,
    service: &'static str,
    version: &'static str,
}

#[derive(Serialize)]
struct ReadyResponse {
    status: &'static str,
    database: &'static str,
    schema: Option<&'static str>,
    connections: usize,
}

#[derive(Deserialize)]
struct ConversationListQuery {
    q: Option<String>,
    limit: Option<String>,
    cursor: Option<String>,
}

#[derive(Deserialize)]
struct ThreadMessagesQuery {
    before_message_id: Option<String>,
    after_message_id: Option<String>,
    limit: Option<String>,
}

#[derive(Deserialize)]
struct ThreadBootstrapQuery {
    focus_message_id: Option<String>,
    limit: Option<String>,
    lightweight: Option<String>,
}

#[derive(Deserialize)]
struct ThreadHydrateQuery {
    message_ids: Option<String>,
}

#[derive(Serialize)]
struct ErrorResponse {
    detail: &'static str,
}

#[derive(Serialize)]
struct PresencePayload {
    is_online: bool,
    last_seen_at: Option<String>,
    status_text: String,
}

#[derive(Serialize)]
struct ChatUserSummary {
    id: i64,
    username: String,
    full_name: Option<String>,
    department: Option<String>,
    job_title: Option<String>,
    city: Option<String>,
    corporate_email: Option<String>,
    corporate_phone: Option<String>,
    work_profile_source: Option<&'static str>,
    work_profile_updated_at: Option<String>,
    role: String,
    is_active: bool,
    avatar_url: Option<String>,
    presence: PresencePayload,
}

#[derive(Serialize)]
struct MemberPreview {
    user: ChatUserSummary,
    member_role: String,
    joined_at: String,
}

#[derive(Serialize)]
struct ConversationSummary {
    posting_policy: Option<String>,
    slow_mode_seconds: Option<i32>,
    members_send_files: Option<bool>,
    viewer_restricted: Option<bool>,
    viewer_restricted_until: Option<String>,
    id: String,
    kind: String,
    title: String,
    avatar_url: Option<String>,
    task_id: Option<String>,
    task_missing: bool,
    task_title: Option<String>,
    task_status: Option<String>,
    task_assignee_full_name: Option<String>,
    task_due_at: Option<String>,
    task_completed_at: Option<String>,
    created_at: String,
    updated_at: String,
    last_message_at: Option<String>,
    last_message_id: Option<String>,
    last_message_seq: i64,
    viewer_last_read_seq: i64,
    last_message_preview: String,
    last_message_is_own: bool,
    last_message_delivery_status: Option<&'static str>,
    unread_count: i32,
    unread_mention_count: i32,
    member_count: i64,
    online_member_count: i64,
    is_pinned: bool,
    is_muted: bool,
    muted_until: Option<String>,
    is_archived: bool,
    pinned_message_id: Option<String>,
    pinned_at: Option<String>,
    viewer_member_role: String,
    member_preview: Vec<MemberPreview>,
    direct_peer: Option<ChatUserSummary>,
    is_support: bool,
    ai_bot_id: Option<String>,
}

#[derive(Serialize)]
struct ConversationListResponse {
    items: Vec<ConversationSummary>,
    has_more: bool,
    next_cursor: Option<String>,
}

pub fn app(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/health/live", get(live))
        .route("/health/ready", get(ready))
        .route("/api/v1/chat/conversations", get(list_conversations))
        .route("/api/v1/chat/unread-summary", get(get_unread_summary))
        .route("/api/v1/chat/folders/{folder_id}", get(get_owned_folder))
        .route(
            "/api/v1/chat/conversations/{conversation_id}/messages",
            get(list_thread_messages).post(send_message_http),
        )
        .route(
            "/api/v1/chat/conversations/{conversation_id}/messages/{message_id}",
            patch(edit_message_http).delete(delete_message_http),
        )
        .route(
            "/api/v1/chat/conversations/{conversation_id}/thread-bootstrap",
            get(get_thread_bootstrap),
        )
        .route(
            "/api/v1/chat/conversations/{conversation_id}/messages/hydrate",
            get(hydrate_thread_messages),
        )
        .route("/api/v1/chat/ws", get(websocket_handler))
        .route("/api/v1/chat/ws-ticket", post(issue_ws_ticket))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn get_unread_summary(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let principal = match authenticate_principal(&state, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let Some(store) = state.store.as_ref() else {
        return error_response(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
    };
    let uid = principal.user_id.0;
    match store.load_unread_summaries(&[uid]).await {
        Ok(mut summaries) => {
            let summary = summaries.remove(&uid).unwrap_or_default();
            Json(json!({
                "messages_unread_total": summary.messages_unread_total,
                "conversations_unread": summary.conversations_unread,
                "mentions_unread_total": summary.mentions_unread_total,
            }))
            .into_response()
        }
        Err(error) => {
            tracing::warn!(error = %error, "unread summary query failed");
            if error.is_infrastructure() {
                service_unavailable_response("Chat database query timed out")
            } else {
                error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
            }
        }
    }
}

async fn get_owned_folder(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(folder_id): Path<String>,
) -> Response {
    let principal = match authenticate_principal(&state, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let Some(store) = state.store.as_ref() else {
        return error_response(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
    };
    let uid = principal.user_id.0;
    match store.get_owned_folder(uid, &folder_id).await {
        Ok(Some(folder)) => {
            let conversation_count = folder.conversation_ids.len();
            Json(json!({
                "id": folder.id,
                "name": folder.name,
                "sort_order": folder.sort_order,
                "conversation_ids": folder.conversation_ids,
                "conversation_count": conversation_count,
                "unread_count": folder.unread_count,
                "created_at": iso_utc(folder.created_at),
                "updated_at": iso_utc(folder.updated_at),
            }))
            .into_response()
        }
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Folder not found"),
        Err(error) => {
            tracing::warn!(error = %error, "owned folder query failed");
            if error.is_infrastructure() {
                service_unavailable_response("Chat database query timed out")
            } else {
                error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
            }
        }
    }
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        service: "hubit-chat-rust",
        version: env!("CARGO_PKG_VERSION"),
    })
}

async fn live() -> Json<HealthResponse> {
    health().await
}

async fn ready(State(state): State<AppState>) -> impl IntoResponse {
    if let Some(store) = state.store.as_ref() {
        match store.ping().await {
            Ok(()) => (
                StatusCode::OK,
                Json(ReadyResponse {
                    status: "ready",
                    database: "up",
                    schema: Some(store.schema().as_str()),
                    connections: state.connections.total_connections(),
                }),
            ),
            Err(_) => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(ReadyResponse {
                    status: "not_ready",
                    database: "down",
                    schema: Some(store.schema().as_str()),
                    connections: state.connections.total_connections(),
                }),
            ),
        }
    } else {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(ReadyResponse {
                status: "not_ready",
                database: "not_configured_or_unavailable",
                schema: None,
                connections: state.connections.total_connections(),
            }),
        )
    }
}

fn dev_user_id(state: &AppState, headers: &HeaderMap) -> Option<UserId> {
    if !state.config.dev_auth_enabled || state.config.environment.is_production() {
        return None;
    }
    headers
        .get("x-chat-user-id")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|value| *value > 0)
        .map(UserId)
}

fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let value = headers.get("authorization")?.to_str().ok()?.trim();
    if value.len() < 7 || !value[..7].eq_ignore_ascii_case("bearer ") {
        return None;
    }
    let token = value[7..].trim();
    (!token.is_empty()).then(|| token.to_string())
}

fn cookie_token(headers: &HeaderMap, cookie_name: &str) -> Option<String> {
    let header = headers.get("cookie")?.to_str().ok()?;
    for part in header.split(';') {
        let Some((name, value)) = part.trim().split_once('=') else {
            continue;
        };
        if name == cookie_name && !value.trim().is_empty() {
            return Some(value.trim().to_string());
        }
    }
    None
}

fn access_token(state: &AppState, headers: &HeaderMap) -> Option<String> {
    bearer_token(headers).or_else(|| cookie_token(headers, &state.config.auth_cookie_name))
}

fn normalize_opt(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn iso_utc(value: DateTime<Utc>) -> String {
    if value.timestamp_subsec_micros() == 0 {
        value.format("%Y-%m-%dT%H:%M:%S+00:00").to_string()
    } else {
        value.format("%Y-%m-%dT%H:%M:%S%.6f+00:00").to_string()
    }
}

fn iso_utc_z(value: DateTime<Utc>) -> String {
    iso_utc(value).replace("+00:00", "Z")
}

fn presence_payload(member: &ConversationMember, registry: &ConnectionRegistry) -> PresencePayload {
    let socket_online = registry.connections_for_user(UserId(member.user_id)) > 0;
    let is_online = member.session_online || socket_online;
    let last_seen_at = member.session_last_seen_at;
    if is_online {
        return PresencePayload {
            is_online: true,
            last_seen_at: last_seen_at.map(iso_utc),
            status_text: "В сети".to_string(),
        };
    }
    let Some(last_seen) = last_seen_at else {
        return PresencePayload {
            is_online: false,
            last_seen_at: None,
            status_text: "Не в сети".to_string(),
        };
    };
    let now = Utc::now();
    let delta_seconds = (now - last_seen).num_seconds().max(0);
    let status_text = if delta_seconds < 60 {
        "Был(а) только что".to_string()
    } else if delta_seconds < 60 * 60 {
        format!("Был(а) {} мин назад", (delta_seconds / 60).max(1))
    } else {
        let local_dt = last_seen.with_timezone(&Local);
        let local_now = now.with_timezone(&Local);
        if local_dt.date_naive() == local_now.date_naive() {
            format!("Сегодня в {}", local_dt.format("%H:%M"))
        } else if local_dt.date_naive()
            == local_now
                .date_naive()
                .pred_opt()
                .unwrap_or(local_now.date_naive())
        {
            format!("Вчера в {}", local_dt.format("%H:%M"))
        } else {
            local_dt.format("%d.%m.%Y %H:%M").to_string()
        }
    };
    PresencePayload {
        is_online: false,
        last_seen_at: Some(iso_utc(last_seen)),
        status_text,
    }
}

fn user_summary(member: &ConversationMember, registry: &ConnectionRegistry) -> ChatUserSummary {
    let department = normalize_opt(member.department.clone());
    let job_title = normalize_opt(member.job_title.clone());
    let work_profile_source = if department.is_some() || job_title.is_some() {
        Some("hub")
    } else {
        None
    };
    ChatUserSummary {
        id: member.user_id,
        username: member.username.trim().to_string(),
        full_name: normalize_opt(member.full_name.clone()),
        department,
        job_title,
        city: None,
        corporate_email: None,
        corporate_phone: None,
        work_profile_source,
        work_profile_updated_at: None,
        role: normalize_opt(Some(member.role.clone())).unwrap_or_else(|| "viewer".to_string()),
        is_active: member.is_active,
        avatar_url: normalize_opt(member.avatar_url.clone()),
        presence: presence_payload(member, registry),
    }
}

fn normalize_member_role(value: &str) -> String {
    match value.trim() {
        "owner" => "owner".to_string(),
        "moderator" => "moderator".to_string(),
        _ => "member".to_string(),
    }
}

fn truncate_chars(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

fn is_synthetic_chat_username(value: &str) -> bool {
    let Some(prefix) = value.get(..5) else {
        return false;
    };
    prefix.eq_ignore_ascii_case("user-")
        && value.len() > 5
        && value[5..]
            .chars()
            .all(|character| character.is_ascii_digit())
}

fn usable_chat_username(value: &str) -> String {
    let text = value.trim();
    if text.is_empty() || is_synthetic_chat_username(text) {
        return String::new();
    }
    text.to_string()
}

fn short_member_name(member: &ConversationMember) -> String {
    if let Some(first) = member
        .full_name
        .as_deref()
        .and_then(|value| value.split_whitespace().next())
    {
        return first.to_string();
    }
    usable_chat_username(&member.username)
}

fn normalize_legacy_json_scalar_text(value: Option<&Value>) -> Option<String> {
    let value = value?;
    let text = match value {
        Value::Null | Value::Bool(false) => return None,
        Value::Bool(true) => "True".to_string(),
        Value::Number(number) => {
            if number.as_f64().is_some_and(|number| number == 0.0) {
                return None;
            }
            number.to_string()
        }
        Value::String(text) => text.clone(),
        Value::Array(_) | Value::Object(_) => return None,
    };
    let text = text.trim();
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

fn legacy_json_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) => true,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|number| number != 0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Object(items)) => !items.is_empty(),
    }
}

fn structured_message_preview(kind: &str, body: &str) -> Option<String> {
    match kind {
        "location" => Some("Геопозиция".to_string()),
        "contact" => {
            let name = serde_json::from_str::<Value>(body)
                .ok()
                .and_then(|value| normalize_legacy_json_scalar_text(value.get("name")));
            Some(name.map_or_else(|| "Контакт".to_string(), |name| format!("Контакт: {name}")))
        }
        "poll" => {
            let question = serde_json::from_str::<Value>(body)
                .ok()
                .and_then(|value| normalize_legacy_json_scalar_text(value.get("question")));
            Some(question.map_or_else(
                || "Опрос".to_string(),
                |question| format!("Опрос: {question}"),
            ))
        }
        _ => None,
    }
}

fn task_share_preview(item: &ConversationListItem) -> Option<String> {
    if normalize_thread_message_kind(&item.last_message_kind) != "task_share" {
        return None;
    }
    let preview = deserialize_task_preview(item.last_message_task_preview_json.as_deref());
    let title = preview
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    Some(title.map_or_else(
        || "Поделились задачей".to_string(),
        |title| format!("Задача: {title}"),
    ))
}

fn file_attachment_preview(item: &ConversationListItem) -> Option<String> {
    if normalize_thread_message_kind(&item.last_message_kind) != "file"
        || !item.last_message_preview.trim().is_empty()
    {
        return None;
    }
    let attachments = &item.last_message_attachment_preview;
    if attachments.count == 1 {
        if attachments
            .first_media_kind
            .as_deref()
            .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("sticker"))
        {
            return Some("Стикер".to_string());
        }
        let file_name = attachments
            .first_file_name
            .as_deref()
            .map(str::trim)
            .unwrap_or_default();
        return Some(format!("Файл: {file_name}"));
    }
    if attachments.count > 1 {
        return Some(format!("Файлы: {}", attachments.count));
    }
    Some("Файлы".to_string())
}

fn message_preview(item: &ConversationListItem) -> String {
    if !item.last_message_exists {
        return String::new();
    }
    let last_message_kind = normalize_thread_message_kind(&item.last_message_kind);
    let raw_preview = if item.last_message_is_deleted {
        "Сообщение удалено".to_string()
    } else {
        task_share_preview(item)
            .or_else(|| file_attachment_preview(item))
            .or_else(|| structured_message_preview(&last_message_kind, &item.last_message_preview))
            .unwrap_or_else(|| truncate_chars(item.last_message_preview.trim(), 180))
    };
    let truncated = raw_preview;
    let base = if item
        .last_message_forward_from_message_id
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
    {
        if truncated.is_empty() {
            "Пересланное сообщение".to_string()
        } else {
            format!("Переслано: {truncated}")
        }
    } else {
        truncated
    };
    if item.kind == "group" {
        let prefix = if item.last_message_is_own {
            "Вы".to_string()
        } else {
            item.members
                .iter()
                .find(|member| Some(member.user_id) == item.last_message_sender_user_id)
                .map(short_member_name)
                .unwrap_or_default()
        };
        return if !prefix.is_empty() && !base.is_empty() {
            format!("{prefix}: {base}")
        } else {
            base
        };
    }
    if item.last_message_is_own {
        return if base.is_empty() {
            "Вы".to_string()
        } else {
            format!("Вы: {base}")
        };
    }
    base
}

fn conversation_title(
    item: &ConversationListItem,
    direct_peer: Option<&ChatUserSummary>,
) -> String {
    let raw_title = item.title.trim();
    match item.kind.as_str() {
        "direct" => direct_peer
            .and_then(|user| {
                user.full_name
                    .clone()
                    .or_else(|| normalize_opt(Some(user.username.clone())))
            })
            .unwrap_or_else(|| "Личный диалог".to_string()),
        "notes" => "Заметки".to_string(),
        "ai" => {
            if raw_title.is_empty() {
                "AI чат".to_string()
            } else {
                raw_title.to_string()
            }
        }
        "task" => {
            if raw_title.is_empty() {
                item.task_title
                    .as_ref()
                    .map(|title| format!("Задача: {title}"))
                    .unwrap_or_else(|| "Чат по задаче".to_string())
            } else {
                raw_title.to_string()
            }
        }
        _ => {
            if raw_title.is_empty() {
                "Групповой чат".to_string()
            } else {
                raw_title.to_string()
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CursorDecodeError {
    ValueError,
    TypeError,
}

enum CursorDecode {
    Empty,
    Ignored,
    Valid(ConversationCursor),
    Invalid(CursorDecodeError),
}

fn python_int(value: Option<&serde_json::Value>) -> Result<i32, CursorDecodeError> {
    let Some(value) = value else {
        return Err(CursorDecodeError::TypeError);
    };
    match value {
        serde_json::Value::Null => Err(CursorDecodeError::TypeError),
        serde_json::Value::Bool(value) => Ok(i32::from(*value)),
        serde_json::Value::Number(value) => {
            if let Some(value) = value.as_i64() {
                i32::try_from(value).map_err(|_| CursorDecodeError::ValueError)
            } else if let Some(value) = value.as_f64() {
                i32::try_from(value as i64).map_err(|_| CursorDecodeError::ValueError)
            } else {
                Err(CursorDecodeError::TypeError)
            }
        }
        serde_json::Value::String(value) => value
            .trim()
            .parse::<i32>()
            .map_err(|_| CursorDecodeError::ValueError),
        _ => Err(CursorDecodeError::TypeError),
    }
}

fn json_truthy(value: Option<&serde_json::Value>) -> bool {
    match value {
        None | Some(serde_json::Value::Null) => false,
        Some(serde_json::Value::Bool(value)) => *value,
        Some(serde_json::Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(serde_json::Value::String(value)) => !value.is_empty(),
        Some(serde_json::Value::Array(value)) => !value.is_empty(),
        Some(serde_json::Value::Object(value)) => !value.is_empty(),
    }
}

fn decode_cursor(raw: &str) -> CursorDecode {
    let normalized = raw.trim();
    if normalized.is_empty() {
        return CursorDecode::Empty;
    }
    let without_padding = normalized.trim_end_matches('=');
    let Ok(bytes) = URL_SAFE_NO_PAD.decode(without_padding) else {
        return CursorDecode::Ignored;
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return CursorDecode::Ignored;
    };
    let Some(object) = value.as_object() else {
        return CursorDecode::Ignored;
    };
    let pinned_rank = if object.contains_key("p") {
        match python_int(object.get("p")) {
            Ok(value) => value,
            Err(error) => return CursorDecode::Invalid(error),
        }
    } else {
        1
    };
    let archived = json_truthy(object.get("a"));
    let timestamp_raw = object
        .get("t")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .trim();
    let last_message_at = if timestamp_raw.is_empty() {
        None
    } else {
        DateTime::parse_from_rfc3339(timestamp_raw)
            .ok()
            .map(|value| value.with_timezone(&Utc))
    };
    let id = object
        .get("id")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_string();
    CursorDecode::Valid(ConversationCursor {
        pinned_rank,
        archived,
        last_message_at,
        id,
    })
}

fn encode_cursor(item: &ConversationListItem) -> String {
    let timestamp = serde_json::to_string(&item.last_message_at.map(iso_utc).unwrap_or_default())
        .unwrap_or_else(|_| "\"\"".to_string());
    let id = serde_json::to_string(&item.id).unwrap_or_else(|_| "\"\"".to_string());
    let payload = format!(
        "{{\"p\":{},\"a\":{},\"t\":{},\"id\":{}}}",
        item.pinned_rank, item.conversation_archived, timestamp, id
    );
    URL_SAFE_NO_PAD.encode(payload.as_bytes())
}

pub(crate) fn serialize_conversation(
    item: ConversationListItem,
    viewer_user_id: i64,
    registry: &ConnectionRegistry,
) -> ConversationSummary {
    let kind = match item.kind.as_str() {
        "direct" | "group" | "ai" | "notes" | "task" => item.kind.clone(),
        _ => "group".to_string(),
    };
    let direct_peer_member = if kind == "direct" {
        item.members
            .iter()
            .rfind(|member| member.user_id != viewer_user_id)
    } else {
        None
    };
    let direct_peer = direct_peer_member.map(|member| user_summary(member, registry));
    let title = conversation_title(
        &ConversationListItem {
            kind: kind.clone(),
            ..item.clone()
        },
        direct_peer.as_ref(),
    );
    let member_preview = item
        .members
        .iter()
        .take(5)
        .map(|member| MemberPreview {
            user: user_summary(member, registry),
            member_role: normalize_member_role(&member.member_role),
            joined_at: iso_utc(member.joined_at),
        })
        .collect::<Vec<_>>();
    let online_member_count = item
        .members
        .iter()
        .filter(|member| {
            member.session_online || registry.connections_for_user(UserId(member.user_id)) > 0
        })
        .count() as i64;
    let muted_until = item.muted_until;
    let is_muted = item.is_muted && muted_until.is_none_or(|value| value > Utc::now());
    let last_message_preview = message_preview(&item);
    ConversationSummary {
        posting_policy: item.posting_policy.clone(),
        slow_mode_seconds: item.slow_mode_seconds,
        members_send_files: item.members_send_files,
        viewer_restricted: item.viewer_restricted,
        viewer_restricted_until: item.viewer_restricted_until.map(iso_utc),
        id: item.id,
        kind,
        title,
        avatar_url: item.avatar_url,
        task_id: item.task_id,
        task_missing: item.task_missing,
        task_title: item.task_title,
        task_status: item.task_status,
        task_assignee_full_name: item.task_assignee_full_name,
        task_due_at: item.task_due_at,
        task_completed_at: item.task_completed_at,
        created_at: iso_utc(item.created_at),
        updated_at: iso_utc(item.updated_at),
        last_message_at: item.last_message_at.map(iso_utc),
        last_message_id: item.last_message_id,
        last_message_seq: item.last_message_seq,
        viewer_last_read_seq: item.viewer_last_read_seq,
        last_message_preview,
        last_message_is_own: item.last_message_is_own,
        last_message_delivery_status: item.last_message_delivery_status,
        unread_count: item.unread_count.max(0),
        unread_mention_count: item.unread_mention_count.max(0),
        member_count: item.member_count,
        online_member_count,
        is_pinned: item.is_pinned,
        is_muted,
        muted_until: muted_until.map(iso_utc_z),
        is_archived: item.is_archived,
        pinned_message_id: item.pinned_message_id,
        pinned_at: item.pinned_at.map(iso_utc),
        viewer_member_role: normalize_member_role(&item.viewer_member_role),
        member_preview,
        direct_peer,
        is_support: false,
        ai_bot_id: item.ai_bot_id,
    }
}

fn normalize_thread_message_kind(value: &str) -> String {
    match value.trim().to_ascii_lowercase().as_str() {
        "task_share" | "file" | "system" | "location" | "contact" | "poll" => {
            value.trim().to_ascii_lowercase()
        }
        _ => "text".to_string(),
    }
}

fn truncate_preview(value: &str, limit: usize) -> String {
    let text = value.trim();
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let prefix = text
        .chars()
        .take(limit.saturating_sub(3))
        .collect::<String>();
    format!("{}...", prefix.trim_end())
}

fn strip_markdown_link_targets(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(open) = rest.find('[') {
        output.push_str(&rest[..open]);
        let after_open = &rest[open + 1..];
        let Some(close) = after_open.find("](") else {
            output.push_str(&rest[open..]);
            return output;
        };
        let label = &after_open[..close];
        let after_target_start = &after_open[close + 2..];
        let Some(target_end) = after_target_start.find(')') else {
            output.push_str(&rest[open..]);
            return output;
        };
        output.push_str(label);
        rest = &after_target_start[target_end + 1..];
    }
    output.push_str(rest);
    output
}

fn strip_markdown_preview(value: &str) -> String {
    let mut lines = Vec::new();
    let mut in_fence = false;
    for raw_line in value.replace("\r\n", "\n").lines() {
        let mut line = raw_line.trim().to_string();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("```") || line.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if line.starts_with('|') && line.ends_with('|') {
            line = line
                .split('|')
                .map(str::trim)
                .filter(|cell| !cell.is_empty() && !cell.chars().all(|ch| matches!(ch, '-' | ':')))
                .collect::<Vec<_>>()
                .join(" | ");
        }
        line = line
            .trim_start_matches('#')
            .trim_start_matches(' ')
            .trim_start_matches('>')
            .trim_start()
            .to_string();
        for marker in ["- [ ] ", "- [x] ", "- [X] ", "- ", "* ", "+ "] {
            if let Some(rest) = line.strip_prefix(marker) {
                line = rest.to_string();
                break;
            }
        }
        let digit_count = line.chars().take_while(|ch| ch.is_ascii_digit()).count();
        if digit_count > 0 {
            let rest = &line[digit_count..];
            for marker in [". ", ") "] {
                if let Some(stripped) = rest.strip_prefix(marker) {
                    line = stripped.to_string();
                    break;
                }
            }
        }
        line = strip_markdown_link_targets(&line);
        line = line
            .replace("**", "")
            .replace("__", "")
            .replace('`', "")
            .replace(['*', '_', '~'], "");
        line = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if !line.is_empty() {
            lines.push(line);
        }
        if !in_fence && lines.len() >= 3 {
            break;
        }
    }
    lines.join(" ").trim().to_string()
}

fn deserialize_task_preview(raw: Option<&str>) -> Value {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Value::Null;
    };
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return Value::Null;
    };
    let Some(object) = value.as_object() else {
        return Value::Null;
    };
    let Some(id) = normalize_legacy_json_scalar_text(object.get("id")) else {
        return Value::Null;
    };
    let text = |key: &str| normalize_legacy_json_scalar_text(object.get(key));
    json!({
        "id": id,
        "title": text("title").unwrap_or_else(|| "Задача".to_string()),
        "status": text("status").unwrap_or_else(|| "new".to_string()),
        "priority": text("priority").unwrap_or_else(|| "normal".to_string()),
        "assignee_full_name": text("assignee_full_name"),
        "assignee_username": text("assignee_username"),
        "due_at": text("due_at"),
        "is_overdue": legacy_json_truthy(object.get("is_overdue")),
    })
}

fn display_member_name(member: Option<&ConversationMember>, fallback_user_id: i64) -> String {
    if let Some(member) = member {
        if let Some(full_name) = member
            .full_name
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return full_name.to_string();
        }
        let username = member.username.trim();
        if !username.is_empty()
            && !username.eq_ignore_ascii_case(&format!("user-{fallback_user_id}"))
        {
            return username.to_string();
        }
    }
    "Участник".to_string()
}

fn display_thread_user_name(page: &ThreadHistoryPage, user_id: i64) -> String {
    if let Some(member) = page.members.iter().find(|member| member.user_id == user_id) {
        return display_member_name(Some(member), user_id);
    }
    if let Some(user) = page
        .reference_users
        .iter()
        .find(|user| user.user_id == user_id)
    {
        if let Some(full_name) = user
            .full_name
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return full_name.to_string();
        }
        let username = user.username.trim();
        if !username.is_empty() && !is_synthetic_chat_username(username) {
            return username.to_string();
        }
    }
    "Участник".to_string()
}

fn offline_presence_payload() -> Value {
    json!({"is_online": false, "last_seen_at": null, "status_text": "Не в сети"})
}

fn thread_reference_user_payload(user: &ThreadUserRef) -> Value {
    let work_profile_source = if user.department.is_some() || user.job_title.is_some() {
        Some("hub")
    } else {
        None
    };
    json!({
        "id": user.user_id,
        "username": user.username,
        "full_name": user.full_name,
        "department": user.department,
        "job_title": user.job_title,
        "city": null,
        "corporate_email": null,
        "corporate_phone": null,
        "work_profile_source": work_profile_source,
        "work_profile_updated_at": null,
        "role": user.role,
        "is_active": user.is_active,
        "avatar_url": user.avatar_url,
        "presence": offline_presence_payload(),
    })
}

fn missing_thread_sender_payload(user_id: i64) -> Value {
    json!({
        "id": user_id,
        "username": format!("user-{user_id}"),
        "full_name": null,
        "department": null,
        "job_title": null,
        "city": null,
        "corporate_email": null,
        "corporate_phone": null,
        "work_profile_source": null,
        "work_profile_updated_at": null,
        "role": "viewer",
        "is_active": true,
        "avatar_url": null,
        "presence": null,
    })
}

fn thread_sender_payload(
    user_id: i64,
    page: &ThreadHistoryPage,
    registry: &ConnectionRegistry,
) -> Value {
    if !page.lightweight {
        if let Some(member) = page.members.iter().find(|member| member.user_id == user_id) {
            return serde_json::to_value(user_summary(member, registry)).unwrap_or(Value::Null);
        }
        return missing_thread_sender_payload(user_id);
    }
    if let Some(user) = page
        .reference_users
        .iter()
        .find(|user| user.user_id == user_id)
    {
        return thread_reference_user_payload(user);
    }
    missing_thread_sender_payload(user_id)
}

fn attachment_media_kind(attachment: &ThreadAttachment) -> String {
    let media_kind = attachment
        .media_kind
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if matches!(
        media_kind.as_str(),
        "image" | "video" | "audio" | "file" | "sticker"
    ) {
        return media_kind;
    }
    let mime = attachment
        .mime_type
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if mime.starts_with("image/") {
        "image".to_string()
    } else if mime.starts_with("video/") {
        "video".to_string()
    } else if mime.starts_with("audio/") {
        "audio".to_string()
    } else {
        "file".to_string()
    }
}

fn thread_attachment_payload(attachment: &ThreadAttachment) -> Value {
    let base = format!(
        "/api/v1/chat/messages/{}/attachments/{}/file",
        attachment.message_id, attachment.id
    );
    let mime = attachment
        .mime_type
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let variant_urls = if mime.starts_with("image/") {
        json!({"thumb": format!("{base}?inline=1&variant=thumb"), "preview": format!("{base}?inline=1&variant=preview")})
    } else if mime.starts_with("video/") {
        json!({"poster": format!("{base}?inline=1&variant=poster")})
    } else {
        json!({})
    };
    json!({
        "id": attachment.id,
        "kind": attachment_media_kind(attachment),
        "file_name": attachment.file_name,
        "mime_type": normalize_opt(attachment.mime_type.clone()),
        "media_kind": normalize_opt(attachment.media_kind.clone()),
        "file_size": attachment.file_size.max(0),
        "width": attachment.width,
        "height": attachment.height,
        "duration_seconds": attachment.duration_seconds,
        "original_url": format!("{base}?inline=1"),
        "download_url": base,
        "variant_urls": variant_urls,
        "preview_url": null,
        "created_at": iso_utc(attachment.created_at),
    })
}

fn thread_reference_preview(
    message: &ThreadMessage,
    attachments: &[ThreadAttachment],
    page: &ThreadHistoryPage,
) -> Value {
    let kind = normalize_thread_message_kind(&message.kind);
    let is_deleted = message.is_deleted;
    let task_preview = deserialize_task_preview(message.task_preview_json.as_deref());
    let task_title = task_preview
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let attachments_count = if is_deleted { 0 } else { attachments.len() };
    let mut body = if is_deleted {
        "Сообщение удалено".to_string()
    } else {
        truncate_preview(&strip_markdown_preview(&message.body), 120)
    };
    if !is_deleted && kind == "task_share" {
        body = task_title.unwrap_or("Карточка задачи").to_string();
    } else if !is_deleted && kind == "file" && body.is_empty() {
        body = if attachments_count == 1 {
            attachments
                .first()
                .map(|attachment| attachment.file_name.trim())
                .filter(|value| !value.is_empty())
                .unwrap_or("Файл")
                .to_string()
        } else if attachments_count > 1 {
            format!("Файлы: {attachments_count}")
        } else {
            "Файлы".to_string()
        };
    } else if !is_deleted && kind == "location" {
        body = "Геопозиция".to_string();
    } else if !is_deleted && kind == "contact" {
        let name = serde_json::from_str::<Value>(&message.body)
            .ok()
            .and_then(|value| normalize_legacy_json_scalar_text(value.get("name")));
        body = name.map_or_else(|| "Контакт".to_string(), |name| format!("Контакт: {name}"));
    } else if !is_deleted && kind == "poll" {
        let question = serde_json::from_str::<Value>(&message.body)
            .ok()
            .and_then(|value| normalize_legacy_json_scalar_text(value.get("question")));
        body = question.map_or_else(
            || "Опрос".to_string(),
            |question| format!("Опрос: {question}"),
        );
    }
    json!({
        "id": message.id,
        "sender_name": display_thread_user_name(page, message.sender_user_id),
        "kind": kind,
        "body": body,
        "task_title": if is_deleted { None } else { task_title.map(str::to_string) },
        "attachments_count": attachments_count,
    })
}

fn thread_read_count(
    message: &ThreadMessage,
    members: &[ConversationMember],
    states: &[ThreadReadState],
    reads: &[ThreadMessageRead],
) -> usize {
    members
        .iter()
        .filter(|member| member.user_id != message.sender_user_id)
        .filter(|member| {
            if reads
                .iter()
                .any(|read| read.message_id == message.id && read.user_id == member.user_id)
            {
                return true;
            }
            let Some(state) = states.iter().find(|state| state.user_id == member.user_id) else {
                return false;
            };
            if state.last_read_seq > 0
                && message.conversation_seq > 0
                && state.last_read_seq >= message.conversation_seq
                && state.last_read_at.is_some()
            {
                return true;
            }
            state
                .last_read_at
                .is_some_and(|read_at| read_at >= message.created_at)
        })
        .count()
}

fn json_python_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|number| number != 0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(value)) => !value.is_empty(),
        Some(Value::Object(value)) => !value.is_empty(),
    }
}

fn thread_poll_payload(
    message: &ThreadMessage,
    page: &ThreadHistoryPage,
    viewer_user_id: i64,
) -> Value {
    if message.is_deleted || normalize_thread_message_kind(&message.kind) != "poll" {
        return Value::Null;
    }
    let Ok(data) = serde_json::from_str::<Value>(&message.body) else {
        return Value::Null;
    };
    let question = normalize_legacy_json_scalar_text(data.get("question"));
    let options = data
        .get("options")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| normalize_legacy_json_scalar_text(Some(item)).unwrap_or_default())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let Some(question) = question else {
        return Value::Null;
    };
    if options.is_empty() {
        return Value::Null;
    }
    let mut counts = vec![0_i64; options.len()];
    let mut voters = HashSet::new();
    let mut my_option = None;
    for vote in page
        .poll_votes
        .iter()
        .filter(|vote| vote.message_id == message.id)
    {
        let index = vote.option_index;
        if index >= 0 && (index as usize) < options.len() {
            counts[index as usize] += 1;
            voters.insert(vote.user_id);
        }
        if vote.user_id == viewer_user_id {
            my_option = Some(index);
        }
    }
    json!({
        "question": question,
        "options": options.iter().enumerate().map(|(index,text)| json!({"text": text, "votes": counts[index]})).collect::<Vec<_>>(),
        "anonymous": json_python_truthy(data.get("anonymous")),
        "closed": json_python_truthy(data.get("closed")),
        "total_voters": voters.len(),
        "my_option_index": my_option,
    })
}

fn thread_action_card_payload(card: &ThreadActionCard) -> Value {
    let parse_object = |raw: &str| serde_json::from_str::<Value>(raw).unwrap_or_else(|_| json!({}));
    json!({
        "id": card.id,
        "action_type": card.action_type,
        "status": card.status,
        "conversation_id": card.conversation_id,
        "message_id": card.message_id,
        "database_id": card.database_id,
        "preview": parse_object(&card.preview_json),
        "result": parse_object(&card.result_json),
        "error_text": normalize_opt(card.error_text.clone()),
        "expires_at": iso_utc(card.expires_at),
        "created_at": iso_utc(card.created_at),
        "updated_at": iso_utc(card.updated_at),
        "executed_by_user_id": card.executed_by_user_id,
    })
}

pub(crate) fn serialize_thread_message(
    message: &ThreadMessage,
    page: &ThreadHistoryPage,
    viewer_user_id: i64,
    registry: &ConnectionRegistry,
) -> Value {
    let members = page.members.as_slice();
    let is_own = message.sender_user_id == viewer_user_id;
    let attachments = if message.is_deleted {
        Vec::new()
    } else {
        page.attachments
            .iter()
            .filter(|attachment| attachment.message_id == message.id)
            .collect::<Vec<_>>()
    };
    let read_by_count = if is_own && !page.lightweight {
        page.read_count_overrides
            .get(&message.id)
            .copied()
            .unwrap_or_else(|| thread_read_count(message, members, &page.states, &page.reads))
    } else {
        0
    };
    let reply_preview = message
        .reply_to_message_id
        .as_deref()
        .and_then(|id| page.reference_messages.iter().find(|item| item.id == id))
        .map(|reference| {
            let reference_attachments = page
                .reference_attachments
                .iter()
                .filter(|attachment| attachment.message_id == reference.id)
                .cloned()
                .collect::<Vec<_>>();
            thread_reference_preview(reference, &reference_attachments, page)
        })
        .unwrap_or(Value::Null);
    let forward_preview = if message.is_deleted {
        Value::Null
    } else {
        message
            .forward_from_message_id
            .as_deref()
            .and_then(|id| page.reference_messages.iter().find(|item| item.id == id))
            .map(|source| {
                let mut preview = thread_reference_preview(
                    message,
                    &attachments
                        .iter()
                        .map(|item| (*item).clone())
                        .collect::<Vec<_>>(),
                    page,
                );
                if let Some(object) = preview.as_object_mut() {
                    object.insert("id".to_string(), json!(source.id));
                    object.insert(
                        "sender_name".to_string(),
                        json!(display_thread_user_name(page, source.sender_user_id)),
                    );
                }
                preview
            })
            .unwrap_or(Value::Null)
    };
    let mut reaction_groups: HashMap<String, usize> = HashMap::new();
    let mut reaction_ordered: Vec<(String, Vec<i64>)> = Vec::new();
    for reaction in page
        .reactions
        .iter()
        .filter(|reaction| reaction.message_id == message.id)
    {
        if let Some(index) = reaction_groups.get(&reaction.emoji).copied() {
            reaction_ordered[index].1.push(reaction.user_id);
        } else {
            reaction_groups.insert(reaction.emoji.clone(), reaction_ordered.len());
            reaction_ordered.push((reaction.emoji.clone(), vec![reaction.user_id]));
        }
    }
    let reactions = if page.lightweight {
        Vec::new()
    } else {
        reaction_ordered
            .into_iter()
            .map(|(emoji, user_ids)| {
                let count = user_ids.len();
                json!({"emoji": emoji, "user_ids": user_ids, "count": count})
            })
            .collect::<Vec<_>>()
    };
    let kind = normalize_thread_message_kind(&message.kind);
    let body_format = match message.body_format.trim().to_ascii_lowercase().as_str() {
        "markdown" => "markdown",
        _ => "plain",
    };
    json!({
        "id": message.id,
        "conversation_id": message.conversation_id,
        "conversation_kind": if page.conversation_kind.trim().is_empty() { "direct" } else { page.conversation_kind.trim() },
        "task_id": null,
        "conversation_seq": message.conversation_seq.max(0),
        "kind": kind,
        "body_format": body_format,
        "client_message_id": normalize_opt(message.client_message_id.clone()),
        "sender": thread_sender_payload(message.sender_user_id, page, registry),
        "body": if message.is_deleted { "Сообщение удалено" } else { message.body.as_str() },
        "created_at": iso_utc(message.created_at),
        "edited_at": message.edited_at.map(iso_utc),
        "is_deleted": message.is_deleted,
        "deleted_at": message.deleted_at.map(iso_utc),
        "deleted_by_user_id": message.deleted_by_user_id.filter(|value| *value != 0),
        "deleted_reason": normalize_opt(message.deleted_reason.clone()),
        "is_own": is_own,
        "delivery_status": if is_own { Some(if read_by_count > 0 { "read" } else { "sent" }) } else { None::<&str> },
        "read_by_count": if is_own { read_by_count } else { 0 },
        "reply_preview": reply_preview,
        "forward_preview": forward_preview,
        "task_preview": if message.is_deleted { Value::Null } else { deserialize_task_preview(message.task_preview_json.as_deref()) },
        "poll": thread_poll_payload(message, page, viewer_user_id),
        "attachments": attachments.into_iter().map(thread_attachment_payload).collect::<Vec<_>>(),
        "action_card": if message.is_deleted {
            Value::Null
        } else {
            page.action_cards
                .iter()
                .find(|card| card.message_id.as_deref() == Some(message.id.as_str()))
                .map(thread_action_card_payload)
                .unwrap_or(Value::Null)
        },
        "reactions": reactions,
    })
}

fn serialize_thread_history(
    page: &ThreadHistoryPage,
    viewer_user_id: i64,
    registry: &ConnectionRegistry,
) -> Value {
    json!({
        "items": page.items.iter().map(|message| serialize_thread_message(message, page, viewer_user_id, registry)).collect::<Vec<_>>(),
        "has_more": page.has_older,
        "has_older": page.has_older,
        "has_newer": page.has_newer,
        "cursor_invalid": page.cursor_invalid,
        "older_cursor_message_id": page.older_cursor_message_id,
        "newer_cursor_message_id": page.newer_cursor_message_id,
        "viewer_last_read_message_id": page.viewer_last_read_message_id,
        "viewer_last_read_at": page.viewer_last_read_at.map(iso_utc),
    })
}

fn pinned_message_previews(page: &ThreadHistoryPage, pinned_ids: &[String]) -> Vec<Value> {
    pinned_ids
        .iter()
        .filter_map(|pinned_id| {
            let message = page
                .reference_messages
                .iter()
                .find(|message| &message.id == pinned_id)?;
            if message.conversation_id != page.conversation_id || message.is_deleted {
                return None;
            }
            let preview = truncate_preview(&strip_markdown_preview(&message.body), 160);
            Some(json!({
                "id": message.id,
                "sender_name": display_thread_user_name(page, message.sender_user_id),
                "preview": if preview.is_empty() { "Сообщение" } else { preview.as_str() },
                "created_at": iso_utc(message.created_at),
            }))
        })
        .collect()
}

fn serialize_thread_bootstrap(
    page: &ThreadBootstrapPage,
    viewer_user_id: i64,
    registry: &ConnectionRegistry,
) -> Value {
    let mut payload = serialize_thread_history(&page.history, viewer_user_id, registry);
    let pinned_messages = pinned_message_previews(&page.history, &page.pinned_message_ids);
    if let Some(object) = payload.as_object_mut() {
        object.insert(
            "initial_anchor_mode".to_string(),
            json!(page.initial_anchor_mode),
        );
        object.insert(
            "initial_anchor_message_id".to_string(),
            json!(page.initial_anchor_message_id),
        );
        object.insert(
            "pinned_message_id".to_string(),
            json!(page.pinned_message_id),
        );
        object.insert(
            "pinned_message".to_string(),
            pinned_messages.first().cloned().unwrap_or(Value::Null),
        );
        object.insert("pinned_messages".to_string(), json!(pinned_messages));
    }
    payload
}

fn grouped_reactions<'a>(reactions: impl Iterator<Item = &'a ThreadReaction>) -> Vec<Value> {
    let mut indexes: HashMap<String, usize> = HashMap::new();
    let mut ordered: Vec<(String, Vec<i64>)> = Vec::new();
    for reaction in reactions {
        if let Some(index) = indexes.get(&reaction.emoji).copied() {
            ordered[index].1.push(reaction.user_id);
        } else {
            indexes.insert(reaction.emoji.clone(), ordered.len());
            ordered.push((reaction.emoji.clone(), vec![reaction.user_id]));
        }
    }
    ordered
        .into_iter()
        .map(|(emoji, user_ids)| {
            let count = user_ids.len();
            json!({"emoji": emoji, "user_ids": user_ids, "count": count})
        })
        .collect()
}

fn serialize_thread_hydrate(page: &ThreadHydratePage, viewer_user_id: i64) -> Value {
    json!({
        "items": page.items.iter().map(|message| {
            let is_own = message.sender_user_id == viewer_user_id;
            let read_by_count = if is_own {
                thread_read_count(message, &page.members, &page.states, &page.reads)
            } else {
                0
            };
            json!({
                "message_id": message.id,
                "read_by_count": if is_own { read_by_count } else { 0 },
                "delivery_status": if is_own { Some(if read_by_count > 0 { "read" } else { "sent" }) } else { None::<&str> },
                "reactions": grouped_reactions(page.reactions.iter().filter(|reaction| reaction.message_id == message.id)),
                "action_card": if message.is_deleted {
                    Value::Null
                } else {
                    page.action_cards
                        .iter()
                        .find(|card| card.message_id.as_deref() == Some(message.id.as_str()))
                        .map(thread_action_card_payload)
                        .unwrap_or(Value::Null)
                },
            })
        }).collect::<Vec<_>>()
    })
}

fn parse_fastapi_bool(raw: &str) -> Option<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "t" | "yes" | "y" | "on" => Some(true),
        "0" | "false" | "f" | "no" | "n" | "off" => Some(false),
        _ => None,
    }
}

fn thread_error_response(error: StoreError, conversation_id: &str) -> Response {
    match error {
        StoreError::ConflictingHistoryAnchors => error_response(
            StatusCode::BAD_REQUEST,
            "before_message_id and after_message_id cannot be used together",
        ),
        StoreError::ConversationAccessDenied => {
            error_response(StatusCode::FORBIDDEN, "Conversation access denied")
        }
        StoreError::ConversationNotFound => {
            error_response(StatusCode::NOT_FOUND, "Conversation not found")
        }
        error => {
            tracing::warn!(error = %error, conversation_id = %conversation_id, "thread query failed");
            if error.is_infrastructure() {
                service_unavailable_response("Chat database query timed out")
            } else {
                error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
            }
        }
    }
}

fn error_response_owned(status: StatusCode, detail: String) -> Response {
    (status, Json(json!({ "detail": detail }))).into_response()
}

fn validation_error_response() -> Response {
    error_response(StatusCode::UNPROCESSABLE_ENTITY, "validation_error")
}

fn payload_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(value)) => value.trim().to_string(),
        Some(Value::Number(value)) => value.to_string(),
        Some(Value::Bool(true)) => "True".to_string(),
        _ => String::new(),
    }
}

fn optional_payload_text(value: Option<&Value>, max_chars: usize) -> Result<Option<String>, ()> {
    let text = payload_text(value);
    if text.is_empty() {
        return Ok(None);
    }
    if text.chars().count() > max_chars {
        return Err(());
    }
    Ok(Some(text))
}

#[allow(clippy::result_large_err)]
fn http_send_input(
    payload: &Value,
    user_id: i64,
    conversation_id: &str,
) -> Result<SendMessageInput, Response> {
    let Some(object) = payload.as_object() else {
        return Err(validation_error_response());
    };
    let Some(body) = object.get("body").and_then(Value::as_str) else {
        return Err(validation_error_response());
    };
    let body = body.trim().to_string();
    if body.is_empty() || body.chars().count() > 12_000 {
        return Err(validation_error_response());
    }
    let body_format = object
        .get("body_format")
        .map(|value| {
            value
                .as_str()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase()
        })
        .unwrap_or_else(|| "plain".to_string());
    if !matches!(body_format.as_str(), "plain" | "markdown") {
        return Err(validation_error_response());
    }
    let kind = object
        .get("kind")
        .map(|value| {
            value
                .as_str()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase()
        })
        .unwrap_or_else(|| "text".to_string());
    if !matches!(kind.as_str(), "text" | "location" | "contact" | "poll") {
        return Err(validation_error_response());
    }
    let client_message_id = match object.get("client_message_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) => {
            let value = value.trim().to_string();
            if value.chars().count() > 128 {
                return Err(validation_error_response());
            }
            (!value.is_empty()).then_some(value)
        }
        _ => return Err(validation_error_response()),
    };
    let reply_to_message_id = match object.get("reply_to_message_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) => {
            let value = value.trim().to_string();
            if value.chars().count() > 64 {
                return Err(validation_error_response());
            }
            (!value.is_empty()).then_some(value)
        }
        _ => return Err(validation_error_response()),
    };
    Ok(SendMessageInput {
        user_id,
        conversation_id: conversation_id.trim().to_string(),
        body,
        body_format,
        kind,
        client_message_id,
        reply_to_message_id,
    })
}

fn ws_send_input(
    payload: &Value,
    user_id: i64,
    conversation_id: &str,
) -> Result<SendMessageInput, String> {
    let body = payload_text(payload.get("body"));
    if body.is_empty() {
        return Err("Message body is required".to_string());
    }
    let client_message_id = optional_payload_text(payload.get("client_message_id"), 128)
        .map_err(|_| "client_message_id is too long".to_string())?;
    let reply_to_message_id = optional_payload_text(payload.get("reply_to_message_id"), 64)
        .map_err(|_| "reply_to_message_id is too long".to_string())?;
    Ok(SendMessageInput {
        user_id,
        conversation_id: conversation_id.trim().to_string(),
        body,
        body_format: payload_text(payload.get("body_format")).to_ascii_lowercase(),
        kind: payload_text(payload.get("kind")).to_ascii_lowercase(),
        client_message_id,
        reply_to_message_id,
    })
}

fn fallback_sender_display(principal: &AuthPrincipal) -> SenderDisplay {
    SenderDisplay {
        user_id: principal.user_id.0,
        username: principal.username.clone(),
        full_name: None,
        role: if principal.role.trim().is_empty() {
            "viewer".to_string()
        } else {
            principal.role.clone()
        },
        avatar_url: None,
    }
}

async fn sender_display_for_principal(
    state: &AppState,
    principal: &AuthPrincipal,
) -> SenderDisplay {
    if let Some(store) = state.store.as_ref() {
        match store.load_sender_display(principal.user_id.0).await {
            Ok(Some(display)) => return display,
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(user_id = principal.user_id.0, error = %error, "sender display lookup failed");
            }
        }
    }
    fallback_sender_display(principal)
}

fn sender_summary_value(display: &SenderDisplay, http_shape: bool) -> Value {
    let trimmed_username = display.username.trim();
    let lowercase_username = trimmed_username.to_ascii_lowercase();
    let synthetic = lowercase_username
        .strip_prefix("user-")
        .is_some_and(|suffix| !suffix.is_empty() && suffix.chars().all(|ch| ch.is_ascii_digit()));
    let username = if synthetic { "" } else { trimmed_username };
    let full_name = display
        .full_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let role = if display.role.trim().is_empty() {
        "viewer"
    } else {
        display.role.trim()
    };
    let avatar_url = display
        .avatar_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let mut value = json!({
        "id": display.user_id,
        "username": username,
        "full_name": full_name,
        "role": role,
        "is_active": true,
        "avatar_url": avatar_url,
        "presence": null,
    });
    if http_shape {
        if let Some(object) = value.as_object_mut() {
            object.insert("department".to_string(), Value::Null);
            object.insert("job_title".to_string(), Value::Null);
            object.insert("city".to_string(), Value::Null);
            object.insert("corporate_email".to_string(), Value::Null);
            object.insert("corporate_phone".to_string(), Value::Null);
            object.insert("work_profile_source".to_string(), Value::Null);
            object.insert("work_profile_updated_at".to_string(), Value::Null);
        }
    }
    value
}

fn fresh_poll_payload(sent: &SentMessage) -> Option<Value> {
    if sent.dedup_hit || sent.kind != "poll" {
        return None;
    }
    let data = serde_json::from_str::<Value>(&sent.body).ok()?;
    let question = data.get("question").and_then(Value::as_str)?.trim();
    let options = data
        .get("options")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(Value::as_str)
        .map(|text| json!({"text": text, "votes": 0}))
        .collect::<Vec<_>>();
    Some(json!({
        "question": question,
        "options": options,
        "anonymous": data.get("anonymous").and_then(Value::as_bool).unwrap_or(false),
        "closed": false,
        "total_voters": 0,
        "my_option_index": null,
    }))
}

fn lean_message_value(sent: &SentMessage, sender: Value, is_own: bool) -> Value {
    let mut message = json!({
        "id": sent.message_id,
        "conversation_id": sent.conversation_id,
        "conversation_kind": sent.conversation_kind,
        "task_id": sent.task_id,
        "kind": sent.kind,
        "body_format": sent.body_format,
        "client_message_id": sent.client_message_id,
        "sender": sender,
        "body": sent.body,
        "created_at": iso_utc(sent.created_at),
        "edited_at": null,
        "is_deleted": false,
        "deleted_at": null,
        "deleted_by_user_id": null,
        "deleted_reason": null,
        "is_own": is_own,
        "delivery_status": if is_own { Value::from("sent") } else { Value::Null },
        "read_by_count": 0,
        "reply_preview": null,
        "forward_preview": null,
        "task_preview": null,
        "attachments": [],
        "action_card": null,
        "reactions": [],
        "conversation_seq": sent.conversation_seq,
        "reply_to_message_id": sent.reply_to_message_id,
        "payload_mode": "lean",
    });
    if let Some(poll) = fresh_poll_payload(sent) {
        message["poll"] = poll;
    }
    message
}

fn public_message_created_value(
    sent: &SentMessage,
    sender: Value,
    mentioned_user_ids: Vec<i64>,
) -> Value {
    let mut payload = lean_message_value(sent, sender, false);
    payload["delivery_status"] = Value::Null;
    payload["read_by_count"] = Value::from(0);
    if let Some(object) = payload.as_object_mut() {
        object.insert("mentioned_user_ids".to_string(), json!(mentioned_user_ids));
    }
    payload
}

async fn resolve_message_created_mentions(state: &AppState, sent: &SentMessage) -> Vec<i64> {
    let Some(store) = state.store.as_ref() else {
        return Vec::new();
    };
    if !sent.body.contains('@') {
        return Vec::new();
    }
    store
        .resolve_mentioned_member_user_ids_for_fanout(
            sent.sender_user_id,
            &sent.member_user_ids,
            Some(&sent.body),
            sent.mention_all_allowed,
        )
        .await
}

pub async fn publish_delivery_state_unread_summary(
    state: &AppState,
    application: &DeliveryStateApplication,
) -> bool {
    let Some(store) = state.store.as_ref() else {
        return false;
    };
    // Only local sockets consume these snapshots; completion still writes durable inbox refs.
    if state.connections.total_connections() == 0 {
        return true;
    }
    let mut member_user_ids = application.member_user_ids.clone();
    member_user_ids.sort_unstable();
    member_user_ids.dedup();
    let conversation_summaries = match store
        .load_conversation_summaries_for_users(&application.conversation_id, &member_user_ids)
        .await
    {
        Ok(summaries) => summaries,
        Err(error) => {
            tracing::warn!(
                error = %error,
                conversation_id = %application.conversation_id,
                message_id = %application.message_id,
                "conversation summary load after delivery-state apply failed"
            );
            return false;
        }
    };
    for user_id in member_user_ids.iter().copied() {
        if let Some(item) = conversation_summaries.get(&user_id) {
            let conversation =
                serialize_conversation(item.clone(), user_id, state.connections.as_ref());
            if let Ok(conversation_payload) = serde_json::to_value(conversation) {
                let event = RealtimeEvent::volatile(
                    "chat.conversation.updated",
                    json!({
                        "conversation": conversation_payload,
                        "reason": "message_created",
                    }),
                )
                .with_conversation(application.conversation_id.clone());
                state
                    .connections
                    .publish_inbox_event(UserId(user_id), &event);
            }
        }
    }
    state
        .post_commit
        .schedule_unread_summaries(state, &member_user_ids, &application.conversation_id);
    true
}

fn schedule_delivery_state_processing(state: &AppState, sent: &SentMessage) {
    if !state
        .post_commit
        .schedule_delivery_message(state, &sent.conversation_id, &sent.message_id)
    {
        tracing::warn!(
            conversation_id = %sent.conversation_id,
            message_id = %sent.message_id,
            "post-commit metadata queue full; delivery outbox remains queued for worker recovery"
        );
    }
}

fn schedule_message_enrichment(state: &AppState, sent: &SentMessage) {
    if state.connections.total_connections() == 0 || sent.dedup_hit {
        return;
    }
    state.post_commit.schedule_enrichment(state, sent);
}

fn publish_message_created_fanout(
    state: &AppState,
    sent: &SentMessage,
    member_user_ids: &[i64],
    payload: Value,
    include_sender: bool,
) {
    let started = Instant::now();
    let member_user_ids = member_user_ids
        .iter()
        .copied()
        .map(UserId)
        .collect::<Vec<_>>();
    let event = RealtimeEvent::durable("chat.message.created", payload)
        .with_conversation(sent.conversation_id.clone());
    let encoded_frame = Arc::from(websocket_envelope(&event));
    let event = event
        .with_shared_fingerprint()
        .with_encoded_frame(encoded_frame);
    let outcome = if include_sender {
        state.connections.publish_message_created_including_sender(
            &sent.conversation_id,
            &member_user_ids,
            UserId(sent.sender_user_id),
            &event,
        )
    } else {
        state.connections.publish_message_created(
            &sent.conversation_id,
            &member_user_ids,
            UserId(sent.sender_user_id),
            &event,
        )
    };
    if !outcome.slow_consumer_connection_ids.is_empty() {
        tracing::warn!(
            conversation_id = %sent.conversation_id,
            message_id = %sent.message_id,
            slow_consumers = outcome.slow_consumer_connection_ids.len(),
            "message created fanout closed slow consumers"
        );
    }
    state
        .write_metrics
        .record(WriteStage::FanoutEnqueueExecute, started.elapsed());
}

pub(crate) fn spawn_ordered_message_created_publication(
    state: AppState,
    principal: AuthPrincipal,
    sent: SentMessage,
    ticket: PublicationTicket,
) -> oneshot::Receiver<SenderDisplay> {
    spawn_ordered_message_created_publication_mode(state, principal, sent, ticket, false)
}

pub(crate) fn spawn_ordered_message_created_publication_including_sender(
    state: AppState,
    principal: AuthPrincipal,
    sent: SentMessage,
    ticket: PublicationTicket,
) -> oneshot::Receiver<SenderDisplay> {
    spawn_ordered_message_created_publication_mode(state, principal, sent, ticket, true)
}

fn spawn_ordered_message_created_publication_mode(
    state: AppState,
    principal: AuthPrincipal,
    sent: SentMessage,
    ticket: PublicationTicket,
    include_sender: bool,
) -> oneshot::Receiver<SenderDisplay> {
    let (completion_tx, completion_rx) = oneshot::channel();
    tokio::spawn(async move {
        let display_started = Instant::now();
        let display = sender_display_for_principal(&state, &principal).await;
        state
            .write_metrics
            .record(WriteStage::SenderDisplayLoad, display_started.elapsed());
        if state.connections.total_connections() == 0 {
            // A relay-only writer still advances the local publication lane.
            if ticket.publish(Box::new(|| {})).await.is_ok() {
                let _ = completion_tx.send(display);
            }
            return;
        }
        let sender = sender_summary_value(&display, false);
        let mention_started = Instant::now();
        let mentioned_user_ids = resolve_message_created_mentions(&state, &sent).await;
        state
            .write_metrics
            .record(WriteStage::MentionResolution, mention_started.elapsed());
        let payload = public_message_created_value(&sent, sender, mentioned_user_ids);
        let fanout_member_user_ids = match state.store.as_ref() {
            Some(store) => match store
                .load_active_member_user_ids(&sent.conversation_id)
                .await
            {
                Ok(member_user_ids) => member_user_ids,
                Err(error) => {
                    tracing::warn!(
                        error = %error,
                        conversation_id = %sent.conversation_id,
                        message_id = %sent.message_id,
                        "active member reload before message created fanout failed; using commit snapshot"
                    );
                    sent.member_user_ids.clone()
                }
            },
            None => sent.member_user_ids.clone(),
        };
        let fanout_state = state.clone();
        let fanout_sent = sent.clone();
        let publication_started = Instant::now();
        let publication_completion = ticket.publish(Box::new(move || {
            publish_message_created_fanout(
                &fanout_state,
                &fanout_sent,
                &fanout_member_user_ids,
                payload,
                include_sender,
            );
        }));
        let publication_result = publication_completion.await;
        state.write_metrics.record(
            WriteStage::OrderedPublicationWait,
            publication_started.elapsed(),
        );
        if publication_result.is_err() {
            tracing::warn!(
                conversation_id = %sent.conversation_id,
                message_id = %sent.message_id,
                "ordered message created publication completion was dropped"
            );
            return;
        }
        let _ = completion_tx.send(display);
    });
    completion_rx
}

async fn acquire_mutation_publication_slot(state: &AppState) -> Option<OwnedSemaphorePermit> {
    timeout(
        Duration::from_millis(state.config.write_send_acquire_timeout_ms as u64),
        state.post_commit.acquire_mutation_slot(),
    )
    .await
    .ok()
    .flatten()
}

async fn acquire_write_permit(state: &AppState) -> Option<OwnedSemaphorePermit> {
    let started = Instant::now();
    let result = timeout(
        Duration::from_millis(state.config.write_send_acquire_timeout_ms as u64),
        state.write_send_permits.clone().acquire_owned(),
    )
    .await;
    state
        .write_metrics
        .record(WriteStage::WritePermitWait, started.elapsed());
    result.ok().and_then(Result::ok)
}

async fn acquire_ordered_write_turn(
    state: &AppState,
    lane: Arc<ConversationPublicationLane>,
) -> Option<OrderedWriteTurn> {
    let started = Instant::now();
    let result = if state.config.write_lane_mutex_enabled {
        timeout(
            Duration::from_millis(state.config.write_send_acquire_timeout_ms as u64),
            lane.acquire_write_turn(),
        )
        .await
    } else {
        timeout(
            Duration::from_millis(state.config.write_send_acquire_timeout_ms as u64),
            lane.acquire_write_turn_without_mutex_for_benchmark(),
        )
        .await
    };
    state
        .write_metrics
        .record(WriteStage::LaneAcquireWait, started.elapsed());
    result.ok()
}

async fn send_message_timed(
    state: &AppState,
    store: &ChatStore,
    input: SendMessageInput,
) -> Result<SentMessage, StoreError> {
    let started = Instant::now();
    let result = store.send_message(input).await;
    state
        .write_metrics
        .record(WriteStage::StoreWriteTransaction, started.elapsed());
    result
}

fn send_write_error_http(error: StoreError) -> Response {
    match error {
        StoreError::Validation(detail) => error_response_owned(StatusCode::BAD_REQUEST, detail),
        StoreError::WriteForbidden(detail) => error_response_owned(StatusCode::FORBIDDEN, detail),
        StoreError::ConversationAccessDenied => {
            error_response(StatusCode::FORBIDDEN, "Conversation access denied")
        }
        StoreError::ConversationNotFound => {
            error_response(StatusCode::NOT_FOUND, "Conversation not found")
        }
        StoreError::QuotedMessageNotFound => {
            error_response(StatusCode::NOT_FOUND, "Quoted message not found")
        }
        StoreError::SlowMode {
            retry_after_seconds,
        } => {
            let detail = format!(
                "Медленный режим: следующее сообщение можно отправить через {retry_after_seconds} с"
            );
            let mut response = error_response_owned(StatusCode::TOO_MANY_REQUESTS, detail);
            if let Ok(value) = HeaderValue::from_str(&retry_after_seconds.max(1).to_string()) {
                response.headers_mut().insert(header::RETRY_AFTER, value);
            }
            response
        }
        StoreError::DuplicateResolutionFailed => error_response(
            StatusCode::NOT_FOUND,
            "Duplicate client_message_id conflict but existing message was not found",
        ),
        error if error.is_infrastructure() => {
            service_unavailable_response("Chat database query timed out")
        }
        error => {
            tracing::warn!(error = %error, "message send write failed");
            error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
        }
    }
}

fn write_surface_blocked(state: &AppState) -> bool {
    state.config.environment.is_production() && !state.config.single_node_write_enabled
}

fn write_surface_disabled_http() -> Response {
    service_unavailable_response(
        "Chat write surface disabled: single-node topology is not confirmed",
    )
}

#[allow(clippy::result_large_err)]
fn http_edit_input(
    payload: &Value,
    user_id: i64,
    conversation_id: &str,
    message_id: &str,
) -> Result<EditMessageInput, Response> {
    let Some(object) = payload.as_object() else {
        return Err(validation_error_response());
    };
    let Some(body_value) = object.get("body") else {
        return Err(validation_error_response());
    };
    let body = match body_value {
        Value::Array(_) | Value::Object(_) => serde_json::to_string(body_value).unwrap_or_default(),
        _ => normalize_legacy_json_scalar_text(Some(body_value)).unwrap_or_default(),
    };
    if body.is_empty() || body.chars().count() > 12_000 {
        return Err(validation_error_response());
    }
    let body_format = match object.get("body_format") {
        None | Some(Value::Null) => "plain".to_string(),
        Some(Value::String(value)) if matches!(value.as_str(), "plain" | "markdown") => {
            value.clone()
        }
        _ => return Err(validation_error_response()),
    };
    Ok(EditMessageInput {
        user_id,
        conversation_id: conversation_id.trim().to_string(),
        message_id: message_id.trim().to_string(),
        body: body.to_string(),
        body_format,
    })
}

fn edit_write_error_http(error: StoreError) -> Response {
    match error {
        StoreError::Validation(detail) => error_response_owned(StatusCode::BAD_REQUEST, detail),
        StoreError::WriteForbidden(detail) => error_response_owned(StatusCode::FORBIDDEN, detail),
        StoreError::ConversationAccessDenied => {
            error_response(StatusCode::FORBIDDEN, "Conversation access denied")
        }
        StoreError::ConversationNotFound => {
            error_response(StatusCode::NOT_FOUND, "Conversation not found")
        }
        StoreError::MessageNotFound => error_response(StatusCode::NOT_FOUND, "Message not found"),
        error if error.is_infrastructure() => {
            service_unavailable_response("Chat database query timed out")
        }
        error => {
            tracing::warn!(error = %error, "message edit write failed");
            error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
        }
    }
}

fn serialize_committed_message_snapshot_for_viewer(
    state: &AppState,
    page: &ThreadHistoryPage,
    message: &ThreadMessage,
    task_id: Option<&String>,
    viewer_user_id: i64,
) -> Value {
    let mut serialized =
        serialize_thread_message(message, page, viewer_user_id, &state.connections);
    if let Some(object) = serialized.as_object_mut() {
        object.insert(
            "task_id".to_string(),
            task_id.map(|value| json!(value)).unwrap_or(Value::Null),
        );
    }
    serialized
}

fn schedule_message_updated_fanout(
    state: &AppState,
    edited: &EditedMessage,
    permit: OwnedSemaphorePermit,
) {
    state
        .post_commit
        .schedule_message_edit(state, edited, permit);
}

async fn edit_message_http(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((conversation_id, message_id)): Path<(String, String)>,
    Json(payload): Json<Value>,
) -> Response {
    if write_surface_blocked(&state) {
        return write_surface_disabled_http();
    }
    let principal = match authenticate_principal(&state, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let input = match http_edit_input(&payload, principal.user_id.0, &conversation_id, &message_id)
    {
        Ok(input) => input,
        Err(response) => return response,
    };
    let Some(store) = state.store.as_ref() else {
        return service_unavailable_response("database_unavailable");
    };
    let Some(_permit) = acquire_write_permit(&state).await else {
        return service_unavailable_response("Chat write admission timed out");
    };
    let Some(mutation_permit) = acquire_mutation_publication_slot(&state).await else {
        return service_unavailable_response("Chat mutation publication admission timed out");
    };
    match store.edit_message(input).await {
        Ok(edited) => {
            schedule_message_updated_fanout(&state, &edited, mutation_permit);
            let response_message = serialize_committed_message_snapshot_for_viewer(
                &state,
                &edited.response_page,
                &edited.response_message,
                edited.task_id.as_ref(),
                principal.user_id.0,
            );
            Json(response_message).into_response()
        }
        Err(error) => edit_write_error_http(error),
    }
}

async fn delete_message_http(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((conversation_id, message_id)): Path<(String, String)>,
) -> Response {
    if write_surface_blocked(&state) {
        return write_surface_disabled_http();
    }
    let principal = match authenticate_principal(&state, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let Some(store) = state.store.as_ref() else {
        return service_unavailable_response("database_unavailable");
    };
    let Some(_permit) = acquire_write_permit(&state).await else {
        return service_unavailable_response("Chat write admission timed out");
    };
    let Some(mutation_permit) = acquire_mutation_publication_slot(&state).await else {
        return service_unavailable_response("Chat mutation publication admission timed out");
    };
    let lane = state.message_orderer.lane(conversation_id.trim());
    let write_turn = lane.acquire_write_turn().await;
    let input = DeleteMessageInput {
        user_id: principal.user_id.0,
        conversation_id,
        message_id,
    };
    match store.delete_message(input).await {
        Ok(deleted) => {
            let system_ticket = if let Some(system_message) = deleted.system_message.as_ref() {
                Some(write_turn.committed(system_message.conversation_seq, false))
            } else {
                drop(write_turn);
                None
            };
            state.post_commit.schedule_message_delete(
                &state,
                &deleted,
                system_ticket,
                mutation_permit,
            );
            let response_message = serialize_committed_message_snapshot_for_viewer(
                &state,
                &deleted.response_page,
                &deleted.response_message,
                deleted.task_id.as_ref(),
                principal.user_id.0,
            );
            Json(response_message).into_response()
        }
        Err(error) => {
            drop(write_turn);
            edit_write_error_http(error)
        }
    }
}

async fn send_message_http(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    Json(payload): Json<Value>,
) -> Response {
    if write_surface_blocked(&state) {
        return write_surface_disabled_http();
    }
    let principal = match authenticate_principal(&state, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let input = match http_send_input(&payload, principal.user_id.0, &conversation_id) {
        Ok(input) => input,
        Err(response) => return response,
    };
    let Some(store) = state.store.as_ref() else {
        return service_unavailable_response("database_unavailable");
    };
    let Some(_permit) = acquire_write_permit(&state).await else {
        return service_unavailable_response("Chat write admission timed out");
    };
    let lane = state.message_orderer.lane(&input.conversation_id);
    let Some(write_turn) = acquire_ordered_write_turn(&state, lane).await else {
        return service_unavailable_response("Chat write admission timed out");
    };
    match send_message_timed(&state, store, input).await {
        Ok(sent) => {
            let ticket = write_turn.committed(sent.conversation_seq, sent.dedup_hit);
            drop(_permit);
            let publication_completion = spawn_ordered_message_created_publication(
                state.clone(),
                principal,
                sent.clone(),
                ticket,
            );
            let display = match publication_completion.await {
                Ok(display) => display,
                Err(_) => {
                    tracing::error!(
                        conversation_id = %sent.conversation_id,
                        message_id = %sent.message_id,
                        "ordered message created publication task failed"
                    );
                    return error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal_error");
                }
            };
            let sender_http = sender_summary_value(&display, true);
            let mut response_message = lean_message_value(&sent, sender_http, true);
            if !response_message
                .as_object()
                .is_some_and(|object| object.contains_key("poll"))
            {
                response_message["poll"] = Value::Null;
            }
            if let Some(object) = response_message.as_object_mut() {
                object.remove("payload_mode");
                object.remove("reply_to_message_id");
            }

            schedule_message_enrichment(&state, &sent);
            schedule_delivery_state_processing(&state, &sent);
            Json(response_message).into_response()
        }
        Err(error) => {
            drop(write_turn);
            send_write_error_http(error)
        }
    }
}

async fn get_thread_bootstrap(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    Query(query): Query<ThreadBootstrapQuery>,
) -> Response {
    let principal = match authenticate_principal(&state, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let limit = match query.limit.as_deref() {
        None => 40,
        Some(raw) => match raw.trim().parse::<i64>() {
            Ok(value) if (1..=100).contains(&value) => value,
            _ => return error_response(StatusCode::UNPROCESSABLE_ENTITY, "validation_error"),
        },
    };
    let lightweight = match query.lightweight.as_deref() {
        None => true,
        Some(raw) => match parse_fastapi_bool(raw) {
            Some(value) => value,
            None => return error_response(StatusCode::UNPROCESSABLE_ENTITY, "validation_error"),
        },
    };
    let Some(store) = state.store.as_ref() else {
        return error_response(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
    };
    match store
        .get_thread_bootstrap(
            principal.user_id.0,
            conversation_id.trim(),
            query.focus_message_id.as_deref(),
            limit,
            lightweight,
        )
        .await
    {
        Ok(page) => Json(serialize_thread_bootstrap(
            &page,
            principal.user_id.0,
            &state.connections,
        ))
        .into_response(),
        Err(error) => thread_error_response(error, &conversation_id),
    }
}

async fn hydrate_thread_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    Query(query): Query<ThreadHydrateQuery>,
) -> Response {
    let principal = match authenticate_principal(&state, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let mut seen = HashSet::new();
    let message_ids = query
        .message_ids
        .as_deref()
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .filter(|value| seen.insert((*value).to_string()))
        .take(50)
        .map(str::to_string)
        .collect::<Vec<_>>();
    if message_ids.is_empty() {
        return Json(json!({"items": []})).into_response();
    }
    let Some(store) = state.store.as_ref() else {
        return error_response(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
    };
    match store
        .hydrate_thread_messages(principal.user_id.0, conversation_id.trim(), &message_ids)
        .await
    {
        Ok(page) => Json(serialize_thread_hydrate(&page, principal.user_id.0)).into_response(),
        Err(error) => thread_error_response(error, &conversation_id),
    }
}

async fn list_conversations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ConversationListQuery>,
) -> impl IntoResponse {
    let principal = match authenticate_principal(&state, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let limit = match query.limit.as_deref() {
        None => 50,
        Some(raw) => match raw.trim().parse::<i64>() {
            Ok(value) if (1..=200).contains(&value) => value,
            _ => {
                return (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    Json(ErrorResponse {
                        detail: "validation_error",
                    }),
                )
                    .into_response();
            }
        },
    };
    if query
        .cursor
        .as_deref()
        .is_some_and(|value| value.len() > 512)
    {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(ErrorResponse {
                detail: "validation_error",
            }),
        )
            .into_response();
    }
    let cursor = match decode_cursor(query.cursor.as_deref().unwrap_or("")) {
        CursorDecode::Empty | CursorDecode::Ignored => None,
        CursorDecode::Valid(cursor) => Some(cursor),
        CursorDecode::Invalid(CursorDecodeError::ValueError) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(ErrorResponse {
                    detail: "invalid cursor",
                }),
            )
                .into_response();
        }
        CursorDecode::Invalid(CursorDecodeError::TypeError) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorResponse {
                    detail: "internal_error",
                }),
            )
                .into_response();
        }
    };
    let Some(store) = state.store.as_ref() else {
        return error_response(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
    };
    let q = query.q.unwrap_or_default();
    match store
        .list_conversations(principal.user_id.0, q.trim(), limit, cursor)
        .await
    {
        Ok(page) => {
            let next_cursor = if page.has_more {
                page.items.last().map(encode_cursor)
            } else {
                None
            };
            Json(ConversationListResponse {
                items: page
                    .items
                    .into_iter()
                    .map(|item| {
                        serialize_conversation(item, principal.user_id.0, &state.connections)
                    })
                    .collect(),
                has_more: page.has_more,
                next_cursor,
            })
            .into_response()
        }
        Err(error) => {
            tracing::warn!(error = %error, "conversation list query failed");
            if error.is_infrastructure() {
                service_unavailable_response("Chat database query timed out")
            } else {
                error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
            }
        }
    }
}

async fn list_thread_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
    Query(query): Query<ThreadMessagesQuery>,
) -> Response {
    let principal = match authenticate_principal(&state, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let limit = match query.limit.as_deref() {
        None => 100,
        Some(raw) => match raw.trim().parse::<i64>() {
            Ok(value) if (1..=200).contains(&value) => value,
            _ => {
                return error_response(StatusCode::UNPROCESSABLE_ENTITY, "validation_error");
            }
        },
    };
    let Some(store) = state.store.as_ref() else {
        return error_response(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
    };
    match store
        .get_thread_messages(
            principal.user_id.0,
            conversation_id.trim(),
            query.before_message_id.as_deref(),
            query.after_message_id.as_deref(),
            limit,
        )
        .await
    {
        Ok(page) => Json(serialize_thread_history(
            &page,
            principal.user_id.0,
            &state.connections,
        ))
        .into_response(),
        Err(StoreError::ConflictingHistoryAnchors) => error_response(
            StatusCode::BAD_REQUEST,
            "before_message_id and after_message_id cannot be used together",
        ),
        Err(StoreError::ConversationAccessDenied) => {
            error_response(StatusCode::FORBIDDEN, "Conversation access denied")
        }
        Err(StoreError::ConversationNotFound) => {
            error_response(StatusCode::NOT_FOUND, "Conversation not found")
        }
        Err(error) => {
            tracing::warn!(error = %error, conversation_id = %conversation_id, "thread history query failed");
            if error.is_infrastructure() {
                service_unavailable_response("Chat database query timed out")
            } else {
                error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
            }
        }
    }
}

#[derive(Debug, Clone)]
struct WsAuthLease {
    token: String,
    user_id: i64,
    session_id: Option<String>,
    authenticated_until: DateTime<Utc>,
    grace_deadline: Option<Instant>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PersistedTokenCheck {
    Valid,
    Invalid,
    Inactive,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LeaseStatus {
    Ok,
    Grace(u64),
    Dead,
    Inactive,
    Unavailable,
}

async fn check_persisted_token_state(
    store: &ChatStore,
    user_id: i64,
    username: &str,
    session_id: Option<&str>,
    jti: Option<&str>,
    device_id: Option<&str>,
) -> PersistedTokenCheck {
    let Some(session_id) = session_id.map(str::trim).filter(|value| !value.is_empty()) else {
        return PersistedTokenCheck::Invalid;
    };
    let persisted = match store
        .load_persisted_auth_state(user_id, username, session_id, jti, device_id)
        .await
    {
        Ok(persisted) => persisted,
        Err(_) => return PersistedTokenCheck::Unavailable,
    };
    if !persisted.user_exists || !persisted.session_exists || !persisted.session_owner_matches {
        return PersistedTokenCheck::Invalid;
    }
    if !persisted.user_active {
        return PersistedTokenCheck::Inactive;
    }
    if !persisted.session_active || persisted.jti_revoked || !persisted.token_device_valid {
        return PersistedTokenCheck::Invalid;
    }
    PersistedTokenCheck::Valid
}

fn initial_ws_lease(
    state: &AppState,
    principal: &AuthPrincipal,
    token: Option<String>,
) -> Option<WsAuthLease> {
    let token = token?;
    let validator = state.access_tokens.as_ref()?;
    let claims = validator.decode_access(&token)?;
    let authenticated_until = claims
        .exp
        .and_then(|timestamp| DateTime::from_timestamp(timestamp as i64, 0))
        .unwrap_or_else(Utc::now);
    Some(WsAuthLease {
        token,
        user_id: principal.user_id.0,
        session_id: normalize_opt(Some(principal.session_id.clone())),
        authenticated_until,
        grace_deadline: None,
    })
}

async fn revalidate_ws_lease(state: &AppState, lease: &mut WsAuthLease) -> LeaseStatus {
    let (Some(validator), Some(store)) = (state.access_tokens.as_ref(), state.store.as_ref())
    else {
        return LeaseStatus::Unavailable;
    };
    // The socket lease has its own grace window; JWT clock tolerance must not extend it.
    if let Some(claims) = validator.decode_access(&lease.token).filter(|claims| {
        claims.exp.is_some_and(|exp| exp as i64 > Utc::now().timestamp())
    }) {
        return match check_persisted_token_state(
            store,
            lease.user_id,
            claims.sub.as_deref().unwrap_or(""),
            claims.session_id.as_deref(),
            claims.jti.as_deref(),
            claims.device_id.as_deref(),
        )
        .await
        {
            PersistedTokenCheck::Valid => {
                lease.grace_deadline = None;
                if let Some(session_id) = lease.session_id.as_deref() {
                    let _ = store.touch_session_activity(session_id).await;
                }
                LeaseStatus::Ok
            }
            PersistedTokenCheck::Invalid => LeaseStatus::Dead,
            PersistedTokenCheck::Inactive => LeaseStatus::Inactive,
            PersistedTokenCheck::Unavailable => LeaseStatus::Unavailable,
        };
    }

    let Some(expired_claims) = validator.decode_access_allow_expired(&lease.token) else {
        return LeaseStatus::Dead;
    };
    match check_persisted_token_state(
        store,
        lease.user_id,
        expired_claims.sub.as_deref().unwrap_or(""),
        expired_claims.session_id.as_deref(),
        expired_claims.jti.as_deref(),
        expired_claims.device_id.as_deref(),
    )
    .await
    {
        PersistedTokenCheck::Valid => {}
        PersistedTokenCheck::Invalid => return LeaseStatus::Dead,
        PersistedTokenCheck::Inactive => return LeaseStatus::Inactive,
        PersistedTokenCheck::Unavailable => return LeaseStatus::Unavailable,
    }
    if Utc::now() < lease.authenticated_until {
        return LeaseStatus::Ok;
    }
    let now = Instant::now();
    if lease.grace_deadline.is_none() {
        lease.grace_deadline =
            Some(now + std::time::Duration::from_secs(state.config.ws_auth_grace_seconds as u64));
    }
    let Some(deadline) = lease.grace_deadline else {
        return LeaseStatus::Dead;
    };
    if now >= deadline {
        return LeaseStatus::Dead;
    }
    LeaseStatus::Grace(deadline.duration_since(now).as_millis() as u64)
}

async fn apply_ws_auth_payload(state: &AppState, lease: &mut WsAuthLease, payload: &Value) -> bool {
    let (Some(validator), Some(store)) = (state.access_tokens.as_ref(), state.store.as_ref())
    else {
        return false;
    };
    let access_token = payload
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if let Some(access_token) = access_token {
        let Some(claims) = validator.decode_access(&access_token) else {
            return false;
        };
        if claims.user_id.unwrap_or(0) != lease.user_id {
            return false;
        }
        if check_persisted_token_state(
            store,
            lease.user_id,
            claims.sub.as_deref().unwrap_or(""),
            claims.session_id.as_deref(),
            claims.jti.as_deref(),
            claims.device_id.as_deref(),
        )
        .await
            != PersistedTokenCheck::Valid
        {
            return false;
        }
        lease.token = access_token;
        lease.session_id = normalize_opt(claims.session_id);
        lease.authenticated_until = claims
            .exp
            .and_then(|timestamp| DateTime::from_timestamp(timestamp as i64, 0))
            .unwrap_or_else(Utc::now);
        lease.grace_deadline = None;
        return true;
    }

    let Some(ws_ticket) = payload
        .get("ws_ticket")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return false;
    };
    let Some(claims) = validator.decode_ws_ticket(ws_ticket) else {
        return false;
    };
    if claims.user_id.unwrap_or(0) != lease.user_id {
        return false;
    }
    if check_persisted_token_state(
        store,
        lease.user_id,
        claims.sub.as_deref().unwrap_or(""),
        claims.session_id.as_deref(),
        claims.jti.as_deref(),
        claims.device_id.as_deref(),
    )
    .await
        != PersistedTokenCheck::Valid
    {
        return false;
    }
    lease.session_id = normalize_opt(claims.session_id);
    lease.authenticated_until =
        Utc::now() + chrono::Duration::seconds(state.config.ws_auth_proof_window_seconds as i64);
    lease.grace_deadline = None;
    true
}

fn spawn_ws_session_watchdog(
    state: AppState,
    handle: ConnectionHandle,
    lease: Arc<tokio::sync::Mutex<WsAuthLease>>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(
                state.config.ws_session_revalidate_seconds as u64,
            ))
            .await;
            let status = {
                let mut lease = lease.lock().await;
                revalidate_ws_lease(&state, &mut lease).await
            };
            match status {
                LeaseStatus::Ok => {}
                LeaseStatus::Grace(retry_after_ms) => send_control_frame(
                    &state,
                    &handle,
                    "chat.auth.required",
                    json!({"retry_after_ms": if retry_after_ms == 0 { 30_000 } else { retry_after_ms }}),
                    None,
                    None,
                ),
                LeaseStatus::Dead => {
                    state
                        .connections
                        .close_connection(&handle, QueueCloseCause::AuthExpired);
                    break;
                }
                LeaseStatus::Inactive => {
                    state
                        .connections
                        .close_connection(&handle, QueueCloseCause::InactiveUser);
                    break;
                }
                LeaseStatus::Unavailable => {
                    state
                        .connections
                        .close_connection(&handle, QueueCloseCause::ValidationUnavailable);
                    break;
                }
            }
        }
    })
}

fn error_response(status: StatusCode, detail: &'static str) -> Response {
    (status, Json(ErrorResponse { detail })).into_response()
}

fn service_unavailable_response(detail: &'static str) -> Response {
    let mut response = error_response(StatusCode::SERVICE_UNAVAILABLE, detail);
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
    response
}

#[allow(clippy::result_large_err)]
async fn authenticate_principal(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthPrincipal, Response> {
    let token = access_token(state, headers);
    if token.is_none() && dev_user_id(state, headers).is_none() {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "Could not validate credentials",
        ));
    }
    let Some(store) = state.store.as_ref() else {
        return Err(service_unavailable_response("database_unavailable"));
    };
    if let Some(token) = token {
        let Some(validator) = state.access_tokens.as_ref() else {
            return Err(error_response(
                StatusCode::UNAUTHORIZED,
                "Could not validate credentials",
            ));
        };
        return match validator.authenticate(&token, store).await {
            Ok(principal) => Ok(principal),
            Err(AuthError::UserInactive) => Err(error_response(
                StatusCode::UNAUTHORIZED,
                "User is not active",
            )),
            Err(AuthError::Store(_)) => Err(service_unavailable_response("database_unavailable")),
            Err(_) => Err(error_response(
                StatusCode::UNAUTHORIZED,
                "Could not validate credentials",
            )),
        };
    }
    let Some(user_id) = dev_user_id(state, headers) else {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "Could not validate credentials",
        ));
    };
    Ok(AuthPrincipal {
        user_id,
        username: String::new(),
        role: String::new(),
        session_id: String::new(),
        jti: None,
        device_id: None,
    })
}

fn control_event(
    event_type: &str,
    payload: Value,
    request_id: Option<String>,
    conversation_id: Option<String>,
) -> RealtimeEvent {
    let mut event = RealtimeEvent::durable(event_type, payload);
    event.request_id = normalize_opt(request_id);
    event.conversation_id = normalize_opt(conversation_id);
    event
}

fn send_control_frame(
    state: &AppState,
    handle: &ConnectionHandle,
    event_type: &str,
    payload: Value,
    request_id: Option<String>,
    conversation_id: Option<String>,
) {
    let event = control_event(event_type, payload, request_id, conversation_id);
    if let Err(error) = state.connections.send_control(handle, event) {
        tracing::debug!(connection_id = %handle.id, error = %error, "websocket control frame was not sent");
    }
}

fn send_ws_error(
    state: &AppState,
    handle: &ConnectionHandle,
    detail: &str,
    code: &str,
    request_id: Option<String>,
    conversation_id: Option<String>,
) {
    send_control_frame(
        state,
        handle,
        "chat.error",
        json!({
            "detail": if detail.trim().is_empty() { "Chat websocket error" } else { detail.trim() },
            "code": if code.trim().is_empty() { "bad_request" } else { code.trim() },
        }),
        request_id,
        conversation_id,
    );
}

fn send_command_ok(
    state: &AppState,
    handle: &ConnectionHandle,
    payload: Value,
    request_id: Option<String>,
    conversation_id: Option<String>,
) {
    send_control_frame(
        state,
        handle,
        "chat.command.ok",
        payload,
        request_id,
        conversation_id,
    );
}

#[derive(Serialize)]
struct WebsocketEnvelopeRef<'a> {
    #[serde(rename = "type")]
    event_type: &'a str,
    payload: &'a Value,
    sent_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    conversation_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    request_id: Option<&'a str>,
}

pub(crate) fn websocket_envelope(event: &RealtimeEvent) -> String {
    serde_json::to_string(&WebsocketEnvelopeRef {
        event_type: &event.event_type,
        payload: event.payload.as_ref(),
        sent_at: iso_utc(Utc::now()),
        // Keep the triggering room for worker diagnostics, not on the global inbox total.
        conversation_id: if event.event_type == "chat.unread.summary" {
            None
        } else {
            event.conversation_id.as_deref()
        },
        request_id: event.request_id.as_deref(),
    })
    .expect("websocket envelope serialization cannot fail")
}

async fn send_websocket_event(
    sender: &mut SplitSink<WebSocket, Message>,
    event: &RealtimeEvent,
) -> bool {
    let text = event
        .encoded_frame
        .as_deref()
        .map(str::to_owned)
        .unwrap_or_else(|| websocket_envelope(event));
    matches!(
        timeout(
            Duration::from_secs(5),
            sender.send(Message::Text(text.into())),
        )
        .await,
        Ok(Ok(()))
    )
}

async fn send_websocket_close(
    sender: &mut SplitSink<WebSocket, Message>,
    code: u16,
    reason: &'static str,
) {
    let _ = timeout(
        Duration::from_secs(2),
        sender.send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        }))),
    )
    .await;
}

async fn websocket_writer(
    mut sender: SplitSink<WebSocket, Message>,
    mut control_receiver: mpsc::Receiver<RealtimeEvent>,
    outbound_reader: OutboundReader,
) {
    let mut control_open = true;
    loop {
        tokio::select! {
            biased;
            control = control_receiver.recv(), if control_open => {
                match control {
                    Some(event) => {
                        if !send_websocket_event(&mut sender, &event).await {
                            break;
                        }
                    }
                    None => {
                        control_open = false;
                    }
                }
            }
            outbound = outbound_reader.pop() => {
                match outbound {
                    OutboundPop::Event(event) => {
                        if !send_websocket_event(&mut sender, &event).await {
                            break;
                        }
                    }
                    OutboundPop::Closed(cause) => {
                        match cause {
                            QueueCloseCause::SlowConsumer => {
                                send_websocket_close(&mut sender, 1013, "slow consumer").await;
                            }
                            QueueCloseCause::ControlFailure => {
                                send_websocket_close(&mut sender, 1011, "control send failed").await;
                            }
                            QueueCloseCause::AuthExpired => {
                                send_websocket_close(&mut sender, 4401, "session expired").await;
                            }
                            QueueCloseCause::InactiveUser => {
                                send_websocket_close(&mut sender, 4400, "inactive user").await;
                            }
                            QueueCloseCause::ValidationUnavailable => {
                                send_websocket_close(&mut sender, 1011, "session validation unavailable").await;
                            }
                            QueueCloseCause::RateLimited => {
                                send_websocket_close(&mut sender, 4429, "chat websocket rate limit exceeded").await;
                            }
                            QueueCloseCause::Unregistered => {}
                        }
                        break;
                    }
                }
            }
        }
    }
}

async fn send_inbox_snapshot(
    state: AppState,
    handle: ConnectionHandle,
    request_id: Option<String>,
) {
    let Some(store) = state.store.as_ref() else {
        return;
    };
    match store.load_inbox_snapshot(handle.user_id.0).await {
        Ok(snapshot) => send_control_frame(
            &state,
            &handle,
            "chat.snapshot",
            json!({
                "unread_summary": {
                    "messages_unread_total": snapshot.messages_unread_total,
                    "conversations_unread": snapshot.conversations_unread,
                    "mentions_unread_total": snapshot.mentions_unread_total,
                },
                "muted_conversation_ids": snapshot.muted_conversation_ids,
            }),
            request_id,
            None,
        ),
        Err(error) => {
            tracing::warn!(user_id = handle.user_id.0, error = %error, "websocket inbox snapshot failed");
        }
    }
}

fn normalize_watch_user_ids(payload: &Value) -> Result<Vec<i64>, &'static str> {
    let Some(items) = payload.get("user_ids").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    if items.len() > 50 {
        return Err("user_ids is limited to 50 entries");
    }
    let mut result = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        let Some(user_id) = item.as_i64().filter(|value| *value > 0) else {
            continue;
        };
        if seen.insert(user_id) {
            result.push(user_id);
        }
    }
    Ok(result)
}

async fn handle_ws_send_message(
    state: &AppState,
    handle: &ConnectionHandle,
    principal: &AuthPrincipal,
    conversation_id: String,
    payload: Value,
    request_id: Option<String>,
) {
    if write_surface_blocked(state) {
        send_ws_error(
            state,
            handle,
            "Command failed",
            "command_failed",
            request_id,
            Some(conversation_id),
        );
        return;
    }
    let input = match ws_send_input(&payload, principal.user_id.0, &conversation_id) {
        Ok(input) => input,
        Err(detail) => {
            send_ws_error(
                state,
                handle,
                &detail,
                "validation_error",
                request_id,
                Some(conversation_id),
            );
            return;
        }
    };
    let Some(store) = state.store.as_ref() else {
        send_ws_error(
            state,
            handle,
            "Command failed",
            "command_failed",
            request_id,
            Some(conversation_id),
        );
        return;
    };
    let Some(_permit) = acquire_write_permit(state).await else {
        send_ws_error(
            state,
            handle,
            "Command failed",
            "command_failed",
            request_id,
            Some(conversation_id),
        );
        return;
    };
    let lane = state.message_orderer.lane(&input.conversation_id);
    let Some(write_turn) = acquire_ordered_write_turn(state, lane).await else {
        send_ws_error(
            state,
            handle,
            "Command failed",
            "command_failed",
            request_id,
            Some(conversation_id),
        );
        return;
    };
    let sent = match send_message_timed(state, store, input).await {
        Ok(sent) => sent,
        Err(error) => {
            drop(write_turn);
            drop(_permit);
            match error {
                StoreError::Validation(detail) => send_ws_error(
                    state,
                    handle,
                    &detail,
                    "validation_error",
                    request_id,
                    Some(conversation_id),
                ),
                StoreError::SlowMode {
                    retry_after_seconds,
                } => send_ws_error(
                    state,
                    handle,
                    &format!(
                        "Медленный режим: следующее сообщение можно отправить через {retry_after_seconds} с"
                    ),
                    "validation_error",
                    request_id,
                    Some(conversation_id),
                ),
                StoreError::WriteForbidden(detail) => send_ws_error(
                    state,
                    handle,
                    &detail,
                    "forbidden",
                    request_id,
                    Some(conversation_id),
                ),
                StoreError::ConversationAccessDenied => send_ws_error(
                    state,
                    handle,
                    "Conversation access denied",
                    "forbidden",
                    request_id,
                    Some(conversation_id),
                ),
                error => {
                    if !matches!(
                        error,
                        StoreError::ConversationNotFound
                            | StoreError::QuotedMessageNotFound
                            | StoreError::DuplicateResolutionFailed
                    ) {
                        tracing::warn!(error = %error, conversation_id = %conversation_id, "websocket message send failed");
                    }
                    send_ws_error(
                        state,
                        handle,
                        "Command failed",
                        "command_failed",
                        request_id,
                        Some(conversation_id),
                    );
                }
            }
            return;
        }
    };
    let ticket = write_turn.committed(sent.conversation_seq, sent.dedup_hit);
    drop(_permit);

    let publication_completion = spawn_ordered_message_created_publication(
        state.clone(),
        principal.clone(),
        sent.clone(),
        ticket,
    );
    let display = match publication_completion.await {
        Ok(display) => display,
        Err(_) => {
            tracing::error!(
                conversation_id = %sent.conversation_id,
                message_id = %sent.message_id,
                "ordered message created publication task failed"
            );
            send_ws_error(
                state,
                handle,
                "Command failed",
                "command_failed",
                request_id,
                Some(conversation_id),
            );
            return;
        }
    };
    let sender = sender_summary_value(&display, false);

    let message = lean_message_value(&sent, sender, true);
    let ack_payload = json!({
        "command": "send_message",
        "ok": true,
        "client_message_id": sent.client_message_id,
        "message_id": sent.message_id,
        "conversation_id": sent.conversation_id,
        "seq": sent.conversation_seq,
        "created_at": iso_utc(sent.created_at),
        "status": "sent",
        "message": message,
    });
    send_command_ok(
        state,
        handle,
        ack_payload,
        request_id,
        Some(conversation_id),
    );
    schedule_message_enrichment(state, &sent);
    schedule_delivery_state_processing(state, &sent);
}

async fn process_websocket_text(
    state: &AppState,
    handle: &ConnectionHandle,
    principal: &AuthPrincipal,
    lease: Option<&Arc<tokio::sync::Mutex<WsAuthLease>>>,
    raw: &str,
) -> Result<(), ()> {
    let rate_limit = state.connections.allow_ws_command(handle.user_id);
    if !rate_limit.allowed {
        let rate_limited_request_id = serde_json::from_str::<Value>(raw).ok().and_then(|value| {
            normalize_opt(
                value
                    .get("request_id")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            )
        });
        send_control_frame(
            state,
            handle,
            "error",
            json!({
                "code": "rate_limited",
                "retry_after_ms": rate_limit.retry_after_ms,
            }),
            rate_limited_request_id,
            None,
        );
        if rate_limit.violations as usize >= state.config.ws_rate_limit_max_violations {
            state
                .connections
                .close_connection(handle, QueueCloseCause::RateLimited);
            return Err(());
        }
        return Ok(());
    }
    let envelope: Value = match serde_json::from_str::<Value>(raw) {
        Ok(value) if value.is_object() => value,
        _ => {
            send_ws_error(
                state,
                handle,
                "Invalid websocket payload",
                "invalid_payload",
                None,
                None,
            );
            return Ok(());
        }
    };
    let message_type = envelope
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let request_id = normalize_opt(
        envelope
            .get("request_id")
            .and_then(Value::as_str)
            .map(str::to_string),
    );
    let conversation_id = normalize_opt(
        envelope
            .get("conversation_id")
            .and_then(Value::as_str)
            .map(str::to_string),
    );
    let payload = envelope
        .get("payload")
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));

    if message_type.chars().count() > 64
        || request_id
            .as_ref()
            .is_some_and(|value| value.chars().count() > 128)
        || conversation_id
            .as_ref()
            .is_some_and(|value| value.chars().count() > 64)
    {
        send_ws_error(
            state,
            handle,
            "Invalid websocket payload",
            "validation_error",
            request_id,
            conversation_id,
        );
        return Ok(());
    }

    match message_type.as_str() {
        "chat.ping" => send_control_frame(
            state,
            handle,
            "chat.pong",
            json!({}),
            request_id,
            conversation_id,
        ),
        "chat.subscribe_inbox" => {
            state.connections.set_inbox_subscribed(handle, true);
            send_inbox_snapshot(state.clone(), handle.clone(), request_id).await;
        }
        "chat.subscribe_conversation" => {
            let Some(conversation) = conversation_id.clone() else {
                send_ws_error(
                    state,
                    handle,
                    "conversation_id is required",
                    "validation_error",
                    request_id,
                    None,
                );
                return Ok(());
            };
            let Some(store) = state.store.as_ref() else {
                send_ws_error(
                    state,
                    handle,
                    "Command failed",
                    "command_failed",
                    request_id,
                    Some(conversation),
                );
                return Ok(());
            };
            match store
                .conversation_member_role(handle.user_id.0, &conversation)
                .await
            {
                Ok(Some(_)) => {
                    state
                        .connections
                        .subscribe_conversation(handle, &conversation);
                    send_command_ok(state, handle, json!({}), request_id, Some(conversation));
                }
                Ok(None) => send_ws_error(
                    state,
                    handle,
                    "Conversation access denied",
                    "forbidden",
                    request_id,
                    Some(conversation),
                ),
                Err(error) => {
                    tracing::warn!(conversation_id = %conversation, error = %error, "conversation access check failed");
                    send_ws_error(
                        state,
                        handle,
                        "Command failed",
                        "command_failed",
                        request_id,
                        Some(conversation),
                    );
                }
            }
        }
        "chat.unsubscribe_conversation" => {
            let Some(conversation) = conversation_id.clone() else {
                send_ws_error(
                    state,
                    handle,
                    "conversation_id is required",
                    "validation_error",
                    request_id,
                    None,
                );
                return Ok(());
            };
            state
                .connections
                .unsubscribe_conversation(handle, &conversation);
            send_command_ok(state, handle, json!({}), request_id, Some(conversation));
        }
        "chat.send_message" => {
            let Some(conversation) = conversation_id.clone() else {
                send_ws_error(
                    state,
                    handle,
                    "conversation_id is required",
                    "validation_error",
                    request_id,
                    None,
                );
                return Ok(());
            };
            handle_ws_send_message(state, handle, principal, conversation, payload, request_id)
                .await;
        }
        "chat.watch_presence" => match normalize_watch_user_ids(&payload) {
            Ok(user_ids) => {
                let watched: HashSet<i64> = user_ids.iter().copied().collect();
                state.connections.replace_watch_users(handle, watched);
                send_command_ok(
                    state,
                    handle,
                    json!({"user_ids": user_ids}),
                    request_id,
                    None,
                );
            }
            Err(detail) => send_ws_error(
                state,
                handle,
                detail,
                "validation_error",
                request_id,
                conversation_id,
            ),
        },
        "chat.auth" => {
            let accepted = if let Some(shared_lease) = lease {
                let mut lease = shared_lease.lock().await;
                apply_ws_auth_payload(state, &mut lease, &payload).await
            } else {
                false
            };
            send_control_frame(
                state,
                handle,
                if accepted {
                    "chat.auth.ok"
                } else {
                    "chat.auth.rejected"
                },
                json!({}),
                request_id,
                conversation_id,
            );
        }
        "" => send_ws_error(
            state,
            handle,
            "Command failed",
            "validation_error",
            request_id,
            conversation_id,
        ),
        _ => send_ws_error(
            state,
            handle,
            "Unknown websocket command",
            "validation_error",
            request_id,
            conversation_id,
        ),
    }
    Ok(())
}

async fn reject_websocket(mut socket: WebSocket, code: u16, reason: &'static str) {
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })))
        .await;
}

async fn handle_websocket(
    socket: WebSocket,
    state: AppState,
    principal: AuthPrincipal,
    handshake_token: Option<String>,
) {
    let connection_id = Uuid::new_v4().to_string();
    let registration = match state
        .connections
        .register(principal.user_id, connection_id.clone())
    {
        Ok(registration) => registration,
        Err(_) => {
            reject_websocket(socket, 1013, "connection limit reached").await;
            return;
        }
    };
    let handle = registration.handle;
    send_control_frame(
        &state,
        &handle,
        "chat.connected",
        json!({
            "connection_id": handle.id,
            "user_id": handle.user_id.0,
        }),
        None,
        None,
    );
    let (sender, mut receiver) = socket.split();
    let mut writer = tokio::spawn(websocket_writer(
        sender,
        registration.control_receiver,
        registration.outbound_reader,
    ));
    let shared_lease = initial_ws_lease(&state, &principal, handshake_token)
        .map(|lease| Arc::new(tokio::sync::Mutex::new(lease)));
    let watchdog = shared_lease
        .clone()
        .map(|lease| spawn_ws_session_watchdog(state.clone(), handle.clone(), lease));
    let bootstrap_state = state.clone();
    let bootstrap_handle = handle.clone();
    tokio::spawn(async move {
        send_inbox_snapshot(bootstrap_state, bootstrap_handle, None).await;
    });

    while let Some(message) = receiver.next().await {
        match message {
            Ok(Message::Text(text)) => {
                if process_websocket_text(
                    &state,
                    &handle,
                    &principal,
                    shared_lease.as_ref(),
                    text.as_str(),
                )
                .await
                .is_err()
                {
                    break;
                }
            }
            Ok(Message::Close(_)) => break,
            Ok(Message::Binary(_)) | Ok(Message::Ping(_)) | Ok(Message::Pong(_)) => {}
            Err(_) => break,
        }
    }
    if let Some(watchdog) = watchdog {
        watchdog.abort();
    }
    state.connections.unregister(&handle);
    tokio::select! {
        _ = &mut writer => {}
        _ = tokio::time::sleep(Duration::from_millis(500)) => {
            writer.abort();
        }
    }
}

async fn issue_ws_ticket(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let principal = match authenticate_principal(&state, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let Some(validator) = state.access_tokens.as_ref() else {
        return error_response(StatusCode::UNAUTHORIZED, "Could not validate credentials");
    };
    let Some(ticket) = validator.issue_ws_ticket(
        principal.user_id.0,
        &principal.username,
        Some(principal.session_id.as_str()).filter(|value| !value.is_empty()),
        state.config.ws_ticket_ttl_seconds,
    ) else {
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal_error");
    };
    Json(json!({
        "ws_ticket": ticket,
        "expires_in": state.config.ws_ticket_ttl_seconds,
    }))
    .into_response()
}

async fn websocket_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    let principal = match authenticate_principal(&state, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let handshake_token = access_token(&state, &headers);
    ws.max_message_size(WS_MAX_MESSAGE_SIZE)
        .max_frame_size(WS_MAX_FRAME_SIZE)
        .on_upgrade(move |socket| handle_websocket(socket, state, principal, handshake_token))
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    #[test]
    fn structured_sidebar_preview_matches_python_labels() {
        assert_eq!(
            structured_message_preview("location", r#"{"latitude":55.7,"longitude":37.6}"#),
            Some("Геопозиция".to_string())
        );
        assert_eq!(
            structured_message_preview("contact", r#"{"name":"Иван Петров"}"#),
            Some("Контакт: Иван Петров".to_string())
        );
        assert_eq!(
            structured_message_preview("poll", r#"{"question":"Когда релиз?"}"#),
            Some("Опрос: Когда релиз?".to_string())
        );
        assert_eq!(
            structured_message_preview("poll", "not json"),
            Some("Опрос".to_string())
        );
        assert_eq!(
            structured_message_preview("contact", r#"{"name":123}"#),
            Some("Контакт: 123".to_string())
        );
        assert_eq!(
            structured_message_preview("poll", r#"{"question":true}"#),
            Some("Опрос: True".to_string())
        );
        assert_eq!(
            structured_message_preview("poll", r#"{"question":false}"#),
            Some("Опрос".to_string())
        );
    }

    #[test]
    fn legacy_task_preview_scalar_coercion_matches_python_normalize_text() {
        let preview = deserialize_task_preview(Some(r#"{"id":123,"title":456,"status":"done"}"#));
        assert_eq!(preview["id"], "123");
        assert_eq!(preview["title"], "456");
        let false_title = deserialize_task_preview(Some(r#"{"id":"task-1","title":false}"#));
        assert_eq!(false_title["title"], "Задача");
        assert!(deserialize_task_preview(Some(r#"{"id":0,"title":"X"}"#)).is_null());
        assert_eq!(
            deserialize_task_preview(Some(r#"{"id":"task-1","is_overdue":"yes"}"#))["is_overdue"],
            true
        );
        assert_eq!(
            deserialize_task_preview(Some(r#"{"id":"task-1","is_overdue":0}"#))["is_overdue"],
            false
        );
    }

    #[test]
    fn cursor_missing_p_defaults_like_python_but_null_still_type_errors() {
        let missing_p = URL_SAFE_NO_PAD.encode(br#"{"a":false,"t":"","id":"conv-1"}"#);
        let CursorDecode::Valid(cursor) = decode_cursor(&missing_p) else {
            panic!("cursor without p must use the Python default");
        };
        assert_eq!(cursor.pinned_rank, 1);
        assert_eq!(cursor.id, "conv-1");

        let null_p = URL_SAFE_NO_PAD.encode(br#"{"p":null,"a":false,"t":"","id":"conv-1"}"#);
        assert!(matches!(
            decode_cursor(&null_p),
            CursorDecode::Invalid(CursorDecodeError::TypeError)
        ));
    }

    #[tokio::test]
    async fn liveness_endpoint_returns_ok() {
        let response = app(AppState::test_state())
            .oneshot(
                Request::builder()
                    .uri("/health/live")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn readiness_without_database_is_503() {
        let response = app(AppState::test_state())
            .oneshot(
                Request::builder()
                    .uri("/health/ready")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn production_write_surface_is_fail_closed_without_explicit_single_node_opt_in() {
        let config_for = |single_node: bool| {
            ChatdConfig::from_vars(|name| match (name, single_node) {
                ("APP_ENV", _) => Some("production".to_string()),
                ("CHAT_RUST_DATABASE_URL", _) => {
                    Some("postgres://example.invalid/hubit".to_string())
                }
                ("CHAT_RUST_JWT_SECRET_KEYS", _) => Some("current".to_string()),
                ("CHAT_RUST_SINGLE_NODE_WRITE", true) => Some("1".to_string()),
                _ => None,
            })
            .expect("production test config")
        };
        for (single_node, expected) in [
            (false, StatusCode::SERVICE_UNAVAILABLE),
            (true, StatusCode::UNAUTHORIZED),
        ] {
            let response = app(AppState::new(config_for(single_node), None))
                .oneshot(
                    Request::builder()
                        .uri("/api/v1/chat/conversations/conv-test/messages")
                        .method("POST")
                        .header("content-type", "application/json")
                        .body(Body::from(r#"{"body":"x"}"#))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), expected);
        }
    }

    #[tokio::test]
    async fn conversation_list_requires_explicit_dev_user() {
        let response = app(AppState::test_state())
            .oneshot(
                Request::builder()
                    .uri("/api/v1/chat/conversations")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
}
