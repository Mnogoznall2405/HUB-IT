use serde_json::Value;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::{PgConnection, Row};

use crate::{ChatStore, StoreError};

fn python_false_like(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Bool(value) => !*value,
        Value::Number(value) => value.as_f64().is_some_and(|value| value == 0.0),
        Value::String(value) => value.is_empty(),
        Value::Array(value) => value.is_empty(),
        Value::Object(value) => value.is_empty(),
    }
}

impl ChatStore {
    pub async fn with_group_push_preferences(
        mut self,
        file: &std::path::Path,
    ) -> Result<Self, StoreError> {
        let options = SqliteConnectOptions::new()
            .filename(file)
            .read_only(true)
            .create_if_missing(false);
        let pool = SqlitePoolOptions::new()
            .max_connections(2)
            .connect_with(options)
            .await?;
        sqlx::query(
            "SELECT count(*) FROM local_records WHERE file_name='notification_preferences.json'",
        )
        .fetch_one(&pool)
        .await?;
        self.group_push_preferences = Some(pool);
        Ok(self)
    }

    pub(crate) async fn group_push_opt_outs(&self) -> Result<Vec<i32>, StoreError> {
        let Some(pool) = self.group_push_preferences.as_ref() else {
            return Err(StoreError::SchemaContractMissing(
                "group push preferences store is not configured".to_string(),
            ));
        };
        let rows = sqlx::query(
            "SELECT entry_key,payload_json FROM local_records WHERE file_name='notification_preferences.json' AND entry_key IS NOT NULL ORDER BY id",
        )
        .fetch_all(pool)
        .await?;
        let mut disabled = Vec::new();
        for row in rows {
            let entry_key = row.get::<String, _>("entry_key");
            if entry_key.is_empty() || !entry_key.bytes().all(|value| value.is_ascii_digit()) {
                continue;
            }
            let Ok(user_id) = entry_key.parse::<i32>() else {
                continue;
            };
            if user_id <= 0 {
                continue;
            }
            let payload_json = row.get::<String, _>("payload_json");
            let payload = serde_json::from_str::<Value>(&payload_json).map_err(|error| {
                StoreError::Validation(format!(
                    "malformed notification preferences JSON for user {user_id}: {error}"
                ))
            })?;
            let Some(object) = payload.as_object() else {
                return Err(StoreError::Validation(format!(
                    "notification preferences JSON for user {user_id} is not an object"
                )));
            };
            let Some(setting) = object.get("chat_group").or_else(|| object.get("chat")) else {
                continue;
            };
            if python_false_like(setting) {
                disabled.push(user_id);
            }
        }
        Ok(disabled)
    }

    pub(crate) async fn enqueue_group_push(
        &self,
        conn: &mut PgConnection,
        conversation_id: &str,
        message_id: &str,
        sender_user_id: i32,
        preview: &str,
        recipient_ids: &[i32],
        mentioned_user_ids: &[i32],
        disabled: &[i32],
    ) -> Result<(), StoreError> {
        let push = self.schema.qualified_table("chat_push_outbox");
        let members = self.schema.qualified_table("chat_members");
        let conversations = self.schema.qualified_table("chat_conversations");
        let messages = self.schema.qualified_table("chat_messages");
        let states = self.schema.qualified_table("chat_conversation_user_state");
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO {push} (message_id,conversation_id,recipient_user_id,channel,is_mention,title,body,status,attempt_count,next_attempt_at,last_error,created_at,updated_at) \
             SELECT $2,$1,m.user_id,'chat',m.user_id=ANY($6::int[]), \
              CASE WHEN m.user_id=ANY($6::int[]) THEN 'Вас упомянули: ' ELSE '' END || coalesce(nullif(btrim(c.title),''),'Групповой чат'), \
              coalesce(nullif(btrim(u.full_name),''),nullif(btrim(u.username),''),'Коллега') || ': ' || $4::text, \
              'queued',0,now(),NULL,now(),now() \
             FROM {members} m JOIN {conversations} c ON c.id=m.conversation_id AND c.kind='group' \
             JOIN {messages} msg ON msg.id=$2 AND msg.conversation_id=c.id AND msg.sender_user_id=$3 AND msg.kind='text' AND NOT msg.is_deleted \
             JOIN {members} sender ON sender.conversation_id=c.id AND sender.user_id=$3 AND sender.left_at IS NULL \
             LEFT JOIN app.users u ON u.id=$3 LEFT JOIN {states} s ON s.conversation_id=c.id AND s.user_id=m.user_id \
             WHERE m.conversation_id=$1 AND m.left_at IS NULL AND m.user_id<>$3 AND m.user_id=ANY($5::int[]) \
              AND NOT(m.user_id=ANY($7::int[])) AND (m.user_id=ANY($6::int[]) OR (NOT coalesce(s.is_archived,false) AND NOT(coalesce(s.is_muted,false) AND (s.muted_until IS NULL OR s.muted_until>now())))) \
             ON CONFLICT (message_id,recipient_user_id,channel) DO NOTHING"
        )))
        .bind(conversation_id)
        .bind(message_id)
        .bind(sender_user_id)
        .bind(preview)
        .bind(recipient_ids)
        .bind(mentioned_user_ids)
        .bind(disabled)
        .execute(conn)
        .await?;
        Ok(())
    }
}
