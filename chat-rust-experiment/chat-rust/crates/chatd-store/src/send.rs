use chrono::{DateTime, TimeDelta, Utc};
use serde_json::{Map as JsonMap, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::{ChatStore, StoreError};

const MESSAGE_BODY_MAX_CHARS: usize = 12_000;
const CLIENT_MESSAGE_ID_MAX_CHARS: usize = 128;
const REPLY_MESSAGE_ID_MAX_CHARS: usize = 64;
const DEDUPE_RACE_ATTEMPTS: usize = 4;

#[derive(Debug, Clone)]
pub struct SendMessageInput {
    pub user_id: i64,
    pub conversation_id: String,
    pub body: String,
    pub body_format: String,
    pub kind: String,
    pub client_message_id: Option<String>,
    pub reply_to_message_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SentMessage {
    pub message_id: String,
    pub conversation_id: String,
    pub conversation_kind: String,
    pub task_id: Option<String>,
    pub sender_user_id: i64,
    pub kind: String,
    pub body_format: String,
    pub body: String,
    pub created_at: DateTime<Utc>,
    pub conversation_seq: i64,
    pub client_message_id: Option<String>,
    pub reply_to_message_id: Option<String>,
    pub member_user_ids: Vec<i64>,
    pub mention_all_allowed: bool,
    pub dedup_hit: bool,
}

#[derive(Debug, Clone)]
pub struct SenderDisplay {
    pub user_id: i64,
    pub username: String,
    pub full_name: Option<String>,
    pub role: String,
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone)]
struct NormalizedSendMessage {
    user_id: i64,
    conversation_id: String,
    body: String,
    body_format: String,
    kind: String,
    client_message_id: Option<String>,
    reply_to_message_id: Option<String>,
}

fn truncate_chars(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect()
}

fn normalize_optional(
    value: Option<&str>,
    max_chars: usize,
    field: &str,
) -> Result<Option<String>, StoreError> {
    let normalized = value.unwrap_or_default().trim().to_string();
    if normalized.is_empty() {
        return Ok(None);
    }
    if normalized.chars().count() > max_chars {
        return Err(StoreError::Validation(format!("{field} is too long")));
    }
    Ok(Some(normalized))
}

fn json_string(value: &Value) -> String {
    serde_json::to_string(value).expect("serializing a JSON value cannot fail")
}

fn json_text(value: &str) -> String {
    serde_json::to_string(value).expect("serializing a string cannot fail")
}

fn normalize_location_body(body: &str) -> Result<String, StoreError> {
    let data: Value = serde_json::from_str(body)
        .map_err(|_| StoreError::Validation("Location message requires a JSON body".to_string()))?;
    let Some(object) = data.as_object() else {
        return Err(StoreError::Validation(
            "Location message requires a JSON object body".to_string(),
        ));
    };
    let latitude = object
        .get("latitude")
        .and_then(Value::as_f64)
        .filter(|_| !object.get("latitude").is_some_and(Value::is_boolean));
    let longitude = object
        .get("longitude")
        .and_then(Value::as_f64)
        .filter(|_| !object.get("longitude").is_some_and(Value::is_boolean));
    let (Some(latitude), Some(longitude)) = (latitude, longitude) else {
        return Err(StoreError::Validation(
            "Location message requires numeric latitude/longitude".to_string(),
        ));
    };
    if !(-90.0..=90.0).contains(&latitude) || !(-180.0..=180.0).contains(&longitude) {
        return Err(StoreError::Validation(
            "Location coordinates are out of range".to_string(),
        ));
    }
    let mut output = String::from("{\"latitude\":");
    output.push_str(&json_string(&Value::from(latitude)));
    output.push_str(",\"longitude\":");
    output.push_str(&json_string(&Value::from(longitude)));
    if let Some(title) = object
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        output.push_str(",\"title\":");
        output.push_str(&json_text(&truncate_chars(title, 200)));
    }
    if let Some(address) = object
        .get("address")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        output.push_str(",\"address\":");
        output.push_str(&json_text(&truncate_chars(address, 400)));
    }
    output.push('}');
    Ok(output)
}

