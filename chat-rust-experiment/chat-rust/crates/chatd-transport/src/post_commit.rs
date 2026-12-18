#![forbid(unsafe_code)]

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chatd_auth::AuthPrincipal;
use chatd_core::domain::UserId;
use chatd_realtime::{PublicationTicket, RealtimeEvent};
use chatd_store::{DeletedMessage, DeliveryStateApplication, EditedMessage, SentMessage};
use futures_util::FutureExt;
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};

use crate::{
    publish_delivery_state_unread_summary, serialize_committed_message_snapshot_for_viewer,
    spawn_ordered_message_created_publication_including_sender, websocket_envelope, AppState,
};

const METADATA_COALESCE_WINDOW: Duration = Duration::from_millis(10);
const METADATA_IN_FLIGHT: usize = 4;
const MAX_PENDING_METADATA_MESSAGES: usize = 512;
const ENRICHMENT_QUEUE_CAPACITY: usize = 1024;
const ENRICHMENT_IN_FLIGHT: usize = 4;

struct MetadataUnit {
    message_id: String,
    prepared: Option<DeliveryStateApplication>,
}

struct MetadataConversationWork {
    units: Vec<MetadataUnit>,
}

#[derive(Default)]
struct MetadataPending {
    by_conversation: HashMap<String, MetadataConversationWork>,
    order: VecDeque<String>,
    total_messages: usize,
}

impl MetadataPending {
    fn push(&mut self, conversation_id: String, unit: MetadataUnit) -> Result<(), MetadataUnit> {
        if self.total_messages >= MAX_PENDING_METADATA_MESSAGES {
            return Err(unit);
        }
        if !self.by_conversation.contains_key(&conversation_id) {
            self.order.push_back(conversation_id.clone());
        }
        let work = self
            .by_conversation
            .entry(conversation_id)
            .or_insert_with(|| MetadataConversationWork { units: Vec::new() });
        if let Some(existing) = work
            .units
            .iter_mut()
            .find(|existing| existing.message_id == unit.message_id)
        {
            if existing.prepared.is_none() && unit.prepared.is_some() {
                *existing = unit;
            }
            return Ok(());
        }
        work.units.push(unit);
        self.total_messages += 1;
        Ok(())
    }

