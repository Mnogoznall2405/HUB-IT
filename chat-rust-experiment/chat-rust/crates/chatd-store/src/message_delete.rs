use chrono::{DateTime, Utc};
use sqlx::Row;
use uuid::Uuid;

use crate::{ChatStore, SentMessage, StoreError, ThreadHistoryPage, ThreadMessage};

#[derive(Debug, Clone)]
pub struct DeleteMessageInput {
    pub user_id: i64,
    pub conversation_id: String,
    pub message_id: String,
}

#[derive(Debug, Clone)]
pub struct DeletedMessage {
    pub message_id: String,
    pub conversation_id: String,
    pub conversation_kind: String,
    pub task_id: Option<String>,
    pub sender_user_id: i64,
    pub actor_user_id: i64,
    pub member_user_ids: Vec<i64>,
    pub first_transition: bool,
    pub system_message: Option<SentMessage>,
    pub response_page: ThreadHistoryPage,
    pub response_message: ThreadMessage,
}

fn usable_chat_username(value: Option<String>) -> Option<String> {
    let value = value?.trim().to_string();
    let lowercase = value.to_ascii_lowercase();
    if value.is_empty()
        || lowercase.strip_prefix("user-").is_some_and(|suffix| {
            !suffix.is_empty() && suffix.chars().all(|ch| ch.is_ascii_digit())
        })
    {
        None
    } else {
        Some(value)
    }
}

fn display_user_name(full_name: Option<String>, username: Option<String>) -> String {
    full_name
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| usable_chat_username(username))
        .unwrap_or_else(|| "Участник".to_string())
}