fn normalize_contact_body(body: &str) -> Result<String, StoreError> {
    let data: Value = serde_json::from_str(body)
        .map_err(|_| StoreError::Validation("Contact message requires a JSON body".to_string()))?;
    let Some(object) = data.as_object() else {
        return Err(StoreError::Validation(
            "Contact message requires a JSON object body".to_string(),
        ));
    };
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if name.is_empty() {
        return Err(StoreError::Validation(
            "Contact message requires a non-empty name".to_string(),
        ));
    }
    let mut output = String::from("{\"name\":");
    output.push_str(&json_text(&truncate_chars(name, 200)));
    if let Some(phone) = object
        .get("phone")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        output.push_str(",\"phone\":");
        output.push_str(&json_text(&truncate_chars(phone, 80)));
    }
    if let Some(organization) = object
        .get("organization")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        output.push_str(",\"organization\":");
        output.push_str(&json_text(&truncate_chars(organization, 200)));
    }
    output.push('}');
    Ok(output)
}

fn normalize_poll_body(body: &str) -> Result<String, StoreError> {
    let data: Value = serde_json::from_str(body)
        .map_err(|_| StoreError::Validation("Poll message requires a JSON body".to_string()))?;
    let Some(object) = data.as_object() else {
        return Err(StoreError::Validation(
            "Poll message requires a JSON object body".to_string(),
        ));
    };
    let question = object
        .get("question")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if question.is_empty() {
        return Err(StoreError::Validation(
            "Poll question is required".to_string(),
        ));
    }
    let Some(raw_options) = object.get("options").and_then(Value::as_array) else {
        return Err(StoreError::Validation(
            "Poll options must be a list".to_string(),
        ));
    };
    let options = raw_options
        .iter()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| truncate_chars(value, 100))
        .collect::<Vec<_>>();
    if !(2..=10).contains(&options.len()) {
        return Err(StoreError::Validation(
            "Poll requires between 2 and 10 options".to_string(),
        ));
    }
    let mut normalized = JsonMap::new();
    normalized.insert(
        "question".to_string(),
        Value::from(truncate_chars(question, 300)),
    );
    normalized.insert(
        "options".to_string(),
        Value::Array(options.into_iter().map(Value::from).collect()),
    );
    let anonymous = match object.get("anonymous") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|number| number != 0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(value)) => !value.is_empty(),
        Some(Value::Object(value)) => !value.is_empty(),
    };
    normalized.insert("anonymous".to_string(), Value::from(anonymous));
    Ok(json_string(&Value::Object(normalized)))
}

fn normalize_send_input(input: SendMessageInput) -> Result<NormalizedSendMessage, StoreError> {
    if input.user_id <= 0 {
        return Err(StoreError::Validation("user_id is required".to_string()));
    }
    let conversation_id = input.conversation_id.trim().to_string();
    if conversation_id.is_empty() {
        return Err(StoreError::Validation(
            "conversation_id is required".to_string(),
        ));
    }
    let requested_kind = input.kind.trim().to_ascii_lowercase();
    let kind = match requested_kind.as_str() {
        "location" | "contact" | "poll" => requested_kind,
        _ => "text".to_string(),
    };
    let trimmed_body = input.body.trim().to_string();
    let (body, body_format) = match kind.as_str() {
        "location" => (normalize_location_body(&trimmed_body)?, "plain".to_string()),
        "contact" => (normalize_contact_body(&trimmed_body)?, "plain".to_string()),
        "poll" => (normalize_poll_body(&trimmed_body)?, "plain".to_string()),
        _ => {
            let normalized_format = input.body_format.trim().to_ascii_lowercase();
            (
                trimmed_body,
                if normalized_format == "markdown" {
                    "markdown"
                } else {
                    "plain"
                }
                .to_string(),
            )
        }
    };
    if body.is_empty() {
        return Err(StoreError::Validation(
            "Message body is required".to_string(),
        ));
    }
    if body.chars().count() > MESSAGE_BODY_MAX_CHARS {
        return Err(StoreError::Validation(
            "Message body is too long".to_string(),
        ));
    }
    Ok(NormalizedSendMessage {
        user_id: input.user_id,
        conversation_id,
        body,
        body_format,
        kind,
        client_message_id: normalize_optional(
            input.client_message_id.as_deref(),
            CLIENT_MESSAGE_ID_MAX_CHARS,
            "client_message_id",
        )?,
        reply_to_message_id: normalize_optional(
            input.reply_to_message_id.as_deref(),
            REPLY_MESSAGE_ID_MAX_CHARS,
            "reply_to_message_id",
        )?,
    })
}

