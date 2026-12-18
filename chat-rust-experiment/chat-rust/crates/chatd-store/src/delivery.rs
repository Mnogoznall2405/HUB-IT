use std::collections::HashSet;

use chrono::{DateTime, TimeDelta, Utc};
use serde_json::Value;
use sqlx::Row;

use crate::{ChatStore, StoreError};

const DELIVERY_STATE_EVENT: &str = "chat.message.delivery_state";
const MAX_ATTEMPTS: i32 = 10;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveryStateApplication {
    pub job_id: i32,
    pub attempt_count: i32,
    pub conversation_id: String,
    pub message_id: String,
    pub member_user_ids: Vec<i64>,
}

#[derive(Debug)]
struct DeliveryStateJob {
    id: i32,
    attempt_count: i32,
    target_user_id: i32,
    conversation_id: String,
    message_id: String,
    payload_json: String,
}

fn json_i64(value: Option<&Value>) -> i64 {
    value.and_then(Value::as_i64).unwrap_or(0)
}

fn json_user_ids(value: Option<&Value>) -> Vec<i64> {
    let mut ids = value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_i64)
                .filter(|user_id| *user_id > 0)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    ids.sort_unstable();
    ids.dedup();
    ids
}

fn retry_delay_seconds(attempt_count: i32) -> i64 {
    let exponent = (attempt_count - 1).max(0) as u32;
    i64::from(2_i32.saturating_mul(2_i32.saturating_pow(exponent.min(8)))).min(300)
}

fn parse_seen_at(value: Option<&Value>) -> DateTime<Utc> {
    value
        .and_then(Value::as_str)
        .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
        .map(|value| value.with_timezone(&Utc))
        .unwrap_or_else(Utc::now)
}

fn valid_mention_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric()
        || ('А'..='я').contains(&ch)
        || matches!(ch, 'Ё' | 'ё' | '_' | '.' | '-')
}

fn extract_mention_handles(body: &str) -> HashSet<String> {
    let mut result = HashSet::new();
    if !body.contains('@') {
        return result;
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
            .trim_start_matches('@')
            .to_lowercase();
        if !handle.is_empty() {
            result.insert(handle);
        }
    }
    result
}

fn mention_handle_from_person_name(value: &str) -> String {
    value
        .trim()
        .replace(' ', "_")
        .chars()
        .filter(|ch| valid_mention_char(*ch))
        .collect::<String>()
        .to_lowercase()
}

async fn resolve_mentioned_user_ids(
    store: &ChatStore,
    payload: &Value,
    sender_user_id: i64,
) -> Result<Vec<i64>, sqlx::Error> {
    let member_user_ids = json_user_ids(payload.get("member_user_ids"))
        .into_iter()
        .filter(|user_id| *user_id != sender_user_id)
        .collect::<Vec<_>>();
    let Some(mention_body) = payload.get("mention_body").and_then(Value::as_str) else {
        return Ok(json_user_ids(payload.get("mentioned_user_ids")));
    };
    let handles = extract_mention_handles(mention_body);
    if handles.is_empty() || member_user_ids.is_empty() {
        return Ok(Vec::new());
    }
    if (handles.contains("all") || handles.contains("все"))
        && payload
            .get("mention_all_allowed")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    {
        return Ok(member_user_ids);
    }
    let member_ids_i32 = member_user_ids
        .iter()
        .copied()
        .map(|user_id| user_id as i32)
        .collect::<Vec<_>>();
    let rows = sqlx::query("SELECT id, username, full_name FROM app.users WHERE id = ANY($1)")
        .bind(&member_ids_i32)
        .fetch_all(&store.pool)
        .await?;
    let mut result = Vec::new();
    for row in rows {
        let user_id = i64::from(row.get::<i32, _>("id"));
        let username: String = row.get("username");
        let full_name: Option<String> = row.get("full_name");
        let username_handle = username.trim().trim_start_matches('@').to_lowercase();
        let name_handle = full_name
            .as_deref()
            .map(mention_handle_from_person_name)
            .unwrap_or_default();
        if handles.contains(&username_handle)
            || (!name_handle.is_empty() && handles.contains(&name_handle))
        {
            result.push(user_id);
        }
    }
    result.sort_unstable();
    result.dedup();
    Ok(result)
}

