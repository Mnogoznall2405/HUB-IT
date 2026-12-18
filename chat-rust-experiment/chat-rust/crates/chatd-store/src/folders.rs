use chrono::{DateTime, Utc};
use sqlx::Row;

use crate::{ChatStore, StoreError};

#[derive(Debug, Clone)]
pub struct OwnedFolder {
    pub id: String,
    pub name: String,
    pub sort_order: i32,
    pub conversation_ids: Vec<String>,
    pub unread_count: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl ChatStore {
    pub async fn get_owned_folder(
        &self,
        user_id: i64,
        folder_id: &str,
    ) -> Result<Option<OwnedFolder>, StoreError> {
        let folders = self.schema.qualified_table("chat_folders");
        let links = self.schema.qualified_table("chat_folder_conversations");
        let states = self.schema.qualified_table("chat_conversation_user_state");
        let row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT f.id,f.name,f.sort_order,f.created_at,f.updated_at, \
              COALESCE(array_agg(l.conversation_id::text ORDER BY l.conversation_id) FILTER(WHERE l.conversation_id IS NOT NULL),ARRAY[]::text[]) AS conversation_ids, \
              COALESCE(sum(greatest(0,s.unread_count)),0)::bigint AS unread_count \
             FROM {folders} f LEFT JOIN {links} l ON l.folder_id=f.id AND l.user_id=f.user_id \
             LEFT JOIN {states} s ON s.conversation_id=l.conversation_id AND s.user_id=f.user_id \
             WHERE f.id=$1 AND f.user_id=$2 GROUP BY f.id,f.name,f.sort_order,f.created_at,f.updated_at"
        )))
        .bind(folder_id.trim())
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|row| OwnedFolder {
            id: row.get("id"),
            name: row.get("name"),
            sort_order: row.get("sort_order"),
            conversation_ids: row.get("conversation_ids"),
            unread_count: row.get("unread_count"),
            created_at: row.get("created_at"),
            updated_at: row.get("updated_at"),
        }))
    }
}