fn utc_now_micros() -> DateTime<Utc> {
    let now = Utc::now();
    DateTime::<Utc>::from_timestamp_micros(now.timestamp_micros()).unwrap_or(now)
}

fn python_iso_utc(value: DateTime<Utc>) -> String {
    value.format("%Y-%m-%dT%H:%M:%S%.6f+00:00").to_string()
}

fn is_manager_role(role: &str) -> bool {
    matches!(
        role.trim().to_ascii_lowercase().as_str(),
        "owner" | "moderator"
    )
}

fn valid_mention_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric()
        || ('А'..='я').contains(&ch)
        || matches!(ch, 'Ё' | 'ё' | '_' | '.' | '-')
}

fn mentions_everyone(body: &str) -> bool {
    if !body.contains('@') {
        return false;
    }
    let chars = body.chars().collect::<Vec<_>>();
    for index in 0..chars.len() {
        if chars[index] != '@' {
            continue;
        }
        if index > 0
            && (chars[index - 1].is_alphanumeric() || matches!(chars[index - 1], '_' | '@'))
        {
            continue;
        }
        let handle = chars[index + 1..]
            .iter()
            .take(64)
            .take_while(|ch| valid_mention_char(**ch))
            .collect::<String>()
            .to_lowercase();
        if handle == "all" || handle == "все" {
            return true;
        }
    }
    false
}

async fn active_member_role<'e, E>(
    executor: E,
    members_table: &str,
    conversation_id: &str,
    user_id: i64,
) -> Result<Option<String>, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT member_role FROM {members_table} \
         WHERE conversation_id = $1 AND user_id = $2 AND left_at IS NULL"
    )))
    .bind(conversation_id)
    .bind(user_id as i32)
    .fetch_optional(executor)
    .await
    .map(|row| row.map(|value| value.get("member_role")))
}

async fn active_member_ids<'e, E>(
    executor: E,
    members_table: &str,
    conversation_id: &str,
) -> Result<Vec<i64>, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let mut ids = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT user_id FROM {members_table} WHERE conversation_id = $1 AND left_at IS NULL"
    )))
    .bind(conversation_id)
    .fetch_all(executor)
    .await?
    .into_iter()
    .map(|row| i64::from(row.get::<i32, _>("user_id")))
    .filter(|user_id| *user_id > 0)
    .collect::<Vec<_>>();
    ids.sort_unstable();
    ids.dedup();
    Ok(ids)
}

fn restricted_detail(until: Option<DateTime<Utc>>) -> String {
    if let Some(until) = until {
        format!(
            "Вам ограничена отправка сообщений в этой группе до {}",
            until.format("%d.%m.%Y %H:%M")
        )
    } else {
        "Вам ограничена отправка сообщений в этой группе".to_string()
    }
}

