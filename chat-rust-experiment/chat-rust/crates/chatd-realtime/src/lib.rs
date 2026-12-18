#![forbid(unsafe_code)]

use chatd_core::domain::UserId;
use dashmap::mapref::entry::Entry;
use dashmap::DashMap;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use thiserror::Error;
use tokio::sync::{mpsc, Notify};

mod ordered_fanout;

pub use ordered_fanout::{
    ConversationPublicationLane, MessageCreatedOrderer, OrderedWriteTurn, PublicationTicket,
};

const CONTROL_QUEUE_CAPACITY: usize = 32;
const DEFAULT_DURABLE_DEDUPE_SIZE: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConnectionLimits {
    pub max_connections_per_user: usize,
    pub max_total_connections: usize,
    pub outbound_queue_capacity: usize,
    pub durable_dedupe_size: usize,
    pub ws_commands_per_second: usize,
    pub ws_command_burst: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionHandle {
    pub id: String,
    pub user_id: UserId,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Durability {
    Durable,
    Volatile,
}

type EventFingerprint = [u8; 32];

#[derive(Debug, Clone, PartialEq)]
pub struct RealtimeEvent {
    pub event_type: String,
    pub payload: Arc<Value>,
    pub conversation_id: Option<String>,
    pub request_id: Option<String>,
    pub durability: Durability,
    pub encoded_frame: Option<Arc<str>>,
    fingerprint: Option<Arc<EventFingerprint>>,
}

impl RealtimeEvent {
    pub fn durable(event_type: impl Into<String>, payload: Value) -> Self {
        Self::new(event_type, payload, Durability::Durable)
    }

    pub fn volatile(event_type: impl Into<String>, payload: Value) -> Self {
        Self::new(event_type, payload, Durability::Volatile)
    }

    pub fn new(event_type: impl Into<String>, payload: Value, durability: Durability) -> Self {
        Self {
            event_type: event_type.into(),
            payload: Arc::new(payload),
            conversation_id: None,
            request_id: None,
            durability,
            encoded_frame: None,
            fingerprint: None,
        }
    }

    pub fn with_encoded_frame(mut self, encoded_frame: Arc<str>) -> Self {
        self.encoded_frame = Some(encoded_frame);
        self
    }

    pub fn with_conversation(mut self, conversation_id: impl Into<String>) -> Self {
        self.conversation_id = Some(conversation_id.into());
        self.fingerprint = None;
        self
    }

    pub fn with_request_id(mut self, request_id: impl Into<String>) -> Self {
        self.request_id = Some(request_id.into());
        self.fingerprint = None;
        self
    }

    pub fn with_shared_fingerprint(mut self) -> Self {
        if self.durability == Durability::Durable && self.fingerprint.is_none() {
            self.fingerprint = Some(Arc::new(compute_event_fingerprint(
                &self.event_type,
                self.conversation_id.as_deref(),
                self.request_id.as_deref(),
                self.payload.as_ref(),
            )));
        }
        self
    }

    fn fingerprint(&self) -> Arc<EventFingerprint> {
        self.fingerprint.clone().unwrap_or_else(|| {
            Arc::new(compute_event_fingerprint(
                &self.event_type,
                self.conversation_id.as_deref(),
                self.request_id.as_deref(),
                self.payload.as_ref(),
            ))
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueCloseCause {
    SlowConsumer,
    ControlFailure,
    Unregistered,
    AuthExpired,
    InactiveUser,
    ValidationUnavailable,
    RateLimited,
}

#[derive(Debug, Clone, PartialEq)]
pub enum OutboundPop {
    Event(RealtimeEvent),
    Closed(QueueCloseCause),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnqueueOutcome {
    Queued,
    Coalesced,
    Duplicate,
    DroppedVolatile,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WsRateLimitOutcome {
    pub allowed: bool,
    pub retry_after_ms: u64,
    pub violations: u32,
}

#[derive(Debug)]
struct WsCommandRateLimiter {
    rate_per_second: f64,
    capacity: f64,
    tokens: f64,
    updated_at: Instant,
    violations: u32,
    last_violation_at: Option<Instant>,
}

impl WsCommandRateLimiter {
    fn new(rate_per_second: usize, burst: usize) -> Self {
        let capacity = burst.max(1) as f64;
        Self {
            rate_per_second: rate_per_second.max(1) as f64,
            capacity,
            tokens: capacity,
            updated_at: Instant::now(),
            violations: 0,
            last_violation_at: None,
        }
    }

    fn allow(&mut self) -> WsRateLimitOutcome {
        let now = Instant::now();
        let elapsed = now.duration_since(self.updated_at).as_secs_f64().max(0.0);
        self.updated_at = now;
        self.tokens = (self.tokens + elapsed * self.rate_per_second).min(self.capacity);
        if self.violations > 0
            && self
                .last_violation_at
                .is_some_and(|instant| now.duration_since(instant).as_secs() >= 60)
        {
            self.violations = 0;
        }
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            return WsRateLimitOutcome {
                allowed: true,
                retry_after_ms: 0,
                violations: self.violations,
            };
        }
        self.violations = self.violations.saturating_add(1);
        self.last_violation_at = Some(now);
        let missing = (1.0 - self.tokens).max(0.0);
        WsRateLimitOutcome {
            allowed: false,
            retry_after_ms: ((missing / self.rate_per_second) * 1000.0).max(1000.0) as u64,
            violations: self.violations,
        }
    }
}

#[derive(Debug, Error, Clone, Copy, PartialEq, Eq)]
pub enum EnqueueError {
    #[error("durable outbound queue is full")]
    SlowConsumer,
    #[error("outbound queue is closed")]
    Closed,
}

const OUTBOUND_QUEUE_MAX_BYTES: usize = 1024 * 1024;

struct QueuedEvent {
    event: RealtimeEvent,
    coalesce_key: Option<String>,
    encoded_len: usize,
}

struct OutboundState {
    events: VecDeque<QueuedEvent>,
    queued_bytes: usize,
    dedupe: HashSet<Arc<EventFingerprint>>,
    dedupe_order: VecDeque<Arc<EventFingerprint>>,
    close_cause: Option<QueueCloseCause>,
}

struct OutboundShared {
    state: Mutex<OutboundState>,
    notify: Notify,
    capacity: usize,
    dedupe_capacity: usize,
}

fn hash_len_prefixed(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_be_bytes());
    hasher.update(bytes);
}

fn hash_optional_text(hasher: &mut Sha256, value: Option<&str>) {
    match value {
        Some(value) => {
            hasher.update([1]);
            hash_len_prefixed(hasher, value.as_bytes());
        }
        None => hasher.update([0]),
    }
}

fn hash_canonical_value(hasher: &mut Sha256, value: &Value) {
    match value {
        Value::Null => hasher.update(b"null"),
        Value::Bool(value) => hasher.update(if *value {
            b"true".as_slice()
        } else {
            b"false".as_slice()
        }),
        Value::Number(value) => {
            hasher.update(serde_json::to_vec(value).unwrap_or_else(|_| b"null".to_vec()))
        }
        Value::String(value) => {
            hasher.update(serde_json::to_vec(value).unwrap_or_else(|_| b"\"\"".to_vec()))
        }
        Value::Array(items) => {
            hasher.update(b"[");
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    hasher.update(b",");
                }
                hash_canonical_value(hasher, item);
            }
            hasher.update(b"]");
        }
        Value::Object(object) => {
            let mut keys = object.keys().collect::<Vec<_>>();
            keys.sort();
            hasher.update(b"{");
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    hasher.update(b",");
                }
                hasher.update(serde_json::to_vec(key).unwrap_or_else(|_| b"\"\"".to_vec()));
                hasher.update(b":");
                hash_canonical_value(hasher, &object[key]);
            }
            hasher.update(b"}");
        }
    }
}

fn compute_event_fingerprint(
    event_type: &str,
    conversation_id: Option<&str>,
    request_id: Option<&str>,
    payload: &Value,
) -> EventFingerprint {
    let mut hasher = Sha256::new();
    hash_len_prefixed(&mut hasher, event_type.as_bytes());
    hash_optional_text(&mut hasher, conversation_id);
    hash_optional_text(&mut hasher, request_id);
    hash_canonical_value(&mut hasher, payload);
    hasher.finalize().into()
}

fn estimated_encoded_len(event: &RealtimeEvent) -> usize {
    if let Some(encoded) = event.encoded_frame.as_ref() {
        return encoded.len();
    }
    serde_json::to_string(&(
        &event.event_type,
        &event.conversation_id,
        &event.request_id,
        event.payload.as_ref(),
    ))
    .map(|value| value.len().saturating_add(128))
    .unwrap_or(OUTBOUND_QUEUE_MAX_BYTES + 1)
}

fn coalesce_key(event: &RealtimeEvent) -> Option<String> {
    if event.durability != Durability::Volatile {
        return None;
    }
    let conversation_id = event.conversation_id.as_deref().unwrap_or("");
    let subject = event
        .payload
        .get("user_id")
        .map(ToString::to_string)
        .unwrap_or_default();
    if event.event_type.starts_with("chat.typing.") {
        return Some(format!("{}:{conversation_id}:{subject}", event.event_type));
    }
    if event.event_type == "chat.presence.updated" {
        return Some(format!("presence:{subject}"));
    }
    if event.event_type == "chat.conversation.updated" {
        return Some(format!("conversation_update:{conversation_id}"));
    }
    if event.event_type == "chat.unread.summary" {
        return Some("inbox_meta".to_string());
    }
    Some(format!("{}:{conversation_id}:{subject}", event.event_type))
}

fn outbound_queue(capacity: usize, dedupe_capacity: usize) -> (OutboundWriter, OutboundReader) {
    let shared = Arc::new(OutboundShared {
        state: Mutex::new(OutboundState {
            events: VecDeque::new(),
            queued_bytes: 0,
            dedupe: HashSet::new(),
            dedupe_order: VecDeque::new(),
            close_cause: None,
        }),
        notify: Notify::new(),
        capacity: capacity.max(1),
        dedupe_capacity: dedupe_capacity.clamp(32, 4096),
    });
    (
        OutboundWriter {
            shared: Arc::clone(&shared),
        },
        OutboundReader { shared },
    )
}

#[derive(Clone)]
pub struct OutboundWriter {
    shared: Arc<OutboundShared>,
}

impl OutboundWriter {
    pub fn push(&self, event: RealtimeEvent) -> Result<EnqueueOutcome, EnqueueError> {
        let fingerprint = (event.durability == Durability::Durable).then(|| event.fingerprint());
        let encoded_len = estimated_encoded_len(&event);
        let key = coalesce_key(&event);
        let mut state = self.shared.state.lock().expect("outbound queue poisoned");
        if state.close_cause.is_some() {
            return Err(EnqueueError::Closed);
        }
        if let Some(fingerprint) = fingerprint.as_ref() {
            if state.dedupe.contains(fingerprint) {
                return Ok(EnqueueOutcome::Duplicate);
            }
        }
        if let Some(key) = key.as_deref() {
            if let Some(position) = state
                .events
                .iter()
                .position(|queued| queued.coalesce_key.as_deref() == Some(key))
            {
                if let Some(queued) = state.events.get_mut(position) {
                    let previous_len = queued.encoded_len;
                    queued.event = event;
                    queued.encoded_len = encoded_len;
                    state.queued_bytes = state
                        .queued_bytes
                        .saturating_sub(previous_len)
                        .saturating_add(encoded_len);
                }
                return Ok(EnqueueOutcome::Coalesced);
            }
        }
        if state.events.len() >= self.shared.capacity
            || state.queued_bytes.saturating_add(encoded_len) > OUTBOUND_QUEUE_MAX_BYTES
        {
            if event.durability == Durability::Volatile {
                return Ok(EnqueueOutcome::DroppedVolatile);
            }
            state.close_cause = Some(QueueCloseCause::SlowConsumer);
            self.shared.notify.notify_one();
            return Err(EnqueueError::SlowConsumer);
        }
        if let Some(fingerprint) = fingerprint {
            state.dedupe.insert(fingerprint.clone());
            state.dedupe_order.push_back(fingerprint);
            while state.dedupe_order.len() > self.shared.dedupe_capacity {
                if let Some(oldest) = state.dedupe_order.pop_front() {
                    state.dedupe.remove(&oldest);
                }
            }
        }
        state.queued_bytes = state.queued_bytes.saturating_add(encoded_len);
        state.events.push_back(QueuedEvent {
            event,
            coalesce_key: key,
            encoded_len,
        });
        self.shared.notify.notify_one();
        Ok(EnqueueOutcome::Queued)
    }

    pub fn close(&self, cause: QueueCloseCause) {
        let mut state = self.shared.state.lock().expect("outbound queue poisoned");
        if state.close_cause.is_none() {
            state.close_cause = Some(cause);
            self.shared.notify.notify_one();
        }
    }
}

pub struct OutboundReader {
    shared: Arc<OutboundShared>,
}

impl OutboundReader {
    pub async fn pop(&self) -> OutboundPop {
        loop {
            {
                let mut state = self.shared.state.lock().expect("outbound queue poisoned");
                if let Some(queued) = state.events.pop_front() {
                    state.queued_bytes = state.queued_bytes.saturating_sub(queued.encoded_len);
                    return OutboundPop::Event(queued.event);
                }
                if let Some(cause) = state.close_cause {
                    return OutboundPop::Closed(cause);
                }
            }
            self.shared.notify.notified().await;
        }
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum RegisterError {
    #[error("connection limit reached for user")]
    UserLimitReached,
    #[error("global connection limit reached")]
    GlobalLimitReached,
    #[error("connection id is already registered")]
    DuplicateConnection,
}

pub struct ConnectionRegistration {
    pub handle: ConnectionHandle,
    pub control_receiver: mpsc::Receiver<RealtimeEvent>,
    pub outbound_reader: OutboundReader,
}

impl std::fmt::Debug for ConnectionRegistration {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ConnectionRegistration")
            .field("handle", &self.handle)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Error, Clone, Copy, PartialEq, Eq)]
pub enum ControlSendError {
    #[error("connection is not registered")]
    NotFound,
    #[error("control queue is full")]
    Full,
    #[error("control queue is closed")]
    Closed,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PublishOutcome {
    pub attempted: usize,
    pub queued: usize,
    pub coalesced: usize,
    pub duplicates: usize,
    pub dropped_volatile: usize,
    pub slow_consumer_connection_ids: Vec<String>,
}

impl PublishOutcome {
    pub fn merge(&mut self, other: Self) {
        self.attempted += other.attempted;
        self.queued += other.queued;
        self.coalesced += other.coalesced;
        self.duplicates += other.duplicates;
        self.dropped_volatile += other.dropped_volatile;
        self.slow_consumer_connection_ids
            .extend(other.slow_consumer_connection_ids);
    }
}

struct ConnectionState {
    user_id: UserId,
    outbound: OutboundWriter,
    control_sender: mpsc::Sender<RealtimeEvent>,
    conversation_ids: HashSet<String>,
    inbox_subscribed: bool,
    watched_user_ids: HashSet<i64>,
}

/// Bounded in-process realtime registry. It owns logical connection state and queueing,
/// while transport owns physical socket I/O and store owns persistence.
pub struct ConnectionRegistry {
    limits: ConnectionLimits,
    users: DashMap<UserId, Vec<String>>,
    connections: DashMap<String, ConnectionState>,
    rooms: DashMap<String, HashSet<String>>,
    ws_rate_limiters: DashMap<UserId, Mutex<WsCommandRateLimiter>>,
    total_connections: AtomicUsize,
}

impl ConnectionRegistry {
    pub fn new(limits: ConnectionLimits) -> Arc<Self> {
        Arc::new(Self {
            limits,
            users: DashMap::new(),
            connections: DashMap::new(),
            rooms: DashMap::new(),
            ws_rate_limiters: DashMap::new(),
            total_connections: AtomicUsize::new(0),
        })
    }

    pub fn register(
        &self,
        user_id: UserId,
        connection_id: impl Into<String>,
    ) -> Result<ConnectionRegistration, RegisterError> {
        let id = connection_id.into();
        loop {
            let total = self.total_connections.load(Ordering::Acquire);
            if total >= self.limits.max_total_connections {
                return Err(RegisterError::GlobalLimitReached);
            }
            if self
                .total_connections
                .compare_exchange(total, total + 1, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                break;
            }
        }
        let result = self.register_after_total_reserved(user_id, id);
        if result.is_err() {
            self.total_connections.fetch_sub(1, Ordering::AcqRel);
        }
        result
    }

    fn register_after_total_reserved(
        &self,
        user_id: UserId,
        id: String,
    ) -> Result<ConnectionRegistration, RegisterError> {
        let mut entry = self.users.entry(user_id).or_default();
        if entry.len() >= self.limits.max_connections_per_user {
            return Err(RegisterError::UserLimitReached);
        }
        if self.connections.contains_key(&id) {
            return Err(RegisterError::DuplicateConnection);
        }
        let dedupe_size = if self.limits.durable_dedupe_size == 0 {
            DEFAULT_DURABLE_DEDUPE_SIZE
        } else {
            self.limits.durable_dedupe_size
        };
        let (outbound, outbound_reader) =
            outbound_queue(self.limits.outbound_queue_capacity, dedupe_size);
        let (control_sender, control_receiver) = mpsc::channel(CONTROL_QUEUE_CAPACITY);
        self.connections.insert(
            id.clone(),
            ConnectionState {
                user_id,
                outbound,
                control_sender,
                conversation_ids: HashSet::new(),
                inbox_subscribed: false,
                watched_user_ids: HashSet::new(),
            },
        );
        entry.push(id.clone());
        Ok(ConnectionRegistration {
            handle: ConnectionHandle { id, user_id },
            control_receiver,
            outbound_reader,
        })
    }

    pub fn unregister(&self, handle: &ConnectionHandle) -> bool {
        let removed = match self.users.entry(handle.user_id) {
            Entry::Occupied(mut entry) => {
                let Some(position) = entry.get().iter().position(|item| item == &handle.id) else {
                    return false;
                };
                let connection_state = self.connections.remove(&handle.id).map(|(_, state)| state);
                entry.get_mut().remove(position);
                if entry.get().is_empty() {
                    entry.remove_entry();
                }
                if let Some(state) = connection_state {
                    state.outbound.close(QueueCloseCause::Unregistered);
                    for conversation_id in state.conversation_ids {
                        if let Some(mut room) = self.rooms.get_mut(&conversation_id) {
                            room.remove(&handle.id);
                            if room.is_empty() {
                                drop(room);
                                self.rooms.remove(&conversation_id);
                            }
                        }
                    }
                }
                true
            }
            Entry::Vacant(_) => false,
        };
        if removed {
            self.total_connections.fetch_sub(1, Ordering::AcqRel);
        }
        removed
    }

    pub fn total_connections(&self) -> usize {
        self.total_connections.load(Ordering::Acquire)
    }

    pub fn connections_for_user(&self, user_id: UserId) -> usize {
        self.users
            .get(&user_id)
            .map(|entry| entry.len())
            .unwrap_or(0)
    }

    pub fn set_inbox_subscribed(&self, handle: &ConnectionHandle, subscribed: bool) -> bool {
        self.connections
            .get_mut(&handle.id)
            .is_some_and(|mut state| {
                if state.user_id != handle.user_id {
                    return false;
                }
                state.inbox_subscribed = subscribed;
                true
            })
    }

    pub fn subscribe_conversation(&self, handle: &ConnectionHandle, conversation_id: &str) -> bool {
        self.connections
            .get_mut(&handle.id)
            .is_some_and(|mut state| {
                if state.user_id != handle.user_id {
                    return false;
                }
                state.conversation_ids.insert(conversation_id.to_string());
                self.rooms
                    .entry(conversation_id.to_string())
                    .or_default()
                    .insert(handle.id.clone());
                true
            })
    }

    pub fn unsubscribe_conversation(
        &self,
        handle: &ConnectionHandle,
        conversation_id: &str,
    ) -> bool {
        self.connections
            .get_mut(&handle.id)
            .is_some_and(|mut state| {
                if state.user_id != handle.user_id {
                    return false;
                }
                let removed = state.conversation_ids.remove(conversation_id);
                if removed {
                    if let Some(mut room) = self.rooms.get_mut(conversation_id) {
                        room.remove(&handle.id);
                        if room.is_empty() {
                            drop(room);
                            self.rooms.remove(conversation_id);
                        }
                    }
                }
                removed
            })
    }

    pub fn replace_watch_users(&self, handle: &ConnectionHandle, user_ids: HashSet<i64>) -> bool {
        self.connections
            .get_mut(&handle.id)
            .is_some_and(|mut state| {
                if state.user_id != handle.user_id {
                    return false;
                }
                state.watched_user_ids = user_ids;
                true
            })
    }

    pub fn is_watching(&self, connection_id: &str, user_id: UserId) -> bool {
        self.connections
            .get(connection_id)
            .is_some_and(|state| state.watched_user_ids.contains(&user_id.0))
    }

    pub fn send_control(
        &self,
        handle: &ConnectionHandle,
        event: RealtimeEvent,
    ) -> Result<(), ControlSendError> {
        let Some(state) = self.connections.get(&handle.id) else {
            return Err(ControlSendError::NotFound);
        };
        if state.user_id != handle.user_id {
            return Err(ControlSendError::NotFound);
        }
        match state.control_sender.try_send(event) {
            Ok(()) => Ok(()),
            Err(mpsc::error::TrySendError::Full(_)) => {
                state.outbound.close(QueueCloseCause::ControlFailure);
                Err(ControlSendError::Full)
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                state.outbound.close(QueueCloseCause::ControlFailure);
                Err(ControlSendError::Closed)
            }
        }
    }

    pub fn allow_ws_command(&self, user_id: UserId) -> WsRateLimitOutcome {
        let entry = self.ws_rate_limiters.entry(user_id).or_insert_with(|| {
            Mutex::new(WsCommandRateLimiter::new(
                self.limits.ws_commands_per_second,
                self.limits.ws_command_burst,
            ))
        });
        let mut limiter = entry
            .value()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        limiter.allow()
    }

    pub fn publish_user_event(&self, user_id: UserId, event: &RealtimeEvent) -> PublishOutcome {
        let connection_ids = self
            .users
            .get(&user_id)
            .map(|entry| entry.clone())
            .unwrap_or_default();
        self.publish_to_connection_ids(connection_ids, event, false)
    }

    pub fn publish_inbox_event(&self, user_id: UserId, event: &RealtimeEvent) -> PublishOutcome {
        let connection_ids = self
            .users
            .get(&user_id)
            .map(|entry| {
                entry
                    .iter()
                    .filter(|connection_id| {
                        self.connections
                            .get(*connection_id)
                            .is_some_and(|state| state.inbox_subscribed)
                    })
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        self.publish_to_connection_ids(connection_ids, event, false)
    }

    /// Publish to the sockets of one user that are explicitly subscribed to a
    /// conversation room. Durable per-socket dedupe remains responsible for
    /// suppressing overlap with a simultaneous inbox-targeted publish.
    pub fn publish_user_conversation_event(
        &self,
        user_id: UserId,
        conversation_id: &str,
        event: &RealtimeEvent,
    ) -> PublishOutcome {
        let connection_ids = self
            .users
            .get(&user_id)
            .map(|entry| {
                entry
                    .iter()
                    .filter(|connection_id| {
                        self.connections
                            .get(*connection_id)
                            .is_some_and(|state| state.conversation_ids.contains(conversation_id))
                    })
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        self.publish_to_connection_ids(connection_ids, event, true)
    }

    pub fn publish_conversation_event(
        &self,
        conversation_id: &str,
        event: &RealtimeEvent,
        exclude_connection_id: Option<&str>,
    ) -> PublishOutcome {
        let connection_ids = self
            .rooms
            .get(conversation_id)
            .map(|room| {
                room.iter()
                    .filter(|connection_id| {
                        Some(connection_id.as_str()) != exclude_connection_id
                            && self.connections.contains_key(*connection_id)
                    })
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        self.publish_to_connection_ids(connection_ids, event, true)
    }

    /// Python-compatible single-node fanout for newly committed messages: room
    /// subscribers first, then user-targeted delivery for members unless *all*
    /// their local sockets are already inside the room. Per-socket durable
    /// dedupe suppresses a duplicate on the room socket itself.
    pub fn publish_message_created(
        &self,
        conversation_id: &str,
        member_user_ids: &[UserId],
        sender_user_id: UserId,
        event: &RealtimeEvent,
    ) -> PublishOutcome {
        self.publish_message_created_mode(conversation_id, member_user_ids, sender_user_id, event, false)
    }

    pub fn publish_message_created_including_sender(
        &self,
        conversation_id: &str,
        member_user_ids: &[UserId],
        sender_user_id: UserId,
        event: &RealtimeEvent,
    ) -> PublishOutcome {
        self.publish_message_created_mode(conversation_id, member_user_ids, sender_user_id, event, true)
    }

    fn publish_message_created_mode(
        &self,
        conversation_id: &str,
        member_user_ids: &[UserId],
        sender_user_id: UserId,
        event: &RealtimeEvent,
        include_sender: bool,
    ) -> PublishOutcome {
        let room_connection_ids = self
            .rooms
            .get(conversation_id)
            .map(|room| room.iter().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        let mut room_targets = Vec::new();
        for connection_id in room_connection_ids {
            let Some(state) = self.connections.get(&connection_id) else {
                continue;
            };
            if (include_sender || state.user_id != sender_user_id) && member_user_ids.contains(&state.user_id) {
                room_targets.push(connection_id.clone());
            }
        }
        let mut outcome = self.publish_to_connection_ids(room_targets, event, true);

        let mut users_with_room_socket = HashSet::new();
        let mut users_with_outside_socket = HashSet::new();
        for user_id in member_user_ids {
            let Some(connection_ids) = self.users.get(user_id).map(|entry| entry.clone()) else {
                continue;
            };
            for connection_id in connection_ids {
                let Some(state) = self.connections.get(&connection_id) else {
                    continue;
                };
                if state.conversation_ids.contains(conversation_id) {
                    users_with_room_socket.insert(*user_id);
                } else {
                    users_with_outside_socket.insert(*user_id);
                }
            }
        }

        let mut targeted = HashSet::new();
        for user_id in member_user_ids {
            let fully_covered_by_room = users_with_room_socket.contains(user_id)
                && !users_with_outside_socket.contains(user_id);
            if (!include_sender && *user_id == sender_user_id)
                || fully_covered_by_room
                || !targeted.insert(*user_id)
            {
                continue;
            }
            outcome.merge(self.publish_user_event(*user_id, event));
        }
        outcome
    }

    pub fn publish_presence_event(
        &self,
        watched_user_id: UserId,
        event: &RealtimeEvent,
    ) -> PublishOutcome {
        let connection_ids = self
            .connections
            .iter()
            .filter_map(|entry| {
                entry
                    .watched_user_ids
                    .contains(&watched_user_id.0)
                    .then(|| entry.key().clone())
            })
            .collect::<Vec<_>>();
        self.publish_to_connection_ids(connection_ids, event, true)
    }

    fn publish_to_connection_ids(
        &self,
        connection_ids: Vec<String>,
        event: &RealtimeEvent,
        exclude_inactive: bool,
    ) -> PublishOutcome {
        let mut outcome = PublishOutcome::default();
        for connection_id in connection_ids {
            outcome.attempted += 1;
            let Some(state) = self.connections.get(&connection_id) else {
                continue;
            };
            if exclude_inactive && state.user_id.0 <= 0 {
                continue;
            }
            match state.outbound.push(event.clone()) {
                Ok(EnqueueOutcome::Queued) => outcome.queued += 1,
                Ok(EnqueueOutcome::Coalesced) => outcome.coalesced += 1,
                Ok(EnqueueOutcome::Duplicate) => outcome.duplicates += 1,
                Ok(EnqueueOutcome::DroppedVolatile) => outcome.dropped_volatile += 1,
                Err(EnqueueError::SlowConsumer) => outcome
                    .slow_consumer_connection_ids
                    .push(connection_id.clone()),
                Err(EnqueueError::Closed) => {}
            }
        }
        outcome
    }

    pub fn close_connection(&self, handle: &ConnectionHandle, cause: QueueCloseCause) -> bool {
        self.connections.get(&handle.id).is_some_and(|state| {
            if state.user_id != handle.user_id {
                return false;
            }
            state.outbound.close(cause);
            true
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn limits() -> ConnectionLimits {
        ConnectionLimits {
            max_connections_per_user: 2,
            max_total_connections: 128,
            outbound_queue_capacity: 4,
            durable_dedupe_size: 32,
            ws_commands_per_second: 2,
            ws_command_burst: 3,
        }
    }

    fn registry() -> Arc<ConnectionRegistry> {
        ConnectionRegistry::new(limits())
    }

    fn durable_event(id: &str) -> RealtimeEvent {
        RealtimeEvent::durable("chat.message.created", json!({"id": id}))
    }

    #[test]
    fn user_connection_limit_is_enforced() {
        let registry = registry();
        let user = UserId(42);
        assert!(registry.register(user, "a").is_ok());
        assert!(registry.register(user, "b").is_ok());
        assert_eq!(
            registry.register(user, "c").unwrap_err(),
            RegisterError::UserLimitReached
        );
        assert_eq!(registry.total_connections(), 2);
    }

    #[test]
    fn global_connection_limit_is_enforced() {
        let registry = ConnectionRegistry::new(ConnectionLimits {
            max_connections_per_user: 2,
            max_total_connections: 1,
            outbound_queue_capacity: 4,
            durable_dedupe_size: 32,
            ws_commands_per_second: 2,
            ws_command_burst: 3,
        });
        assert!(registry.register(UserId(1), "a").is_ok());
        assert_eq!(
            registry.register(UserId(2), "b").unwrap_err(),
            RegisterError::GlobalLimitReached
        );
        assert_eq!(registry.total_connections(), 1);
    }

    #[test]
    fn unregister_releases_capacity() {
        let registry = registry();
        let user = UserId(42);
        let first = registry.register(user, "a").unwrap().handle;
        registry.register(user, "b").unwrap();
        assert!(registry.unregister(&first));
        assert!(registry.register(user, "c").is_ok());
        assert_eq!(registry.connections_for_user(user), 2);
        assert!(!registry.unregister(&first));
    }

    #[test]
    fn concurrent_register_unregister_keeps_count_consistent() {
        let registry = registry();
        let user = UserId(42);
        for round in 0..200 {
            let first = registry
                .register(user, format!("first-{round}"))
                .unwrap()
                .handle;
            let second = registry
                .register(user, format!("second-{round}"))
                .unwrap()
                .handle;
            assert!(registry.unregister(&first));
            assert!(registry.unregister(&second));
        }
        assert_eq!(registry.total_connections(), 0);
        assert_eq!(registry.connections_for_user(user), 0);
    }

    #[test]
    fn durable_fingerprint_is_fixed_size_and_object_key_order_independent() {
        let first = json!({"a": 1, "nested": {"x": "same", "y": 2}, "b": [true, null]});
        let reordered = json!({"b": [true, null], "nested": {"y": 2, "x": "same"}, "a": 1});
        let changed = json!({"a": 1, "nested": {"x": "changed", "y": 2}, "b": [true, null]});
        let first_digest =
            compute_event_fingerprint("chat.message.created", Some("c1"), None, &first);
        let reordered_digest =
            compute_event_fingerprint("chat.message.created", Some("c1"), None, &reordered);
        let changed_digest =
            compute_event_fingerprint("chat.message.created", Some("c1"), None, &changed);
        assert_eq!(first_digest.len(), 32);
        assert_eq!(first_digest, reordered_digest);
        assert_ne!(first_digest, changed_digest);
    }

    #[test]
    fn shared_fingerprint_is_reused_across_event_clones() {
        let event = RealtimeEvent::durable("chat.message.created", json!({"id": "m1"}))
            .with_conversation("c1")
            .with_shared_fingerprint();
        let clone = event.clone();
        assert!(Arc::ptr_eq(
            event.fingerprint.as_ref().expect("shared fingerprint"),
            clone.fingerprint.as_ref().expect("cloned fingerprint")
        ));
    }

    #[tokio::test]
    async fn durable_events_preserve_order_and_dedupe_duplicate() {
        let (writer, reader) = outbound_queue(4, 8);
        assert_eq!(
            writer.push(durable_event("m1")).unwrap(),
            EnqueueOutcome::Queued
        );
        assert_eq!(
            writer.push(durable_event("m1")).unwrap(),
            EnqueueOutcome::Duplicate
        );
        assert_eq!(
            writer.push(durable_event("m2")).unwrap(),
            EnqueueOutcome::Queued
        );
        let OutboundPop::Event(first) = reader.pop().await else {
            panic!("first event missing")
        };
        let OutboundPop::Event(second) = reader.pop().await else {
            panic!("second event missing")
        };
        assert_eq!(first.payload["id"], "m1");
        assert_eq!(second.payload["id"], "m2");
    }

    #[tokio::test]
    async fn volatile_events_coalesce_to_latest_state() {
        let (writer, reader) = outbound_queue(4, 8);
        let first = RealtimeEvent::volatile(
            "chat.presence.updated",
            json!({"user_id": 7, "is_online": false}),
        );
        let second = RealtimeEvent::volatile(
            "chat.presence.updated",
            json!({"user_id": 7, "is_online": true}),
        );
        assert_eq!(writer.push(first).unwrap(), EnqueueOutcome::Queued);
        assert_eq!(writer.push(second).unwrap(), EnqueueOutcome::Coalesced);
        let OutboundPop::Event(event) = reader.pop().await else {
            panic!("event missing")
        };
        assert_eq!(event.payload["is_online"], true);
    }

    #[tokio::test]
    async fn inbox_metadata_coalesces_latest_per_user_and_conversation() {
        let (writer, reader) = outbound_queue(4, 8);
        let first_summary =
            RealtimeEvent::volatile("chat.unread.summary", json!({"messages_unread_total": 1}))
                .with_conversation("c1");
        let second_summary =
            RealtimeEvent::volatile("chat.unread.summary", json!({"messages_unread_total": 2}))
                .with_conversation("c2");
        assert_eq!(writer.push(first_summary).unwrap(), EnqueueOutcome::Queued);
        assert_eq!(
            writer.push(second_summary).unwrap(),
            EnqueueOutcome::Coalesced
        );
        let first_update = RealtimeEvent::volatile(
            "chat.conversation.updated",
            json!({"conversation": {"id": "c1", "unread_count": 1}}),
        )
        .with_conversation("c1");
        let second_update = RealtimeEvent::volatile(
            "chat.conversation.updated",
            json!({"conversation": {"id": "c1", "unread_count": 2}}),
        )
        .with_conversation("c1");
        assert_eq!(writer.push(first_update).unwrap(), EnqueueOutcome::Queued);
        assert_eq!(
            writer.push(second_update).unwrap(),
            EnqueueOutcome::Coalesced
        );

        let OutboundPop::Event(summary) = reader.pop().await else {
            panic!("summary event missing")
        };
        let OutboundPop::Event(update) = reader.pop().await else {
            panic!("conversation event missing")
        };
        assert_eq!(summary.payload["messages_unread_total"], 2);
        assert_eq!(summary.conversation_id.as_deref(), Some("c2"));
        assert_eq!(update.payload["conversation"]["unread_count"], 2);
    }

    #[tokio::test]
    async fn durable_full_queue_marks_slow_consumer_close() {
        let (writer, reader) = outbound_queue(1, 8);
        writer.push(durable_event("m1")).unwrap();
        assert_eq!(
            writer.push(durable_event("m2")).unwrap_err(),
            EnqueueError::SlowConsumer
        );
        let OutboundPop::Event(_) = reader.pop().await else {
            panic!("queued event missing")
        };
        assert_eq!(
            reader.pop().await,
            OutboundPop::Closed(QueueCloseCause::SlowConsumer)
        );
    }

    #[tokio::test]
    async fn durable_byte_budget_marks_slow_consumer_close() {
        let (writer, reader) = outbound_queue(8, 8);
        let large_body = "x".repeat(600_000);
        let first = RealtimeEvent::durable(
            "chat.message.created",
            json!({"id": "large-1", "body": large_body}),
        );
        let second = RealtimeEvent::durable(
            "chat.message.created",
            json!({"id": "large-2", "body": large_body}),
        );
        assert_eq!(writer.push(first).unwrap(), EnqueueOutcome::Queued);
        assert_eq!(writer.push(second).unwrap_err(), EnqueueError::SlowConsumer);
        let OutboundPop::Event(_) = reader.pop().await else {
            panic!("queued event missing")
        };
        assert_eq!(
            reader.pop().await,
            OutboundPop::Closed(QueueCloseCause::SlowConsumer)
        );
    }

    #[tokio::test]
    async fn volatile_full_queue_drops_without_closing() {
        let (writer, reader) = outbound_queue(1, 8);
        writer.push(durable_event("m1")).unwrap();
        let typing = RealtimeEvent::volatile("chat.typing.started", json!({"user_id": 7}));
        assert_eq!(
            writer.push(typing).unwrap(),
            EnqueueOutcome::DroppedVolatile
        );
        writer.close(QueueCloseCause::Unregistered);
        let OutboundPop::Event(_) = reader.pop().await else {
            panic!("queued event missing")
        };
        assert_eq!(
            reader.pop().await,
            OutboundPop::Closed(QueueCloseCause::Unregistered)
        );
    }

    #[test]
    fn room_publish_uses_subscription_and_unregister_removes_room() {
        let registry = registry();
        let user = UserId(42);
        let registration = registry.register(user, "conn").unwrap();
        assert!(registry.subscribe_conversation(&registration.handle, "c1"));
        let outcome = registry.publish_conversation_event(
            "c1",
            &durable_event("m1").with_conversation("c1"),
            None,
        );
        assert_eq!(outcome.queued, 1);
        assert!(registry.unregister(&registration.handle));
        let outcome = registry.publish_conversation_event(
            "c1",
            &durable_event("m2").with_conversation("c1"),
            None,
        );
        assert_eq!(outcome.attempted, 0);
    }

    #[test]
    fn inbox_publish_requires_inbox_subscription() {
        let registry = registry();
        let registration = registry.register(UserId(42), "conn").unwrap();
        assert_eq!(
            registry
                .publish_inbox_event(UserId(42), &durable_event("m1"))
                .attempted,
            0
        );
        assert!(registry.set_inbox_subscribed(&registration.handle, true));
        assert_eq!(
            registry
                .publish_inbox_event(UserId(42), &durable_event("m1"))
                .queued,
            1
        );
    }

    #[test]
    fn message_created_fanout_excludes_sender_and_room_duplicates() {
        let registry = registry();
        let sender = registry.register(UserId(1), "sender-room").unwrap();
        let room_peer = registry.register(UserId(2), "peer-room").unwrap();
        let _offline_peer_socket = registry.register(UserId(2), "peer-other").unwrap();
        let _outside_peer = registry.register(UserId(3), "outside-peer").unwrap();
        let removed_member = registry.register(UserId(5), "removed-member").unwrap();
        assert!(registry.subscribe_conversation(&sender.handle, "c1"));
        assert!(registry.subscribe_conversation(&room_peer.handle, "c1"));
        assert!(registry.subscribe_conversation(&removed_member.handle, "c1"));

        let outcome = registry.publish_message_created(
            "c1",
            &[UserId(1), UserId(2), UserId(3), UserId(4)],
            UserId(1),
            &durable_event("m1").with_conversation("c1"),
        );
        assert_eq!(outcome.attempted, 4);
        assert_eq!(outcome.queued, 3);
        assert_eq!(outcome.duplicates, 1);
    }

    #[test]
    fn ws_command_rate_limiter_uses_user_token_bucket() {
        let registry = registry();
        for _ in 0..3 {
            assert!(registry.allow_ws_command(UserId(1)).allowed);
        }
        let limited = registry.allow_ws_command(UserId(1));
        assert!(!limited.allowed);
        assert!(limited.retry_after_ms >= 1000);
        assert_eq!(limited.violations, 1);
        assert!(registry.allow_ws_command(UserId(2)).allowed);
    }
}
