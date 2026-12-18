use sqlx::Row;

use crate::{ChatStore, StoreError, ThreadHistoryPage, ThreadMessage};

const MESSAGE_BODY_MAX_CHARS: usize = 12_000;

#[derive(Debug, Clone)]
pub struct EditMessageInput {
    pub user_id: i64,
    pub conversation_id: String,
    pub message_id: String,
    pub body: String,
    pub body_format: String,
}

#[derive(Debug, Clone)]
pub struct EditedMessage {
    pub message_id: String,
    pub conversation_id: String,
    pub conversation_kind: String,
    pub task_id: Option<String>,
    pub sender_user_id: i64,
    pub member_user_ids: Vec<i64>,
    pub response_page: ThreadHistoryPage,
    pub response_message: ThreadMessage,
}

fn normalize_body_format(value: &str) -> String {
    let normalized = value.trim().to_ascii_lowercase();
    if normalized == "markdown" {
        "markdown".to_string()
    } else {
        "plain".to_string()
    }
}

impl ChatStore {
    pub async fn edit_message(&self, input: EditMessageInput) -> Result<EditedMessage, StoreError> {
        let conversation_id = input.conversation_id.trim().to_string();
        let message_id = input.message_id.trim().to_string();
        let body = input.body.trim().to_string();
        let body_format = normalize_body_format(&input.body_format);
        if message_id.is_empty() {
            return Err(StoreError::Validation("message_id is required".to_string()));
        }
        if body.is_empty() {
            return Err(StoreError::Validation(
                "Message body is required".to_string(),
            ));
        }
        if body.chars().count() > MESSAGE_BODY_MAX_CHARS {
            return Err(StoreError::Validation("validation_error".to_string()));
        }

        let conversations = self.schema.qualified_table("chat_conversations");
        let members_table = self.schema.qualified_table("chat_members");
        let messages_table = self.schema.qualified_table("chat_messages");
        let mut tx = self.pool.begin().await?;

        let conversation_row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT id, kind, task_id, is_archived FROM {conversations} WHERE id = $1 FOR UPDATE"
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
        let task_id: Option<String> = conversation_row.get("task_id");

        let membership_exists: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT EXISTS(SELECT 1 FROM {members_table} \
             WHERE conversation_id = $1 AND user_id = $2 AND left_at IS NULL)"
        )))
        .bind(&conversation_id)
        .bind(input.user_id)
        .fetch_one(&mut *tx)
        .await?;
        if !membership_exists {
            return Err(StoreError::ConversationAccessDenied);
        }
        if conversation_kind.trim() == "ai" {
            return Err(StoreError::WriteForbidden(
                "AI conversation edit is not implemented in the Rust write gate".to_string(),
            ));
        }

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
        let kind = message_row
            .get::<String, _>("kind")
            .trim()
            .to_ascii_lowercase();
        let kind = if kind.is_empty() {
            "text".to_string()
        } else {
            kind
        };
        if kind != "text" {
            return Err(StoreError::Validation(
                "Only text messages can be edited".to_string(),
            ));
        }
        if message_row.get::<bool, _>("is_deleted") {
            return Err(StoreError::Validation(
                "Deleted messages cannot be edited".to_string(),
            ));
        }
        if i64::from(message_row.get::<i32, _>("sender_user_id")) != input.user_id {
            return Err(StoreError::WriteForbidden(
                "Message edit access denied".to_string(),
            ));
        }

        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE {messages_table} SET body = $1, body_format = $2, edited_at = now() WHERE id = $3"
        )))
        .bind(&body)
        .bind(&body_format)
        .bind(&message_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE {conversations} SET updated_at = now() WHERE id = $1"
        )))
        .bind(&conversation_id)
        .execute(&mut *tx)
        .await?;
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

        Ok(EditedMessage {
            message_id,
            conversation_id,
            conversation_kind,
            task_id: task_id
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            sender_user_id: input.user_id,
            member_user_ids,
            response_page,
            response_message,
        })
    }
}