async fn enforce_not_restricted<'e, E>(
    executor: E,
    restrictions_table: &str,
    conversation_id: &str,
    user_id: i64,
) -> Result<(), StoreError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT restricted_until FROM {restrictions_table} \
         WHERE conversation_id = $1 AND user_id = $2 \
           AND (restricted_until IS NULL OR restricted_until > now())"
    )))
    .bind(conversation_id)
    .bind(user_id as i32)
    .fetch_optional(executor)
    .await?;
    let Some(row) = row else {
        return Ok(());
    };
    let until: Option<DateTime<Utc>> = row.get("restricted_until");
    Err(StoreError::WriteForbidden(restricted_detail(until)))
}

fn normalize_posting_policy(value: Option<String>) -> String {
    let normalized = value
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if normalized == "managers" || normalized == "closed" {
        normalized
    } else {
        "all".to_string()
    }
}

async fn posting_policy<'e, E>(
    executor: E,
    settings_table: &str,
    conversation_id: &str,
) -> Result<String, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let value = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT posting_policy FROM {settings_table} WHERE conversation_id = $1"
    )))
    .bind(conversation_id)
    .fetch_optional(executor)
    .await?
    .map(|row| row.get::<String, _>("posting_policy"));
    Ok(normalize_posting_policy(value))
}

fn enforce_posting_policy(policy: &str, role: &str) -> Result<(), StoreError> {
    if policy == "closed" {
        return Err(StoreError::WriteForbidden(
            "Группа закрыта: писать в неё нельзя".to_string(),
        ));
    }
    if policy == "managers" && !is_manager_role(role) {
        return Err(StoreError::WriteForbidden(
            "В этой группе писать могут только владелец и модераторы".to_string(),
        ));
    }
    Ok(())
}

fn sent_message_from_row(
    row: &sqlx::postgres::PgRow,
    conversation_kind: &str,
    task_id: Option<String>,
    member_user_ids: Vec<i64>,
    mention_all_allowed: bool,
    dedup_hit: bool,
) -> SentMessage {
    SentMessage {
        message_id: row.get("id"),
        conversation_id: row.get("conversation_id"),
        conversation_kind: conversation_kind.to_string(),
        task_id,
        sender_user_id: i64::from(row.get::<i32, _>("sender_user_id")),
        kind: row.get("kind"),
        body_format: row.get("body_format"),
        body: row.get("body"),
        created_at: row.get("created_at"),
        conversation_seq: row.get("conversation_seq"),
        client_message_id: row.get("client_message_id"),
        reply_to_message_id: row.get("reply_to_message_id"),
        member_user_ids,
        mention_all_allowed,
        dedup_hit,
    }
}

fn is_client_dedupe_violation(error: &sqlx::Error) -> bool {
    let sqlx::Error::Database(database_error) = error else {
        return false;
    };
    database_error.code().as_deref() == Some("23505")
        && database_error.table() == Some("chat_messages")
        && database_error
            .constraint()
            .is_some_and(|constraint| constraint.contains("client_message"))
}