impl ChatStore {
    pub async fn delete_message(
        &self,
        input: DeleteMessageInput,
    ) -> Result<DeletedMessage, StoreError> {
        let conversation_id = input.conversation_id.trim().to_string();
        let message_id = input.message_id.trim().to_string();
        if message_id.is_empty() {
            return Err(StoreError::Validation("message_id is required".to_string()));
        }

        let conversations = self.schema.qualified_table("chat_conversations");
        let members_table = self.schema.qualified_table("chat_members");
        let messages_table = self.schema.qualified_table("chat_messages");
        let states_table = self.schema.qualified_table("chat_conversation_user_state");
        let mentions_table = self.schema.qualified_table("chat_message_mentions");
        let pins_table = self.schema.qualified_table("chat_message_pins");
        let mut tx = self.pool.begin().await?;

        let conversation_row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT id, kind, task_id, is_archived, pinned_message_id \
             FROM {conversations} WHERE id = $1 FOR UPDATE"
        )))
        .bind(&conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(conversation_row) = conversation_row else {
            return Err(StoreError::ConversationNotFound);
        };
        if conversation_row.get::<bool, _>("is_archived") {
            return Err(StoreError::ConversationNotFound);
        }
        let conversation_kind: String = conversation_row.get("kind");
        let conversation_kind = if conversation_kind.trim().is_empty() {
            "direct".to_string()
        } else {
            conversation_kind.trim().to_string()
        };
        let task_id: Option<String> = conversation_row.get("task_id");
        let legacy_pinned_message_id: Option<String> = conversation_row.get("pinned_message_id");

        let member_role = sqlx::query_scalar::<_, Option<String>>(sqlx::AssertSqlSafe(format!(
            "SELECT member_role FROM {members_table} \
             WHERE conversation_id = $1 AND user_id = $2 AND left_at IS NULL"
        )))
        .bind(&conversation_id)
        .bind(input.user_id as i32)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(member_role) = member_role else {
            return Err(StoreError::ConversationAccessDenied);
        };
        let member_role = member_role.unwrap_or_default().trim().to_ascii_lowercase();
        let member_role = if matches!(member_role.as_str(), "owner" | "moderator") {
            member_role
        } else {
            "member".to_string()
        };

        let message_row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT id, conversation_id, sender_user_id, kind, is_deleted \
             FROM {messages_table} WHERE id = $1 FOR UPDATE"
        )))
        .bind(&message_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(message_row) = message_row else {
            return Err(StoreError::MessageNotFound);
        };
        if message_row.get::<String, _>("conversation_id") != conversation_id {
            return Err(StoreError::MessageNotFound);
        }
        let message_kind = message_row
            .get::<String, _>("kind")
            .trim()
            .to_ascii_lowercase();
        if message_kind == "system" {
            return Err(StoreError::Validation(
                "System messages cannot be deleted".to_string(),
            ));
        }
        let message_sender_user_id = i64::from(message_row.get::<i32, _>("sender_user_id"));
        let is_own_message = message_sender_user_id == input.user_id;
        let delete_allowed = is_own_message
            || (conversation_kind == "group"
                && matches!(member_role.as_str(), "owner" | "moderator"));
        if !delete_allowed {
            return Err(StoreError::WriteForbidden(
                "Message delete access denied".to_string(),
            ));
        }

        let member_user_ids = sqlx::query_scalar::<_, i32>(sqlx::AssertSqlSafe(format!(
            "SELECT user_id FROM {members_table} \
             WHERE conversation_id = $1 AND left_at IS NULL AND user_id > 0 ORDER BY user_id"
        )))
        .bind(&conversation_id)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(i64::from)
        .collect::<Vec<_>>();

        let already_deleted = message_row.get::<bool, _>("is_deleted");
        let mut system_message = None;
        if !already_deleted {
            let now: DateTime<Utc> = Utc::now();
            let deleted_reason = if is_own_message { "self" } else { "moderated" };
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "UPDATE {messages_table} \
                 SET is_deleted = true, deleted_at = $1, deleted_by_user_id = $2, deleted_reason = $3 \
                 WHERE id = $4"
            )))
            .bind(now)
            .bind(input.user_id as i32)
            .bind(deleted_reason)
            .bind(&message_id)
            .execute(&mut *tx)
            .await?;

            let pins_table_available: bool =
                sqlx::query_scalar("SELECT to_regclass($1) IS NOT NULL")
                    .bind(&pins_table)
                    .fetch_one(&mut *tx)
                    .await?;
            let conversation_has_pinned_by: bool = sqlx::query_scalar(
                "SELECT EXISTS(\
                    SELECT 1 FROM information_schema.columns \
                    WHERE table_schema = $1 AND table_name = 'chat_conversations' \
                      AND column_name = 'pinned_by_user_id'\
                 )",
            )
            .bind(self.schema.as_str())
            .fetch_one(&mut *tx)
            .await?;
            let legacy_pin_id = legacy_pinned_message_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            if pins_table_available {
                let deleted_pins = sqlx::query(sqlx::AssertSqlSafe(format!(
                    "DELETE FROM {pins_table} WHERE conversation_id = $1 AND message_id = $2"
                )))
                .bind(&conversation_id)
                .bind(&message_id)
                .execute(&mut *tx)
                .await?
                .rows_affected();
                let legacy_matches = legacy_pin_id == Some(message_id.as_str());
                if deleted_pins > 0 || legacy_matches {
                    let mut mirror_pin: Option<(String, Option<i32>)> = None;
                    if let Some(legacy_id) = legacy_pin_id {
                        let legacy_live: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                            "SELECT EXISTS(\
                                SELECT 1 FROM {messages_table} \
                                WHERE id = $1 AND conversation_id = $2 AND is_deleted = false\
                             )"
                        )))
                        .bind(legacy_id)
                        .bind(&conversation_id)
                        .fetch_one(&mut *tx)
                        .await?;
                        if legacy_live {
                            let legacy_has_pin_row: bool =
                                sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                                    "SELECT EXISTS(\
                                    SELECT 1 FROM {pins_table} \
                                    WHERE conversation_id = $1 AND message_id = $2\
                                 )"
                                )))
                                .bind(&conversation_id)
                                .bind(legacy_id)
                                .fetch_one(&mut *tx)
                                .await?;
                            if !legacy_has_pin_row {
                                mirror_pin = Some((legacy_id.to_string(), None));
                            }
                        }
                    }
                    if mirror_pin.is_none() {
                        mirror_pin = sqlx::query(sqlx::AssertSqlSafe(format!(
                            "SELECT p.message_id, p.pinned_by_user_id \
                             FROM {pins_table} p \
                             JOIN {messages_table} m ON m.id = p.message_id \
                             WHERE p.conversation_id = $1 AND m.conversation_id = $1 AND m.is_deleted = false \
                             ORDER BY p.pinned_at DESC, p.message_id DESC LIMIT 1"
                        )))
                        .bind(&conversation_id)
                        .fetch_optional(&mut *tx)
                        .await?
                        .map(|pin| (pin.get("message_id"), pin.get("pinned_by_user_id")));
                    }
                    if let Some((pinned_message_id, pinned_by_user_id)) = mirror_pin {
                        if conversation_has_pinned_by {
                            sqlx::query(sqlx::AssertSqlSafe(format!(
                                "UPDATE {conversations} \
                                 SET pinned_message_id = $1, pinned_at = $2, pinned_by_user_id = $3 \
                                 WHERE id = $4"
                            )))
                            .bind(&pinned_message_id)
                            .bind(now)
                            .bind(pinned_by_user_id)
                            .bind(&conversation_id)
                            .execute(&mut *tx)
                            .await?;
                        } else {
                            sqlx::query(sqlx::AssertSqlSafe(format!(
                                "UPDATE {conversations} \
                                 SET pinned_message_id = $1, pinned_at = $2 \
                                 WHERE id = $3"
                            )))
                            .bind(&pinned_message_id)
                            .bind(now)
                            .bind(&conversation_id)
                            .execute(&mut *tx)
                            .await?;
                        }
                    } else if conversation_has_pinned_by {
                        sqlx::query(sqlx::AssertSqlSafe(format!(
                            "UPDATE {conversations} \
                             SET pinned_message_id = NULL, pinned_at = NULL, pinned_by_user_id = NULL \
                             WHERE id = $1"
                        )))
                        .bind(&conversation_id)
                        .execute(&mut *tx)
                        .await?;
                    } else {
                        sqlx::query(sqlx::AssertSqlSafe(format!(
                            "UPDATE {conversations} \
                             SET pinned_message_id = NULL, pinned_at = NULL WHERE id = $1"
                        )))
                        .bind(&conversation_id)
                        .execute(&mut *tx)
                        .await?;
                    }
                }
            } else if legacy_pin_id == Some(message_id.as_str()) {
                if conversation_has_pinned_by {
                    sqlx::query(sqlx::AssertSqlSafe(format!(
                        "UPDATE {conversations} \
                         SET pinned_message_id = NULL, pinned_at = NULL, pinned_by_user_id = NULL \
                         WHERE id = $1"
                    )))
                    .bind(&conversation_id)
                    .execute(&mut *tx)
                    .await?;
                } else {
                    sqlx::query(sqlx::AssertSqlSafe(format!(
                        "UPDATE {conversations} \
                         SET pinned_message_id = NULL, pinned_at = NULL WHERE id = $1"
                    )))
                    .bind(&conversation_id)
                    .execute(&mut *tx)
                    .await?;
                }
            }

            let mentioned_user_ids = sqlx::query_scalar::<_, i32>(sqlx::AssertSqlSafe(format!(
                "SELECT user_id FROM {mentions_table} WHERE message_id = $1 AND user_id > 0"
            )))
            .bind(&message_id)
            .fetch_all(&mut *tx)
            .await?;
            if !mentioned_user_ids.is_empty() {
                sqlx::query(sqlx::AssertSqlSafe(format!(
                    "UPDATE {states_table} s \
                     SET unread_mention_count = (\
                        SELECT count(*)::integer FROM {mentions_table} mm \
                        JOIN {messages_table} m ON m.id = mm.message_id \
                        WHERE mm.conversation_id = s.conversation_id AND mm.user_id = s.user_id \
                          AND m.conversation_seq > COALESCE(s.last_read_seq,0) AND m.is_deleted = false\
                     ), updated_at = $3 \
                     WHERE s.conversation_id = $1 AND s.user_id = ANY($2)"
                )))
                .bind(&conversation_id)
                .bind(&mentioned_user_ids)
                .bind(now)
                .execute(&mut *tx)
                .await?;
            }

            if conversation_kind == "group" {
                let actor_row =
                    sqlx::query("SELECT username, full_name FROM app.users WHERE id = $1")
                        .bind(input.user_id as i32)
                        .fetch_optional(&mut *tx)
                        .await?;
                let actor_name = actor_row
                    .map(|row| display_user_name(row.get("full_name"), row.get("username")))
                    .unwrap_or_else(|| "Участник".to_string());
                let system_body = format!("{actor_name} удалил(а) сообщение");
                let system_message_id = Uuid::new_v4().to_string();
                let sequence_row = sqlx::query(sqlx::AssertSqlSafe(format!(
                    "UPDATE {conversations} \
                     SET last_message_seq = {conversations}.last_message_seq + 1, \
                         last_message_id = $1, last_message_at = $2, updated_at = $2 \
                     WHERE id = $3 RETURNING last_message_seq"
                )))
                .bind(&system_message_id)
                .bind(now)
                .bind(&conversation_id)
                .fetch_one(&mut *tx)
                .await?;
                let conversation_seq = sequence_row.get::<i64, _>("last_message_seq");
                sqlx::query(sqlx::AssertSqlSafe(format!(
                    "INSERT INTO {messages_table} (\
                        id, conversation_id, sender_user_id, kind, body_format, body, \
                        conversation_seq, client_message_id, reply_to_message_id, \
                        forward_from_message_id, task_id, task_preview_json, created_at, edited_at, \
                        is_deleted, deleted_at, deleted_by_user_id, deleted_reason\
                     ) VALUES (\
                        $1,$2,$3,'system','plain',$4,$5,NULL,NULL,NULL,NULL,NULL,$6,NULL,false,NULL,NULL,NULL\
                     )"
                )))
                .bind(&system_message_id)
                .bind(&conversation_id)
                .bind(input.user_id as i32)
                .bind(&system_body)
                .bind(conversation_seq)
                .bind(now)
                .execute(&mut *tx)
                .await?;

                sqlx::query(sqlx::AssertSqlSafe(format!(
                    "INSERT INTO {states_table} (\
                        conversation_id,user_id,last_read_message_id,last_read_seq,last_read_at,\
                        unread_count,unread_mention_count,is_pinned,is_muted,muted_until,is_archived,opened_at,updated_at\
                     ) VALUES ($1,$2,$3,$4,$5,0,0,false,false,NULL,false,$5,$5) \
                     ON CONFLICT (conversation_id,user_id) DO UPDATE SET \
                        last_read_message_id = EXCLUDED.last_read_message_id, \
                        last_read_seq = EXCLUDED.last_read_seq, \
                        last_read_at = EXCLUDED.last_read_at, \
                        unread_count = 0, unread_mention_count = 0, \
                        opened_at = EXCLUDED.opened_at, updated_at = EXCLUDED.updated_at"
                )))
                .bind(&conversation_id)
                .bind(input.user_id as i32)
                .bind(&system_message_id)
                .bind(conversation_seq)
                .bind(now)
                .execute(&mut *tx)
                .await?;

                let mut recipient_user_ids = member_user_ids
                    .iter()
                    .copied()
                    .filter(|user_id| *user_id != input.user_id && *user_id > 0)
                    .map(|user_id| user_id as i32)
                    .collect::<Vec<_>>();
                recipient_user_ids.sort_unstable();
                recipient_user_ids.dedup();
                if !recipient_user_ids.is_empty() {
                    sqlx::query(sqlx::AssertSqlSafe(format!(
                        "INSERT INTO {states_table} (\
                            conversation_id,user_id,last_read_message_id,last_read_seq,last_read_at,\
                            unread_count,unread_mention_count,is_pinned,is_muted,muted_until,is_archived,opened_at,updated_at\
                         ) \
                         SELECT $1, recipient_id, NULL, 0, NULL, 1, 0, false, false, NULL, false, NULL, $3 \
                         FROM unnest($2::integer[]) AS recipient_id \
                         ON CONFLICT (conversation_id,user_id) DO UPDATE SET \
                            unread_count = COALESCE({states_table}.unread_count,0) + 1, \
                            updated_at = EXCLUDED.updated_at"
                    )))
                    .bind(&conversation_id)
                    .bind(&recipient_user_ids)
                    .bind(now)
                    .execute(&mut *tx)
                    .await?;
                }

                system_message = Some(SentMessage {
                    message_id: system_message_id,
                    conversation_id: conversation_id.clone(),
                    conversation_kind: conversation_kind.clone(),
                    task_id: task_id
                        .clone()
                        .map(|value| value.trim().to_string())
                        .filter(|value| !value.is_empty()),
                    sender_user_id: input.user_id,
                    kind: "system".to_string(),
                    body_format: "plain".to_string(),
                    body: system_body,
                    created_at: now,
                    conversation_seq,
                    client_message_id: None,
                    reply_to_message_id: None,
                    member_user_ids: member_user_ids.clone(),
                    mention_all_allowed: false,
                    dedup_hit: false,
                });
            }
        }

        let response_page = self
            .load_message_response_page_on_conn(
                &mut tx,
                input.user_id,
                &conversation_id,
                conversation_kind.clone(),
                &message_id,
            )
            .await?;
        let response_message = response_page
            .items
            .iter()
            .find(|message| message.id == message_id)
            .cloned()
            .ok_or(StoreError::MessageNotFound)?;
        tx.commit().await?;
        Ok(DeletedMessage {
            message_id,
            conversation_id,
            conversation_kind,
            task_id: task_id
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            sender_user_id: message_sender_user_id,
            actor_user_id: input.user_id,
            member_user_ids,
            first_transition: !already_deleted,
            system_message,
            response_page,
            response_message,
        })
    }
}