    fn pop_batch(&mut self) -> Option<(String, Vec<MetadataUnit>)> {
        let conversation_id = self.order.pop_front()?;
        let work = self.by_conversation.remove(&conversation_id)?;
        self.total_messages = self.total_messages.saturating_sub(work.units.len());
        Some((conversation_id, work.units))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MessageUpdateKind {
    Enrichment,
    Mutation,
    Deletion,
}

impl MessageUpdateKind {
    fn is_committed_mutation(self) -> bool {
        matches!(self, Self::Mutation | Self::Deletion)
    }
}

pub(crate) struct SystemMessagePublication {
    sent: SentMessage,
    ticket: PublicationTicket,
    actor_user_id: i64,
}

type SharedSystemMessagePublication = Arc<Mutex<Option<SystemMessagePublication>>>;
type SharedMutationSlot = Arc<Mutex<Option<OwnedSemaphorePermit>>>;

#[derive(Clone)]
struct MessageUpdateRequest {
    conversation_id: String,
    message_id: String,
    sender_user_id: i64,
    member_user_ids: Vec<i64>,
    kind: MessageUpdateKind,
    attempts: u32,
    system_publication: Option<SharedSystemMessagePublication>,
    mutation_slot: Option<SharedMutationSlot>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MessageUpdateProcessOutcome {
    Published,
    Terminal,
    Retry,
}

#[derive(Default)]
struct MessageUpdateLane {
    requests: VecDeque<MessageUpdateRequest>,
    active: bool,
}

#[derive(Default)]
struct MessageUpdatePending {
    lanes: HashMap<(String, String), MessageUpdateLane>,
    total: usize,
}

struct PostCommitInner {
    metadata: Mutex<MetadataPending>,
    metadata_notify: Notify,
    metadata_worker_started: AtomicBool,
    update_lanes: Mutex<MessageUpdatePending>,
    update_in_flight: Arc<Semaphore>,
}

#[derive(Clone)]
pub(crate) struct PostCommitScheduler {
    inner: Arc<PostCommitInner>,
}

impl PostCommitScheduler {
    pub(crate) fn new() -> Self {
        Self {
            inner: Arc::new(PostCommitInner {
                metadata: Mutex::new(MetadataPending::default()),
                metadata_notify: Notify::new(),
                metadata_worker_started: AtomicBool::new(false),
                update_lanes: Mutex::new(MessageUpdatePending::default()),
                update_in_flight: Arc::new(Semaphore::new(ENRICHMENT_IN_FLIGHT)),
            }),
        }
    }

    pub(crate) async fn acquire_mutation_slot(&self) -> Option<OwnedSemaphorePermit> {
        self.inner.update_in_flight.clone().acquire_owned().await.ok()
    }

    pub(crate) fn schedule_unread_summaries(
        &self,
        state: &AppState,
        member_user_ids: &[i64],
        conversation_id: &str,
    ) {
        let Some(store) = state.store.clone() else {
            return;
        };
        let mut member_user_ids = member_user_ids.to_vec();
        member_user_ids.sort_unstable();
        member_user_ids.dedup();
        let connections = state.connections.clone();
        let Ok(permit) = self.inner.update_in_flight.clone().try_acquire_owned() else {
            tracing::warn!("post-commit publication capacity saturated; volatile unread summary update dropped");
            return;
        };
        let conversation_id = conversation_id.to_owned();
        tokio::spawn(async move {
            let _permit = permit;
            match store.load_unread_summaries(&member_user_ids).await {
                Ok(summaries) => {
                    for user_id in member_user_ids.iter().copied() {
                        let summary = summaries.get(&user_id).copied().unwrap_or_default();
                        let event = RealtimeEvent::volatile(
                            "chat.unread.summary",
                            serde_json::json!({
                                "messages_unread_total": summary.messages_unread_total,
                                "conversations_unread": summary.conversations_unread,
                                "mentions_unread_total": summary.mentions_unread_total,
                            }),
                        )
                        .with_conversation(conversation_id.clone());
                        connections.publish_inbox_event(UserId(user_id), &event);
                    }
                }
                Err(error) => {
                    tracing::warn!(error = %error, "post-commit unread summary publication failed");
                }
            }
        });
    }

    pub(crate) fn schedule_delivery_message(
        &self,
        state: &AppState,
        conversation_id: &str,
        message_id: &str,
    ) -> bool {
        let accepted = self.push_metadata_unit(
            conversation_id,
            MetadataUnit {
                message_id: message_id.to_string(),
                prepared: None,
            },
        );
        if accepted {
            self.ensure_metadata_worker(state);
        }
        accepted
    }

    pub(crate) fn schedule_prepared_delivery(
        &self,
        state: &AppState,
        application: &DeliveryStateApplication,
    ) -> bool {
        let accepted = self.push_metadata_unit(
            &application.conversation_id,
            MetadataUnit {
                message_id: application.message_id.clone(),
                prepared: Some(application.clone()),
            },
        );
        if accepted {
            self.ensure_metadata_worker(state);
        }
        accepted
    }

    fn push_metadata_unit(&self, conversation_id: &str, unit: MetadataUnit) -> bool {
        let mut pending = self
            .inner
            .metadata
            .lock()
            .expect("post-commit metadata pending poisoned");
        match pending.push(conversation_id.to_string(), unit) {
            Ok(()) => {
                drop(pending);
                self.inner.metadata_notify.notify_one();
                true
            }
            Err(_) => false,
        }
    }

    fn pop_metadata_batch(&self) -> Option<(String, Vec<MetadataUnit>)> {
        self.inner
            .metadata
            .lock()
            .expect("post-commit metadata pending poisoned")
            .pop_batch()
    }

    fn ensure_metadata_worker(&self, state: &AppState) {
        if self
            .inner
            .metadata_worker_started
            .swap(true, Ordering::AcqRel)
        {
            return;
        }
        let worker_state = state.clone();
        let scheduler = self.clone();
        tokio::spawn(metadata_worker(worker_state, scheduler));
    }

    pub(crate) fn schedule_enrichment(&self, state: &AppState, sent: &SentMessage) {
        let accepted = self.push_message_update(
            state,
            MessageUpdateRequest {
                conversation_id: sent.conversation_id.clone(),
                message_id: sent.message_id.clone(),
                sender_user_id: sent.sender_user_id,
                member_user_ids: sent.member_user_ids.clone(),
                kind: MessageUpdateKind::Enrichment,
                attempts: 0,
                system_publication: None,
                mutation_slot: None,
            },
            true,
        );
        if !accepted {
            tracing::warn!(
                conversation_id = %sent.conversation_id,
                message_id = %sent.message_id,
                "message update queue full; bounded post-commit enrichment dropped"
            );
        }
    }

    pub(crate) fn schedule_message_edit(
        &self,
        state: &AppState,
        edited: &EditedMessage,
        permit: OwnedSemaphorePermit,
    ) {
        self.schedule_mutation_update(
            state,
            MessageUpdateRequest {
                conversation_id: edited.conversation_id.clone(),
                message_id: edited.message_id.clone(),
                sender_user_id: edited.sender_user_id,
                member_user_ids: edited.member_user_ids.clone(),
                kind: MessageUpdateKind::Mutation,
                attempts: 0,
                system_publication: None,
                mutation_slot: Some(Arc::new(Mutex::new(Some(permit)))),
            },
        );
    }

    pub(crate) fn schedule_message_delete(
        &self,
        state: &AppState,
        deleted: &DeletedMessage,
        system_ticket: Option<PublicationTicket>,
        permit: OwnedSemaphorePermit,
    ) {
        if !deleted.first_transition {
            drop(permit);
            return;
        }
        let system_publication = match (deleted.system_message.clone(), system_ticket) {
            (Some(sent), Some(ticket)) => {
                Some(Arc::new(Mutex::new(Some(SystemMessagePublication {
                    sent,
                    ticket,
                    actor_user_id: deleted.actor_user_id,
                }))))
            }
            (Some(system_message), None) => {
                tracing::error!(
                    conversation_id = %deleted.conversation_id,
                    message_id = %system_message.message_id,
                    "delete system message has no ordered publication ticket; created fanout unavailable"
                );
                None
            }
            _ => None,
        };
        self.schedule_mutation_update(
            state,
            MessageUpdateRequest {
                conversation_id: deleted.conversation_id.clone(),
                message_id: deleted.message_id.clone(),
                sender_user_id: deleted.sender_user_id,
                member_user_ids: deleted.member_user_ids.clone(),
                kind: MessageUpdateKind::Deletion,
                attempts: 0,
                system_publication,
                mutation_slot: Some(Arc::new(Mutex::new(Some(permit)))),
            },
        );
    }

    fn schedule_mutation_update(&self, state: &AppState, request: MessageUpdateRequest) {
        if self.push_message_update(state, request.clone(), false) {
            return;
        }
        tracing::warn!(
            conversation_id = %request.conversation_id,
            message_id = %request.message_id,
            "message mutation queue full; committed mutation publication moved to in-memory retry"
        );
        let scheduler = self.clone();
        let retry_state = state.clone();
        tokio::spawn(async move {
            let mut delay = Duration::from_millis(25);
            loop {
                tokio::time::sleep(delay).await;
                if scheduler.push_message_update(&retry_state, request.clone(), false) {
                    return;
                }
                delay = (delay * 2).min(Duration::from_millis(250));
            }
        });
    }

    fn push_message_update(
        &self,
        state: &AppState,
        request: MessageUpdateRequest,
        coalesce_enrichment: bool,
    ) -> bool {
        let key = (request.conversation_id.clone(), request.message_id.clone());
        let spawn_lane = {
            let mut pending = self
                .inner
                .update_lanes
                .lock()
                .expect("post-commit message update lanes poisoned");
            if coalesce_enrichment
                && pending.lanes.get(&key).is_some_and(|lane| {
                    lane.requests
                        .iter()
                        .any(|queued| queued.kind == MessageUpdateKind::Enrichment)
                })
            {
                return true;
            }
            if pending.total >= ENRICHMENT_QUEUE_CAPACITY && request.kind.is_committed_mutation() {
                let mut evicted_enrichment = false;
                for lane in pending.lanes.values_mut() {
                    if let Some(position) = lane
                        .requests
                        .iter()
                        .position(|queued| queued.kind == MessageUpdateKind::Enrichment)
                    {
                        lane.requests.remove(position);
                        evicted_enrichment = true;
                        break;
                    }
                }
                if evicted_enrichment {
                    pending.total = pending.total.saturating_sub(1);
                    tracing::warn!(
                        conversation_id = %key.0,
                        message_id = %key.1,
                        "dropped queued best-effort enrichment to admit committed message mutation"
                    );
                }
            }
            if pending.total >= ENRICHMENT_QUEUE_CAPACITY {
                return false;
            }
            let lane = pending.lanes.entry(key.clone()).or_default();
            lane.requests.push_back(request);
            let spawn = !lane.active;
            lane.active = true;
            pending.total += 1;
            spawn
        };
        if spawn_lane {
            tokio::spawn(process_message_update_lane(
                state.clone(),
                self.clone(),
                key,
            ));
        }
        true
    }

    fn requeue_message_update(
        &self,
        state: &AppState,
        key: (String, String),
        request: MessageUpdateRequest,
    ) {
        let spawn_lane = {
            let mut pending = self
                .inner
                .update_lanes
                .lock()
                .expect("post-commit message update lanes poisoned");
            let lane = pending.lanes.entry(key.clone()).or_default();
            lane.requests.push_back(request);
            let spawn = !lane.active;
            lane.active = true;
            pending.total += 1;
            spawn
        };
        if spawn_lane {
            tokio::spawn(process_message_update_lane(
                state.clone(),
                self.clone(),
                key,
            ));
        }
    }

    fn pop_message_update(&self, key: &(String, String)) -> Option<MessageUpdateRequest> {
        let mut pending = self
            .inner
            .update_lanes
            .lock()
            .expect("post-commit message update lanes poisoned");
        let lane = pending.lanes.get_mut(key)?;
        if let Some(request) = lane.requests.pop_front() {
            pending.total = pending.total.saturating_sub(1);
            return Some(request);
        }
        lane.active = false;
        if lane.requests.is_empty() {
            pending.lanes.remove(key);
        }
        None
    }
}

async fn metadata_worker(state: AppState, scheduler: PostCommitScheduler) {
    let in_flight = Arc::new(Semaphore::new(METADATA_IN_FLIGHT));
    loop {
        scheduler.inner.metadata_notify.notified().await;
        tokio::time::sleep(METADATA_COALESCE_WINDOW).await;
        loop {
            let Ok(permit) = in_flight.clone().acquire_owned().await else {
                return;
            };
            let Some((conversation_id, units)) = scheduler.pop_metadata_batch() else {
                drop(permit);
                break;
            };
            let batch_state = state.clone();
            tokio::spawn(async move {
                process_metadata_batch(&batch_state, &conversation_id, units).await;
                drop(permit);
            });
        }
    }
}

async fn process_metadata_batch(state: &AppState, conversation_id: &str, units: Vec<MetadataUnit>) {
    let Some(store) = state.store.clone() else {
        return;
    };
    let mut applications = Vec::new();
    for unit in units {
        if let Some(application) = unit.prepared {
            applications.push(application);
            continue;
        }
        match store
            .prepare_delivery_state_for_message(&unit.message_id)
            .await
        {
            Ok(Some(application)) => applications.push(application),
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(
                    error = %error,
                    conversation_id = %conversation_id,
                    message_id = %unit.message_id,
                    "delivery-state preparation failed"
                );
            }
        }
    }
    if applications.is_empty() {
        return;
    }

    let mut member_user_ids = applications
        .iter()
        .flat_map(|application| application.member_user_ids.iter().copied())
        .collect::<Vec<_>>();
    member_user_ids.sort_unstable();
    member_user_ids.dedup();
    let mut representative = applications[0].clone();
    representative.member_user_ids = member_user_ids;

    if publish_delivery_state_unread_summary(state, &representative).await {
        for application in &applications {
            if let Err(error) = store.complete_delivery_state_application(application).await {
                tracing::warn!(
                    error = %error,
                    conversation_id = %application.conversation_id,
                    message_id = %application.message_id,
                    "delivery-state completion failed"
                );
            }
        }
    } else {
        for application in &applications {
            if let Err(error) = store
                .requeue_delivery_state_application(application, "metadata publication unavailable")
                .await
            {
                tracing::warn!(
                    error = %error,
                    conversation_id = %application.conversation_id,
                    message_id = %application.message_id,
                    "delivery-state metadata retry marking failed"
                );
            }
        }
    }
}

async fn process_message_update_lane(
    state: AppState,
    scheduler: PostCommitScheduler,
    key: (String, String),
) {
    while let Some(mut request) = scheduler.pop_message_update(&key) {
        let reserved_permit = request.mutation_slot.as_ref().and_then(|slot| {
            slot.lock()
                .expect("post-commit mutation slot poisoned")
                .take()
        });
        let permit = match reserved_permit {
            Some(permit) => permit,
            None => {
                let Ok(permit) = scheduler.inner.update_in_flight.clone().acquire_owned().await else {
                    return;
                };
                permit
            }
        };
        let result = std::panic::AssertUnwindSafe(process_message_update(&state, &request))
            .catch_unwind()
            .await;
        drop(permit);
        let outcome = match result {
            Ok(outcome) => outcome,
            Err(_) => {
                tracing::error!(
                    conversation_id = %key.0,
                    message_id = %key.1,
                    "message update publication panicked; lane continues with next update"
                );
                MessageUpdateProcessOutcome::Terminal
            }
        };
        if outcome == MessageUpdateProcessOutcome::Retry && request.kind.is_committed_mutation() {
            request.attempts = request.attempts.saturating_add(1);
            let delay = Duration::from_millis(25)
                .saturating_mul(request.attempts.min(10))
                .min(Duration::from_millis(500));
            let retry_scheduler = scheduler.clone();
            let retry_state = state.clone();
            let retry_key = key.clone();
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                retry_scheduler.requeue_message_update(&retry_state, retry_key, request);
            });
        }
    }
}