impl ChatStore {
    pub async fn send_message(&self, input: SendMessageInput) -> Result<SentMessage, StoreError> {
        let normalized = normalize_send_input(input)?;
        for attempt in 0..DEDUPE_RACE_ATTEMPTS {
            match self.send_message_once(&normalized).await {
                Err(StoreError::Sqlx(error)) if is_client_dedupe_violation(&error) => {
                    if attempt + 1 == DEDUPE_RACE_ATTEMPTS {
                        return Err(StoreError::DuplicateResolutionFailed);
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                }
                result => return result,
            }
        }
        Err(StoreError::DuplicateResolutionFailed)
    }

    async fn send_message_once(
        &self,
        input: &NormalizedSendMessage,
    ) -> Result<SentMessage, StoreError> {
        let conversations = self.schema.qualified_table("chat_conversations");
        let members = self.schema.qualified_table("chat_members");
        let messages = self.schema.qualified_table("chat_messages");
        let restrictions = self.schema.qualified_table("chat_group_restrictions");
        let settings = self.schema.qualified_table("chat_group_settings");
        let limits = self.schema.qualified_table("chat_group_limits");
        let outbox = self.schema.qualified_table("chat_event_outbox");
        let mut tx = self.pool.begin().await?;

        let conversation = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT id, kind, task_id, is_archived FROM {conversations} WHERE id = $1"
        )))
        .bind(&input.conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(conversation) = conversation else {
            return Err(StoreError::ConversationNotFound);
        };
        if conversation.get::<bool, _>("is_archived") {
            return Err(StoreError::ConversationNotFound);
        }
        let conversation_kind: String = conversation.get("kind");
        let conversation_task_id: Option<String> = conversation.get("task_id");
        if conversation_kind == "ai" {
            return Err(StoreError::WriteForbidden(
                "AI conversation writes are not enabled in the Rust write path".to_string(),
            ));
        }

        let Some(pre_role) =
            active_member_role(&mut *tx, &members, &input.conversation_id, input.user_id).await?
        else {
            return Err(StoreError::ConversationAccessDenied);
        };
        if conversation_kind == "group" {
            enforce_not_restricted(
                &mut *tx,
                &restrictions,
                &input.conversation_id,
                input.user_id,
            )
            .await?;
            let policy = posting_policy(&mut *tx, &settings, &input.conversation_id).await?;
            enforce_posting_policy(&policy, &pre_role)?;
            let slow_seconds = sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT slow_mode_seconds FROM {limits} WHERE conversation_id = $1"
            )))
            .bind(&input.conversation_id)
            .fetch_optional(&mut *tx)
            .await?
            .map(|row| row.get::<i32, _>("slow_mode_seconds"))
            .unwrap_or(0);
            if slow_seconds > 0 && !is_manager_role(&pre_role) {
                let threshold = utc_now_micros() - TimeDelta::seconds(i64::from(slow_seconds));
                let last_sent = sqlx::query(sqlx::AssertSqlSafe(format!(
                    "SELECT max(created_at) AS last_sent FROM {messages} \
                     WHERE conversation_id = $1 AND sender_user_id = $2 \
                       AND kind <> 'system' AND created_at >= $3"
                )))
                .bind(&input.conversation_id)
                .bind(input.user_id as i32)
                .bind(threshold)
                .fetch_one(&mut *tx)
                .await?
                .get::<Option<DateTime<Utc>>, _>("last_sent");
                if let Some(last_sent) = last_sent {
                    let elapsed = (utc_now_micros() - last_sent).num_seconds().max(0);
                    let remaining = i64::from(slow_seconds) - elapsed;
                    if remaining > 0 {
                        return Err(StoreError::SlowMode {
                            retry_after_seconds: remaining.max(1),
                        });
                    }
                }
            }
        }

        if let Some(reply_id) = input.reply_to_message_id.as_deref() {
            let reply = sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT conversation_id FROM {messages} WHERE id = $1"
            )))
            .bind(reply_id)
            .fetch_optional(&mut *tx)
            .await?;
            if reply
                .map(|row| row.get::<String, _>("conversation_id"))
                .as_deref()
                != Some(input.conversation_id.as_str())
            {
                return Err(StoreError::QuotedMessageNotFound);
            }
        }

        if let Some(client_message_id) = input.client_message_id.as_deref() {
            let existing = sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT id, conversation_id, sender_user_id, kind, body_format, body, created_at, \
                        conversation_seq, client_message_id, reply_to_message_id \
                 FROM {messages} \
                 WHERE conversation_id = $1 AND sender_user_id = $2 AND client_message_id = $3"
            )))
            .bind(&input.conversation_id)
            .bind(input.user_id as i32)
            .bind(client_message_id)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(existing) = existing {
                let member_user_ids =
                    active_member_ids(&mut *tx, &members, &input.conversation_id).await?;
                let sent = sent_message_from_row(
                    &existing,
                    &conversation_kind,
                    conversation_task_id.clone(),
                    member_user_ids,
                    conversation_kind == "group"
                        && mentions_everyone(&input.body)
                        && is_manager_role(&pre_role),
                    true,
                );
                tx.commit().await?;
                return Ok(sent);
            }
        }

        let now = utc_now_micros();
        let message_id = Uuid::new_v4().to_string();
        let sequence_row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE {conversations} \
             SET last_message_seq = {conversations}.last_message_seq + $1, \
                 last_message_id = $2, last_message_at = $3, updated_at = $3 \
             WHERE id = $4 AND is_archived = false \
             RETURNING last_message_seq"
        )))
        .bind(1_i64)
        .bind(&message_id)
        .bind(now)
        .bind(&input.conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(sequence_row) = sequence_row else {
            return Err(StoreError::ConversationNotFound);
        };
        let conversation_seq = sequence_row.get::<i64, _>("last_message_seq");

        let access_row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT \
                (SELECT member_role FROM {members} WHERE conversation_id=$1 AND user_id=$2 AND left_at IS NULL) role, \
                EXISTS(SELECT 1 FROM {restrictions} WHERE conversation_id=$1 AND user_id=$2 AND (restricted_until IS NULL OR restricted_until>now())) restricted, \
                (SELECT restricted_until FROM {restrictions} WHERE conversation_id=$1 AND user_id=$2 AND (restricted_until IS NULL OR restricted_until>now())) until, \
                (SELECT posting_policy FROM {settings} WHERE conversation_id=$1) policy, \
                ARRAY(SELECT user_id FROM {members} WHERE conversation_id=$1 AND left_at IS NULL AND user_id>0 ORDER BY user_id) ids"
        )))
        .bind(&input.conversation_id)
        .bind(input.user_id as i32)
        .fetch_one(&mut *tx)
        .await?;
        let Some(post_role) = access_row.get::<Option<String>, _>("role") else {
            return Err(StoreError::ConversationAccessDenied);
        };
        if conversation_kind == "group" {
            if access_row.get::<bool, _>("restricted") {
                return Err(StoreError::WriteForbidden(restricted_detail(
                    access_row.get::<Option<DateTime<Utc>>, _>("until"),
                )));
            }
            let policy = normalize_posting_policy(access_row.get::<Option<String>, _>("policy"));
            enforce_posting_policy(&policy, &post_role)?;
        }
        let mut member_user_ids = access_row
            .get::<Vec<i32>, _>("ids")
            .into_iter()
            .map(i64::from)
            .filter(|user_id| *user_id > 0)
            .collect::<Vec<_>>();
        member_user_ids.dedup();
        let mention_all_allowed = conversation_kind == "group"
            && mentions_everyone(&input.body)
            && is_manager_role(&post_role);

        sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO {messages} (\
                id, conversation_id, sender_user_id, kind, body_format, body, \
                conversation_seq, client_message_id, reply_to_message_id, \
                forward_from_message_id, task_id, task_preview_json, created_at, edited_at, \
                is_deleted, deleted_at, deleted_by_user_id, deleted_reason\
             ) VALUES (\
                $1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,NULL,NULL,$10,NULL,false,NULL,NULL,NULL\
             )"
        )))
        .bind(&message_id)
        .bind(&input.conversation_id)
        .bind(input.user_id as i32)
        .bind(&input.kind)
        .bind(&input.body_format)
        .bind(&input.body)
        .bind(conversation_seq)
        .bind(input.client_message_id.as_deref())
        .bind(input.reply_to_message_id.as_deref())
        .bind(now)
        .execute(&mut *tx)
        .await?;

        let mut payload = JsonMap::new();
        payload.insert("sender_user_id".to_string(), Value::from(input.user_id));
        payload.insert(
            "member_user_ids".to_string(),
            Value::Array(member_user_ids.iter().copied().map(Value::from).collect()),
        );
        payload.insert(
            "conversation_seq".to_string(),
            Value::from(conversation_seq),
        );
        payload.insert("seen_at".to_string(), Value::from(python_iso_utc(now)));
        payload.insert("mentioned_user_ids".to_string(), Value::Array(Vec::new()));
        if input.body.contains('@') {
            payload.insert("mention_body".to_string(), Value::from(input.body.clone()));
            payload.insert(
                "mention_all_allowed".to_string(),
                Value::from(mention_all_allowed),
            );
        }
        if self.group_push_preferences.is_some() && conversation_kind == "group" && input.kind == "text" {
            let body = input.body.trim();
            let preview = if body.chars().count() > 160 {
                format!("{}...", body.chars().take(157).collect::<String>().trim_end())
            } else {
                body.to_owned()
            };
            payload.insert("lab_group_push_preview".into(), Value::String(preview));
        }
        if self.lab_python_relay && conversation_kind == "group" && input.kind == "text" {
            payload.insert("lab_inbox_ref_v1".into(), Value::Bool(true));
        }
        let payload_json = json_string(&Value::Object(payload));
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO {outbox} (\
                event_type, target_scope, target_user_id, conversation_id, message_id, payload_json, \
                dedupe_key, status, attempt_count, next_attempt_at, last_error, created_at, updated_at\
             ) VALUES (\
                'chat.message.delivery_state','system',$1,$2,$3,$4,$5,'queued',0,$6,NULL,$6,$6\
             )"
        )))
        .bind(input.user_id as i32)
        .bind(&input.conversation_id)
        .bind(&message_id)
        .bind(payload_json)
        .bind(format!("delivery_state:{message_id}"))
        .bind(now)
        .execute(&mut *tx)
        .await?;

        if self.lab_python_relay && conversation_kind == "group" && input.kind == "text" {
            let relay = self.schema.qualified_table("chat_realtime_events");
            let recipients = member_user_ids
                .iter()
                .copied()
                .filter(|user_id| *user_id != input.user_id)
                .collect::<Vec<_>>();
            let reference = serde_json::json!({
                "origin_node_id": "rust-lab-writer",
                "distribution": "hubit_group_ref_v1",
                "event_type": "chat.message.created",
                "conversation_id": input.conversation_id.as_str(),
                "target_user_ids": [],
                "payload": {
                    "message_id": message_id.as_str(),
                    "sender_user_id": input.user_id,
                    "members": recipients,
                    "mention_all_allowed": mention_all_allowed,
                },
            })
            .to_string();
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "LOCK TABLE {relay} IN SHARE ROW EXCLUSIVE MODE"
            )))
            .execute(&mut *tx)
            .await?;
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "INSERT INTO {relay} (origin_node_id,payload_json,expires_at) \
                 VALUES ('rust-lab-writer',$1,now()+interval '1 hour')"
            )))
            .bind(reference)
            .execute(&mut *tx)
            .await?;
            sqlx::query("SELECT pg_notify('itinvent_chat_events','{}')")
                .execute(&mut *tx)
                .await?;
        }

        tx.commit().await?;
        Ok(SentMessage {
            message_id,
            conversation_id: input.conversation_id.clone(),
            conversation_kind,
            task_id: conversation_task_id,
            sender_user_id: input.user_id,
            kind: input.kind.clone(),
            body_format: input.body_format.clone(),
            body: input.body.clone(),
            created_at: now,
            conversation_seq,
            client_message_id: input.client_message_id.clone(),
            reply_to_message_id: input.reply_to_message_id.clone(),
            member_user_ids,
            mention_all_allowed,
            dedup_hit: false,
        })
    }

    pub async fn load_sender_display(
        &self,
        user_id: i64,
    ) -> Result<Option<SenderDisplay>, StoreError> {
        let row = sqlx::query(
            "SELECT id, username, full_name, role, avatar_url FROM app.users WHERE id = $1",
        )
        .bind(user_id as i32)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|row| SenderDisplay {
            user_id: i64::from(row.get::<i32, _>("id")),
            username: row.get("username"),
            full_name: row.get("full_name"),
            role: row.get("role"),
            avatar_url: row.get("avatar_url"),
        }))
    }
}