impl ChatStore {
    pub async fn resolve_mentioned_member_user_ids_for_fanout(
        &self,
        sender_user_id: i64,
        member_user_ids: &[i64],
        mention_body: Option<&str>,
        mention_all_allowed: bool,
    ) -> Vec<i64> {
        let payload = serde_json::json!({
            "member_user_ids": member_user_ids,
            "mention_body": mention_body,
            "mention_all_allowed": mention_all_allowed,
        });
        resolve_mentioned_user_ids(self, &payload, sender_user_id)
            .await
            .unwrap_or_default()
    }

    async fn claim_delivery_state_job_for_message(
        &self,
        message_id: &str,
    ) -> Result<Option<DeliveryStateJob>, StoreError> {
        let outbox = self.schema.qualified_table("chat_event_outbox");
        let mut tx = self.pool.begin().await?;
        let candidate = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT id, attempt_count, target_user_id, conversation_id, message_id, payload_json \
             FROM {outbox} \
             WHERE status = 'queued' AND event_type = $2 AND message_id = $1 \
             ORDER BY id ASC LIMIT 1 FOR UPDATE SKIP LOCKED"
        )))
        .bind(message_id)
        .bind(DELIVERY_STATE_EVENT)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(candidate) = candidate else {
            tx.commit().await?;
            return Ok(None);
        };
        let job_id = candidate.get::<i32, _>("id");
        let attempt_count = candidate.get::<i32, _>("attempt_count");
        let claimed = sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE {outbox} \
             SET status = 'processing', attempt_count = attempt_count + 1, updated_at = $3 \
             WHERE id = $1 AND status = 'queued' AND attempt_count = $2 \
             RETURNING id, attempt_count, target_user_id, conversation_id, message_id, payload_json"
        )))
        .bind(job_id)
        .bind(attempt_count)
        .bind(Utc::now())
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(claimed.map(|row| DeliveryStateJob {
            id: row.get("id"),
            attempt_count: row.get("attempt_count"),
            target_user_id: row.get("target_user_id"),
            conversation_id: row.get("conversation_id"),
            message_id: row.get("message_id"),
            payload_json: row.get("payload_json"),
        }))
    }

    async fn apply_delivery_state(
        &self,
        job: &DeliveryStateJob,
        payload: &Value,
    ) -> Result<(), StoreError> {
        let conversations = self.schema.qualified_table("chat_conversations");
        let states = self.schema.qualified_table("chat_conversation_user_state");
        let mentions = self.schema.qualified_table("chat_message_mentions");
        let messages = self.schema.qualified_table("chat_messages");
        let payload_sender_user_id = json_i64(payload.get("sender_user_id"));
        let sender_user_id = if payload_sender_user_id > 0 {
            payload_sender_user_id
        } else {
            i64::from(job.target_user_id)
        };
        let member_user_ids = json_user_ids(payload.get("member_user_ids"));
        let conversation_seq = json_i64(payload.get("conversation_seq"));
        let seen_at = parse_seen_at(payload.get("seen_at"));
        let mentioned_user_ids = resolve_mentioned_user_ids(self, payload, sender_user_id).await?;
        let push = match payload
            .get("lab_group_push_preview")
            .and_then(Value::as_str)
        {
            Some(preview) => Some((preview, self.group_push_opt_outs().await?)),
            None => None,
        };
        let mut tx = self.pool.begin().await?;
        if self.lab_delivery_lane {
            sqlx::query(
                "SELECT pg_advisory_xact_lock(hashtextextended('hubit:delivery:' || $1::text,0))",
            )
            .bind(&job.conversation_id)
            .execute(&mut *tx)
            .await?;
        }
        let row_lock = if self.lab_delivery_lane {
            "FOR KEY SHARE"
        } else {
            "FOR UPDATE"
        };
        let tip_seq = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT last_message_seq FROM {conversations} WHERE id = $1 {row_lock}"
        )))
        .bind(&job.conversation_id)
        .fetch_optional(&mut *tx)
        .await?
        .map(|row| row.get::<i64, _>("last_message_seq"))
        .unwrap_or(conversation_seq);

        sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO {states} (\
                conversation_id,user_id,last_read_message_id,last_read_seq,last_read_at,\
                unread_count,unread_mention_count,is_pinned,is_muted,muted_until,is_archived,opened_at,updated_at\
             ) VALUES ($1,$2,$3,$4,$5,0,0,false,false,NULL,false,$5,$5) \
             ON CONFLICT (conversation_id,user_id) DO UPDATE SET \
                last_read_message_id = CASE \
                    WHEN COALESCE(chat_conversation_user_state.last_read_seq,0) < EXCLUDED.last_read_seq \
                      OR (COALESCE(chat_conversation_user_state.last_read_seq,0) = EXCLUDED.last_read_seq \
                          AND chat_conversation_user_state.last_read_message_id IS NULL) \
                    THEN EXCLUDED.last_read_message_id ELSE chat_conversation_user_state.last_read_message_id END, \
                last_read_seq = CASE \
                    WHEN COALESCE(chat_conversation_user_state.last_read_seq,0) < EXCLUDED.last_read_seq \
                    THEN EXCLUDED.last_read_seq ELSE chat_conversation_user_state.last_read_seq END, \
                last_read_at = CASE \
                    WHEN COALESCE(chat_conversation_user_state.last_read_seq,0) < EXCLUDED.last_read_seq \
                    THEN EXCLUDED.last_read_at ELSE chat_conversation_user_state.last_read_at END, \
                opened_at = CASE \
                    WHEN COALESCE(chat_conversation_user_state.last_read_seq,0) < EXCLUDED.last_read_seq \
                    THEN EXCLUDED.opened_at ELSE chat_conversation_user_state.opened_at END, \
                updated_at = EXCLUDED.updated_at"
        )))
        .bind(&job.conversation_id)
        .bind(sender_user_id as i32)
        .bind(&job.message_id)
        .bind(conversation_seq)
        .bind(seen_at)
        .execute(&mut *tx)
        .await?;

        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE {states} \
             SET unread_count = GREATEST($3 - COALESCE(last_read_seq,0),0), \
                 unread_mention_count = (\
                    SELECT count(*)::int FROM {mentions} AS mention_rows \
                    JOIN {messages} AS mention_messages ON mention_messages.id = mention_rows.message_id \
                    WHERE mention_rows.conversation_id = $1 AND mention_rows.user_id = $2 \
                      AND COALESCE(mention_messages.conversation_seq,0) > COALESCE({states}.last_read_seq,0)\
                 ), \
                 updated_at = $4 \
             WHERE conversation_id = $1 AND user_id = $2"
        )))
        .bind(&job.conversation_id)
        .bind(sender_user_id as i32)
        .bind(tip_seq)
        .bind(seen_at)
        .execute(&mut *tx)
        .await?;

        let recipients = member_user_ids
            .iter()
            .copied()
            .filter(|user_id| *user_id != sender_user_id)
            .collect::<Vec<_>>();
        if recipients.is_empty() {
            tx.commit().await?;
            return Ok(());
        }

        let mentioned_ids = mentioned_user_ids
            .iter()
            .map(|&id| id as i32)
            .collect::<Vec<_>>();
        if !mentioned_ids.is_empty() {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "INSERT INTO {mentions} (message_id,conversation_id,user_id,created_at) \
                 SELECT $1,$2,u,$4 FROM unnest($3::int[]) AS x(u) ORDER BY u \
                 ON CONFLICT (message_id,user_id) DO NOTHING"
            )))
            .bind(&job.message_id)
            .bind(&job.conversation_id)
            .bind(&mentioned_ids)
            .bind(seen_at)
            .execute(&mut *tx)
            .await?;
        }

        let recipient_ids_i32 = recipients
            .iter()
            .copied()
            .map(|user_id| user_id as i32)
            .collect::<Vec<_>>();
        let existing_ids = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT user_id FROM {states} WHERE conversation_id = $1 AND user_id = ANY($2)"
        )))
        .bind(&job.conversation_id)
        .bind(&recipient_ids_i32)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|row| row.get::<i32, _>("user_id"))
        .collect::<HashSet<_>>();

        if !existing_ids.is_empty() {
            let existing_vec = existing_ids.iter().copied().collect::<Vec<_>>();
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "UPDATE {states} \
                 SET unread_count = GREATEST($2 - COALESCE(last_read_seq,0),0)::integer, updated_at = $3 \
                 WHERE conversation_id = $1 AND user_id = ANY($4)"
            )))
            .bind(&job.conversation_id)
            .bind(tip_seq)
            .bind(seen_at)
            .bind(&existing_vec)
            .execute(&mut *tx)
            .await?;
        }

        let mentioned_existing = mentioned_user_ids
            .iter()
            .copied()
            .map(|user_id| user_id as i32)
            .filter(|user_id| existing_ids.contains(user_id))
            .collect::<Vec<_>>();
        if !mentioned_existing.is_empty() {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "UPDATE {states} s \
                 SET unread_mention_count = (\
                    SELECT count(*)::integer FROM {mentions} mm \
                    JOIN {messages} m ON m.id = mm.message_id \
                    WHERE mm.conversation_id = s.conversation_id AND mm.user_id = s.user_id \
                      AND m.conversation_seq > COALESCE(s.last_read_seq,0) AND m.is_deleted = false\
                 ), updated_at = $3 \
                 WHERE s.conversation_id = $1 AND s.user_id = ANY($2)"
            )))
            .bind(&job.conversation_id)
            .bind(&mentioned_existing)
            .bind(seen_at)
            .execute(&mut *tx)
            .await?;
        }

        let missing = recipient_ids_i32
            .iter()
            .copied()
            .filter(|id| !existing_ids.contains(id))
            .collect::<Vec<_>>();
        if !missing.is_empty() {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "INSERT INTO {states} (\
                    conversation_id,user_id,last_read_message_id,last_read_seq,last_read_at,\
                    unread_count,unread_mention_count,is_pinned,is_muted,muted_until,is_archived,opened_at,updated_at\
                 ) SELECT $1,u,NULL,0,NULL,$3,(u=ANY($4::int[]))::integer,false,false,NULL,false,NULL,$5 \
                 FROM unnest($2::int[]) AS x(u) ORDER BY u \
                 ON CONFLICT (conversation_id,user_id) DO NOTHING"
            )))
            .bind(&job.conversation_id)
            .bind(&missing)
            .bind(i32::try_from(tip_seq.max(0)).unwrap_or(i32::MAX))
            .bind(&mentioned_ids)
            .bind(seen_at)
            .execute(&mut *tx)
            .await?;
        }
        if let Some((preview, disabled)) = push {
            self.enqueue_group_push(
                &mut *tx,
                &job.conversation_id,
                &job.message_id,
                sender_user_id as i32,
                preview,
                &recipient_ids_i32,
                &mentioned_ids,
                &disabled,
            )
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    async fn mark_delivery_job(
        &self,
        job: &DeliveryStateJob,
        status: &str,
        next_attempt_at: DateTime<Utc>,
        last_error: Option<&str>,
    ) -> Result<bool, StoreError> {
        let outbox = self.schema.qualified_table("chat_event_outbox");
        let result = sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE {outbox} \
             SET status = $3, updated_at = $4, next_attempt_at = $5, last_error = $6 \
             WHERE id = $1 AND status = 'processing' AND attempt_count = $2"
        )))
        .bind(job.id)
        .bind(job.attempt_count)
        .bind(status)
        .bind(Utc::now())
        .bind(next_attempt_at)
        .bind(last_error)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    pub async fn requeue_delivery_state_application(
        &self,
        application: &DeliveryStateApplication,
        error: &str,
    ) -> Result<bool, StoreError> {
        let outbox = self.schema.qualified_table("chat_event_outbox");
        let now = Utc::now();
        let terminal = application.attempt_count >= MAX_ATTEMPTS;
        let next_attempt_at = now + TimeDelta::seconds(retry_delay_seconds(application.attempt_count));
        let result = sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE {outbox} \
             SET status = $3, updated_at = $4, next_attempt_at = $5, last_error = $6 \
             WHERE id = $1 AND status = 'processing' AND attempt_count = $2"
        )))
        .bind(application.job_id)
        .bind(application.attempt_count)
        .bind(if terminal { "failed" } else { "queued" })
        .bind(now)
        .bind(if terminal { now } else { next_attempt_at })
        .bind(error)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    pub async fn complete_delivery_state_application(
        &self,
        application: &DeliveryStateApplication,
    ) -> Result<bool, StoreError> {
        let outbox = self.schema.qualified_table("chat_event_outbox");
        if self.lab_python_relay {
            let mut tx = self.pool.begin().await?;
            let row = sqlx::query(sqlx::AssertSqlSafe(format!(
                "UPDATE {outbox} \
                 SET status = 'delivered', updated_at = $3, next_attempt_at = $3, last_error = NULL \
                 WHERE id = $1 AND status = 'processing' AND attempt_count = $2 \
                 RETURNING (payload_json::jsonb -> 'lab_inbox_ref_v1') = 'true'::jsonb AS wanted"
            )))
            .bind(application.job_id)
            .bind(application.attempt_count)
            .bind(Utc::now())
            .fetch_optional(&mut *tx)
            .await?;
            let Some(row) = row else {
                return Ok(false);
            };
            if row.get::<Option<bool>, _>("wanted") == Some(true) {
                let relay = self.schema.qualified_table("chat_realtime_events");
                let reference = serde_json::json!({
                    "origin_node_id": "rust-lab-delivery",
                    "distribution": "hubit_inbox_ref_v1",
                    "event_type": "chat.message.delivery_state",
                    "conversation_id": application.conversation_id.as_str(),
                    "target_user_ids": [],
                    "payload": {
                        "members": application.member_user_ids.as_slice(),
                        "message_id": application.message_id.as_str(),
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
                     VALUES ('rust-lab-delivery',$1,now()+interval '1 hour')"
                )))
                .bind(reference)
                .execute(&mut *tx)
                .await?;
                sqlx::query("SELECT pg_notify('itinvent_chat_events','{}')")
                    .execute(&mut *tx)
                    .await?;
            }
            tx.commit().await?;
            return Ok(true);
        }
        let result = sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE {outbox} \
             SET status = 'delivered', updated_at = $3, next_attempt_at = $3, last_error = NULL \
             WHERE id = $1 AND status = 'processing' AND attempt_count = $2"
        )))
        .bind(application.job_id)
        .bind(application.attempt_count)
        .bind(Utc::now())
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    async fn process_claimed_delivery_state_job(
        &self,
        job: DeliveryStateJob,
    ) -> Result<DeliveryStateApplication, StoreError> {
        let payload = serde_json::from_str::<Value>(&job.payload_json)
            .unwrap_or_else(|_| Value::Object(Default::default()));
        match self.apply_delivery_state(&job, &payload).await {
            Ok(()) => Ok(DeliveryStateApplication {
                job_id: job.id,
                attempt_count: job.attempt_count,
                conversation_id: job.conversation_id.clone(),
                message_id: job.message_id.clone(),
                member_user_ids: json_user_ids(payload.get("member_user_ids")),
            }),
            Err(error) => {
                let now = Utc::now();
                if job.attempt_count >= MAX_ATTEMPTS {
                    let _ = self
                        .mark_delivery_job(&job, "failed", now, Some(&error.to_string()))
                        .await;
                } else {
                    let retry_at = now + TimeDelta::seconds(retry_delay_seconds(job.attempt_count));
                    let _ = self
                        .mark_delivery_job(&job, "queued", retry_at, Some(&error.to_string()))
                        .await;
                }
                Err(error)
            }
        }
    }

    /// Claim and synchronously apply the durable delivery-state intent without marking it terminal.
    /// The caller must publish post-commit effects and then call `complete_delivery_state_application`.
    /// If the caller crashes before completion, stale-processing recovery requeues the idempotent job.
    pub async fn prepare_delivery_state_for_message(
        &self,
        message_id: &str,
    ) -> Result<Option<DeliveryStateApplication>, StoreError> {
        let Some(job) = self
            .claim_delivery_state_job_for_message(message_id)
            .await?
        else {
            return Ok(None);
        };
        self.process_claimed_delivery_state_job(job).await.map(Some)
    }

    /// Compatibility helper for store-only consumers: apply and immediately mark terminal.
    pub async fn process_delivery_state_for_message(
        &self,
        message_id: &str,
    ) -> Result<Option<DeliveryStateApplication>, StoreError> {
        let application = self.prepare_delivery_state_for_message(message_id).await?;
        if let Some(application) = application.as_ref() {
            self.complete_delivery_state_application(application)
                .await?;
        }
        Ok(application)
    }

    async fn claim_due_delivery_state_jobs(
        &self,
        limit: i64,
    ) -> Result<Vec<DeliveryStateJob>, StoreError> {
        let outbox = self.schema.qualified_table("chat_event_outbox");
        let mut tx = self.pool.begin().await?;
        let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT id, attempt_count, target_user_id, conversation_id, message_id, payload_json \
             FROM {outbox} \
             WHERE status = 'queued' AND event_type = $1 AND next_attempt_at <= $2 \
             ORDER BY id ASC LIMIT $3 FOR UPDATE SKIP LOCKED"
        )))
        .bind(DELIVERY_STATE_EVENT)
        .bind(Utc::now())
        .bind(limit)
        .fetch_all(&mut *tx)
        .await?;
        let mut jobs = Vec::new();
        for row in rows {
            let job_id = row.get::<i32, _>("id");
            let attempt_count = row.get::<i32, _>("attempt_count");
            let claimed = sqlx::query(sqlx::AssertSqlSafe(format!(
                "UPDATE {outbox} \
                 SET status = 'processing', attempt_count = attempt_count + 1, updated_at = $3 \
                 WHERE id = $1 AND status = 'queued' AND attempt_count = $2 \
                 RETURNING id, attempt_count, target_user_id, conversation_id, message_id, payload_json"
            )))
            .bind(job_id)
            .bind(attempt_count)
            .bind(Utc::now())
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(claimed) = claimed {
                jobs.push(DeliveryStateJob {
                    id: claimed.get("id"),
                    attempt_count: claimed.get("attempt_count"),
                    target_user_id: claimed.get("target_user_id"),
                    conversation_id: claimed.get("conversation_id"),
                    message_id: claimed.get("message_id"),
                    payload_json: claimed.get("payload_json"),
                });
            }
        }
        tx.commit().await?;
        Ok(jobs)
    }

    /// Apply a bounded batch of due delivery-state jobs without terminal completion.
    /// Jobs remain retryable if the caller crashes before post-commit publication/completion.
    pub async fn prepare_due_delivery_state_jobs(
        &self,
        limit: i64,
    ) -> Result<Vec<DeliveryStateApplication>, StoreError> {
        let jobs = self
            .claim_due_delivery_state_jobs(limit.clamp(1, 100))
            .await?;
        let mut delivered = Vec::new();
        for job in jobs {
            match self.process_claimed_delivery_state_job(job).await {
                Ok(application) => delivered.push(application),
                Err(error) => {
                    // The job was already CAS-marked queued/failed by process_claimed_delivery_state_job.
                    // Keep the batch alive: one poisoned row must not block independent messages.
                    tracing::warn!(error = %error, "delivery-state batch job failed");
                }
            }
        }
        Ok(delivered)
    }

    /// Compatibility helper for store-only consumers: apply and immediately mark terminal.
    pub async fn process_due_delivery_state_jobs(
        &self,
        limit: i64,
    ) -> Result<Vec<DeliveryStateApplication>, StoreError> {
        let applications = self.prepare_due_delivery_state_jobs(limit).await?;
        for application in &applications {
            self.complete_delivery_state_application(application)
                .await?;
        }
        Ok(applications)
    }

    /// Recover jobs whose processor disappeared after claiming them. Delivery apply is idempotent,
    /// so requeueing a still-running stale job is safe in the worst case.
    pub async fn recover_stale_delivery_state_jobs(&self) -> Result<u64, StoreError> {
        let outbox = self.schema.qualified_table("chat_event_outbox");
        let cutoff = Utc::now() - TimeDelta::seconds(120);
        let result = sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE {outbox} \
             SET status = CASE WHEN attempt_count >= $2 THEN 'failed' ELSE 'queued' END, \
                 next_attempt_at = $3, \
                 last_error = COALESCE(last_error, 'processing timeout'), \
                 updated_at = $3 \
             WHERE status = 'processing' AND event_type = $1 AND updated_at < $4"
        )))
        .bind(DELIVERY_STATE_EVENT)
        .bind(MAX_ATTEMPTS)
        .bind(Utc::now())
        .bind(cutoff)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }
}