async fn process_message_update(
    state: &AppState,
    request: &MessageUpdateRequest,
) -> MessageUpdateProcessOutcome {
    let update_kind = request.kind;
    let Some(store) = state.store.clone() else {
        return MessageUpdateProcessOutcome::Terminal;
    };
    let event_type = if update_kind == MessageUpdateKind::Deletion {
        "chat.message.deleted"
    } else {
        "chat.message.updated"
    };
    match store
        .load_message_enrichment_page(
            &request.conversation_id,
            &request.message_id,
            &request.member_user_ids,
        )
        .await
    {
        Ok(Some(enrichment)) => {
            let Some(message) = enrichment.page.items.first() else {
                return MessageUpdateProcessOutcome::Terminal;
            };
            let member_user_ids = enrichment.member_user_ids.clone();
            let recipient_user_id = member_user_ids
                .iter()
                .copied()
                .find(|user_id| *user_id != request.sender_user_id);
            let recipient_event = recipient_user_id.map(|user_id| {
                let payload = serialize_committed_message_snapshot_for_viewer(
                    state,
                    &enrichment.page,
                    message,
                    enrichment.conversation_task_id.as_ref(),
                    user_id,
                );
                let event = RealtimeEvent::durable(event_type, payload)
                    .with_conversation(request.conversation_id.clone());
                let encoded = Arc::from(websocket_envelope(&event));
                event.with_shared_fingerprint().with_encoded_frame(encoded)
            });
            for user_id in member_user_ids.iter().copied() {
                let event = match (user_id == request.sender_user_id, recipient_event.as_ref()) {
                    (false, Some(shared_recipient_event)) => shared_recipient_event.clone(),
                    _ => {
                        let payload = serialize_committed_message_snapshot_for_viewer(
                            state,
                            &enrichment.page,
                            message,
                            enrichment.conversation_task_id.as_ref(),
                            user_id,
                        );
                        RealtimeEvent::durable(event_type, payload)
                            .with_conversation(request.conversation_id.clone())
                            .with_shared_fingerprint()
                    }
                };
                let mut outcome = if update_kind == MessageUpdateKind::Deletion {
                    state
                        .connections
                        .publish_inbox_event(UserId(user_id), &event)
                } else {
                    state
                        .connections
                        .publish_user_event(UserId(user_id), &event)
                };
                if update_kind == MessageUpdateKind::Deletion {
                    outcome.merge(state.connections.publish_user_conversation_event(
                        UserId(user_id),
                        &request.conversation_id,
                        &event,
                    ));
                }
                if !outcome.slow_consumer_connection_ids.is_empty() {
                    tracing::warn!(
                        conversation_id = %request.conversation_id,
                        message_id = %request.message_id,
                        user_id,
                        slow_consumers = outcome.slow_consumer_connection_ids.len(),
                        "message update publication closed slow consumers"
                    );
                }
            }
            if update_kind == MessageUpdateKind::Deletion {
                if let Some(shared_publication) = request.system_publication.as_ref() {
                    let publication = shared_publication
                        .lock()
                        .expect("delete system publication poisoned")
                        .take();
                    if let Some(publication) = publication {
                        let principal = AuthPrincipal {
                            user_id: UserId(publication.actor_user_id),
                            username: String::new(),
                            role: String::new(),
                            session_id: String::new(),
                            jti: None,
                            device_id: None,
                        };
                        drop(spawn_ordered_message_created_publication_including_sender(
                            state.clone(),
                            principal,
                            publication.sent,
                            publication.ticket,
                        ));
                    }
                }
            }
            if update_kind.is_committed_mutation() {
                match store.load_unread_summaries(&member_user_ids).await {
                    Ok(summaries) => {
                        for user_id in member_user_ids.iter().copied() {
                            let summary = summaries.get(&user_id).copied().unwrap_or_default();
                            let event = RealtimeEvent::volatile(
                                "chat.unread.summary",
                                serde_json::json!({
                                    "messages_unread_total": summary.messages_unread_total,
                                    "conversations_unread": summary.conversations_unread,
                                    "mentions_unread_total": summary.mentions_unread_total,
                                }),
                            )
                            .with_conversation(request.conversation_id.clone());
                            state
                                .connections
                                .publish_inbox_event(UserId(user_id), &event);
                        }
                    }
                    Err(error) => {
                        tracing::warn!(
                            error = %error,
                            conversation_id = %request.conversation_id,
                            message_id = %request.message_id,
                            "unread summary publication after message mutation failed"
                        );
                    }
                }
            }
            MessageUpdateProcessOutcome::Published
        }
        Ok(None) => MessageUpdateProcessOutcome::Terminal,
        Err(error) => {
            tracing::warn!(
                error = %error,
                conversation_id = %request.conversation_id,
                message_id = %request.message_id,
                "message update load failed"
            );
            if update_kind.is_committed_mutation() {
                MessageUpdateProcessOutcome::Retry
            } else {
                MessageUpdateProcessOutcome::Terminal
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unit(message_id: &str) -> MetadataUnit {
        MetadataUnit {
            message_id: message_id.to_string(),
            prepared: None,
        }
    }

    #[test]
    fn metadata_pending_coalesces_same_conversation_into_one_batch() {
        let mut pending = MetadataPending::default();
        assert!(pending.push("c1".to_string(), unit("m1")).is_ok());
        assert!(pending.push("c1".to_string(), unit("m2")).is_ok());
        assert!(pending.push("c2".to_string(), unit("m3")).is_ok());
        assert_eq!(pending.total_messages, 3);

        let (conversation, units) = pending.pop_batch().expect("first batch");
        assert_eq!(conversation, "c1");
        assert_eq!(units.len(), 2);
        let (conversation, units) = pending.pop_batch().expect("second batch");
        assert_eq!(conversation, "c2");
        assert_eq!(units.len(), 1);
        assert_eq!(pending.total_messages, 0);
    }

    #[test]
    fn metadata_pending_dedupes_same_message_and_prefers_prepared_application() {
        let mut pending = MetadataPending::default();
        assert!(pending.push("c1".to_string(), unit("m1")).is_ok());
        assert!(pending.push("c1".to_string(), unit("m1")).is_ok());
        assert_eq!(pending.total_messages, 1);
        let prepared = MetadataUnit {
            message_id: "m1".to_string(),
            prepared: Some(DeliveryStateApplication {
                job_id: 7,
                attempt_count: 1,
                conversation_id: "c1".to_string(),
                message_id: "m1".to_string(),
                member_user_ids: vec![1, 2],
            }),
        };
        assert!(pending.push("c1".to_string(), prepared).is_ok());
        assert_eq!(pending.total_messages, 1);
        let (_, units) = pending.pop_batch().expect("batch");
        assert_eq!(units.len(), 1);
        assert!(units[0].prepared.is_some());
    }
}
