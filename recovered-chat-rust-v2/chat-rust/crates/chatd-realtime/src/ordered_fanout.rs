use std::collections::{BTreeMap, BTreeSet};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex};

use dashmap::DashMap;
use tokio::sync::{oneshot, OwnedMutexGuard, OwnedSemaphorePermit, Semaphore};

const MAX_ORDERED_PUBLICATIONS_PER_CONVERSATION: usize = 256;
const IDLE_LANE_CLEANUP_THRESHOLD: usize = 1024;

type Publication = Box<dyn FnOnce() + Send + 'static>;

struct ReadyPublication {
    publish: Publication,
    completion: oneshot::Sender<()>,
    _permit: OwnedSemaphorePermit,
}

struct LaneState {
    next_seq: Option<i64>,
    pending: BTreeMap<i64, Option<ReadyPublication>>,
    skipped: BTreeSet<i64>,
    draining: bool,
    fail_open_missing_head: bool,
}

impl Default for LaneState {
    fn default() -> Self {
        Self {
            next_seq: None,
            pending: BTreeMap::new(),
            skipped: BTreeSet::new(),
            draining: false,
            fail_open_missing_head: true,
        }
    }
}

impl LaneState {
    fn advance_past_skipped(&mut self) {
        while let Some(next_seq) = self.next_seq {
            if !self.skipped.remove(&next_seq) {
                break;
            }
            self.next_seq = next_seq.checked_add(1);
        }
    }

    fn drain_ready(&mut self) -> Vec<ReadyPublication> {
        let mut publications = Vec::new();
        while let Some(mut next_seq) = self.next_seq {
            self.advance_past_skipped();
            next_seq = self.next_seq.unwrap_or(next_seq);
            if !self.pending.contains_key(&next_seq) {
                // Because write mutex registration is ordered before the next
                // write can commit, a higher pending key means the missing head
                // can no longer appear in this homogeneous process. Advancing
                // is a fail-open availability fallback for cancellation or an
                // ambiguous post-commit hole; durable repair remains required.
                if self.fail_open_missing_head {
                    if let Some((&pending_seq, _)) = self.pending.range(next_seq..).next() {
                        self.next_seq = Some(pending_seq);
                        next_seq = pending_seq;
                    }
                }
            }
            if !self
                .pending
                .get(&next_seq)
                .is_some_and(|ready| ready.is_some())
            {
                break;
            }
            let Some((_, Some(ready))) = self.pending.remove_entry(&next_seq) else {
                break;
            };
            self.next_seq = next_seq.checked_add(1);
            publications.push(ready);
        }
        publications
    }
}

/// Per-conversation local ordering lane for the current single-node write gate.
///
/// The lane keys publications by `conversation_seq`. Its write mutex is only a
/// process-local registration barrier: while it is held across the write
/// transaction, registration order cannot invert the already durable sequence
/// allocation order. This is deliberately not a multi-node ordering authority;
/// a PostgreSQL-backed repair/dispatcher remains required.
pub struct ConversationPublicationLane {
    write_mutex: Arc<tokio::sync::Mutex<()>>,
    state: Mutex<LaneState>,
    publish_slots: Arc<Semaphore>,
}

impl Default for ConversationPublicationLane {
    fn default() -> Self {
        Self {
            write_mutex: Arc::new(tokio::sync::Mutex::new(())),
            state: Mutex::new(LaneState::default()),
            publish_slots: Arc::new(Semaphore::new(MAX_ORDERED_PUBLICATIONS_PER_CONVERSATION)),
        }
    }
}

impl ConversationPublicationLane {
    pub fn strict_for_benchmark() -> Self {
        let lane = Self::default();
        lane.state
            .lock()
            .expect("ordered publication lane poisoned")
            .fail_open_missing_head = false;
        lane
    }

    pub fn preseed_next_seq_for_benchmark(&self, next_seq: i64) {
        let mut state = self
            .state
            .lock()
            .expect("ordered publication lane poisoned");
        assert!(
            state.pending.is_empty() && state.next_seq.is_none(),
            "benchmark lane horizon must be preseeded before writes"
        );
        state.next_seq = Some(next_seq);
    }

    /// Serialize the write transaction for one conversation and reserve one
    /// bounded publication slot. Ticket registration happens only after a
    /// successful commit, so rollback cannot create a phantom publication.
    pub async fn acquire_write_turn(self: &Arc<Self>) -> OrderedWriteTurn {
        let permit = self
            .publish_slots
            .clone()
            .acquire_owned()
            .await
            .expect("ordered publication semaphore is never closed");
        let guard = self.write_mutex.clone().lock_owned().await;
        OrderedWriteTurn {
            lane: self.clone(),
            permit: Some(permit),
            _guard: Some(guard),
        }
    }

    pub async fn acquire_write_turn_without_mutex_for_benchmark(
        self: &Arc<Self>,
    ) -> OrderedWriteTurn {
        let permit = self
            .publish_slots
            .clone()
            .acquire_owned()
            .await
            .expect("ordered publication semaphore is never closed");
        OrderedWriteTurn {
            lane: self.clone(),
            permit: Some(permit),
            _guard: None,
        }
    }

    fn cancel(self: &Arc<Self>, conversation_seq: i64) {
        let should_drain = {
            let mut state = self
                .state
                .lock()
                .expect("ordered publication lane poisoned");
            state.pending.remove(&conversation_seq);
            // A registered ticket means the message already committed. Cancellation
            // is a live-fanout loss that only durable repair can correct; marking it
            // skipped is a fail-open availability fallback, not recovery.
            state.skipped.insert(conversation_seq);
            if state.next_seq == Some(conversation_seq) {
                state.next_seq = conversation_seq.checked_add(1);
            }
            state.advance_past_skipped();
            if state.draining {
                false
            } else {
                state.draining = true;
                true
            }
        };
        if should_drain {
            Self::spawn_drain(self);
        }
    }

    fn offer(self: &Arc<Self>, conversation_seq: i64, ready: ReadyPublication) {
        let should_drain = {
            let mut state = self
                .state
                .lock()
                .expect("ordered publication lane poisoned");
            state.pending.insert(conversation_seq, Some(ready));
            if state.draining {
                false
            } else {
                state.draining = true;
                true
            }
        };
        if should_drain {
            Self::spawn_drain(self);
        }
    }

    fn spawn_drain(lane: &Arc<Self>) {
        let lane = lane.clone();
        tokio::spawn(async move {
            lane.drain_loop().await;
        });
    }

    async fn drain_loop(&self) {
        loop {
            let publications = {
                let mut state = self
                    .state
                    .lock()
                    .expect("ordered publication lane poisoned");
                let publications = state.drain_ready();
                if publications.is_empty() {
                    state.draining = false;
                    return;
                }
                publications
            };
            publish_ready(publications);
            tokio::task::yield_now().await;
        }
    }

    fn is_idle(&self) -> bool {
        self.state
            .lock()
            .expect("ordered publication lane poisoned")
            .pending
            .is_empty()
            && self.publish_slots.available_permits() == MAX_ORDERED_PUBLICATIONS_PER_CONVERSATION
    }

    #[cfg(test)]
    fn pending_len(&self) -> usize {
        self.state
            .lock()
            .expect("ordered publication lane poisoned")
            .pending
            .len()
    }
}

fn publish_ready(publications: Vec<ReadyPublication>) {
    for ready in publications {
        let ReadyPublication {
            publish,
            completion,
            _permit,
        } = ready;
        if catch_unwind(AssertUnwindSafe(publish)).is_ok() {
            let _ = completion.send(());
        }
        // On panic the completion sender is dropped, so the waiting write gets
        // an enqueue failure instead of a false successful ACK. The isolated
        // panic must not drop the rest of an already drained batch.
    }
}

pub struct OrderedWriteTurn {
    lane: Arc<ConversationPublicationLane>,
    permit: Option<OwnedSemaphorePermit>,
    _guard: Option<OwnedMutexGuard<()>>,
}

impl OrderedWriteTurn {
    /// Register a successfully committed write. Dropping the turn without this
    /// call represents rollback/error and does not create an ordering gap.
    pub fn committed(mut self, conversation_seq: i64, dedup_hit: bool) -> PublicationTicket {
        let permit = self
            .permit
            .take()
            .expect("ordered write turn permit missing");
        let mut state = self
            .lane
            .state
            .lock()
            .expect("ordered publication lane poisoned");
        let already_pending = state.pending.contains_key(&conversation_seq);
        let already_released = state
            .next_seq
            .is_some_and(|next_seq| conversation_seq < next_seq);

        if dedup_hit {
            // A retry of an already committed logical message is not a new
            // ordering element and must not mutate the lane horizon. It still
            // performs the compatibility fanout immediately: suppressing it
            // could produce a successful ACK before any critical enqueue when
            // the original publication is still being prepared or was lost.
            drop(state);
            return PublicationTicket {
                lane: self.lane.clone(),
                conversation_seq,
                permit: Some(permit),
                registered: false,
            };
        }

        if state.next_seq.is_none() {
            state.next_seq = Some(conversation_seq);
        }
        if already_pending || already_released {
            drop(state);
            return PublicationTicket {
                lane: self.lane.clone(),
                conversation_seq,
                permit: Some(permit),
                registered: false,
            };
        }

        state.pending.insert(conversation_seq, None);
        drop(state);
        PublicationTicket {
            lane: self.lane.clone(),
            conversation_seq,
            permit: Some(permit),
            registered: true,
        }
    }
}

pub struct PublicationTicket {
    lane: Arc<ConversationPublicationLane>,
    conversation_seq: i64,
    permit: Option<OwnedSemaphorePermit>,
    registered: bool,
}

impl PublicationTicket {
    /// Offer a fully prepared publication. Payload preparation is intentionally
    /// outside the lane; only the final enqueue is ordered.
    pub fn publish(mut self, publish: Publication) -> oneshot::Receiver<()> {
        let permit = self
            .permit
            .take()
            .expect("publication ticket permit missing");
        let (completion, receiver) = oneshot::channel();
        if !self.registered {
            publish();
            drop(permit);
            let _ = completion.send(());
            return receiver;
        }
        self.registered = false;
        self.lane.offer(
            self.conversation_seq,
            ReadyPublication {
                publish,
                completion,
                _permit: permit,
            },
        );
        receiver
    }
}

impl Drop for PublicationTicket {
    fn drop(&mut self) {
        if self.registered {
            self.registered = false;
            self.lane.cancel(self.conversation_seq);
        }
    }
}

/// Process-local lane registry. Lane lifetime is intentionally conservative in
/// this experimental implementation; replacing it with a durable dispatcher is
/// a required multi-node gate rather than an optional optimization.
#[derive(Default)]
pub struct MessageCreatedOrderer {
    lanes: DashMap<String, Arc<ConversationPublicationLane>>,
}

impl MessageCreatedOrderer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn lane(&self, conversation_id: &str) -> Arc<ConversationPublicationLane> {
        if self.lanes.len() > IDLE_LANE_CLEANUP_THRESHOLD {
            self.lanes
                .retain(|_, lane| Arc::strong_count(lane) > 1 || !lane.is_idle());
        }
        self.lanes
            .entry(conversation_id.to_string())
            .or_insert_with(|| Arc::new(ConversationPublicationLane::default()))
            .clone()
    }

    pub fn strict_preseeded_lane_for_benchmark(
        &self,
        conversation_id: &str,
        next_seq: i64,
    ) -> Arc<ConversationPublicationLane> {
        let lane = self
            .lanes
            .entry(conversation_id.to_string())
            .or_insert_with(|| Arc::new(ConversationPublicationLane::strict_for_benchmark()))
            .clone();
        lane.preseed_next_seq_for_benchmark(next_seq);
        lane
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn strict_preseeded_lane_tolerates_registration_inversion_without_mutex() {
        let lane = Arc::new(ConversationPublicationLane::strict_for_benchmark());
        lane.preseed_next_seq_for_benchmark(11);
        let second_turn = lane.acquire_write_turn_without_mutex_for_benchmark().await;
        let first_turn = lane.acquire_write_turn_without_mutex_for_benchmark().await;
        let second = second_turn.committed(12, false);
        let first = first_turn.committed(11, false);
        let published = Arc::new(Mutex::new(Vec::new()));
        let published_clone = published.clone();
        let second_completion = second.publish(Box::new(move || {
            published_clone.lock().expect("published").push(12);
        }));
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert!(published.lock().expect("published").is_empty());
        let published_clone = published.clone();
        let first_completion = first.publish(Box::new(move || {
            published_clone.lock().expect("published").push(11);
        }));
        first_completion.await.expect("first publication completed");
        second_completion
            .await
            .expect("second publication completed");
        assert_eq!(*published.lock().expect("published"), vec![11, 12]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reversed_ready_publications_are_released_in_conversation_seq_order() {
        let lane = Arc::new(ConversationPublicationLane::default());
        let first = lane.acquire_write_turn().await.committed(11, false);
        let second = lane.acquire_write_turn().await.committed(12, false);
        let published = Arc::new(Mutex::new(Vec::new()));

        let published_clone = published.clone();
        let second_completion = second.publish(Box::new(move || {
            published_clone.lock().expect("published").push(12);
        }));
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert!(published.lock().expect("published").is_empty());
        assert_eq!(lane.pending_len(), 2);

        let published_clone = published.clone();
        let first_completion = first.publish(Box::new(move || {
            published_clone.lock().expect("published").push(11);
        }));
        first_completion.await.expect("first publication completed");
        second_completion
            .await
            .expect("second publication completed");
        assert_eq!(*published.lock().expect("published"), vec![11, 12]);
        assert_eq!(lane.pending_len(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancelled_committed_ticket_releases_following_publication_as_fallback() {
        let lane = Arc::new(ConversationPublicationLane::default());
        let first = lane.acquire_write_turn().await.committed(21, false);
        let second = lane.acquire_write_turn().await.committed(22, false);
        drop(first);
        let published = Arc::new(Mutex::new(Vec::new()));
        let published_clone = published.clone();
        let completion = second.publish(Box::new(move || {
            published_clone.lock().expect("published").push(22);
        }));
        completion.await.expect("second publication completed");
        assert_eq!(*published.lock().expect("published"), vec![22]);
        assert_eq!(lane.pending_len(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dedupe_hit_bypasses_ordering_but_still_completes_critical_enqueue() {
        let lane = Arc::new(ConversationPublicationLane::default());
        let original = lane.acquire_write_turn().await.committed(31, false);
        let duplicate = lane.acquire_write_turn().await.committed(31, true);
        let next = lane.acquire_write_turn().await.committed(32, false);
        let published = Arc::new(Mutex::new(Vec::new()));

        let published_clone = published.clone();
        let duplicate_completion = duplicate.publish(Box::new(move || {
            published_clone.lock().expect("published").push(31);
        }));
        duplicate_completion
            .await
            .expect("duplicate publication completed");
        assert_eq!(*published.lock().expect("published"), vec![31]);

        let published_clone = published.clone();
        let next_completion = next.publish(Box::new(move || {
            published_clone.lock().expect("published").push(32);
        }));
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert_eq!(*published.lock().expect("published"), vec![31]);

        let published_clone = published.clone();
        let original_completion = original.publish(Box::new(move || {
            published_clone.lock().expect("published").push(31);
        }));
        original_completion
            .await
            .expect("original publication completed");
        next_completion.await.expect("next publication completed");
        assert_eq!(*published.lock().expect("published"), vec![31, 31, 32]);
        assert_eq!(lane.pending_len(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn first_dedupe_hit_replay_does_not_poison_fresh_sequence_horizon() {
        let lane = Arc::new(ConversationPublicationLane::default());
        let duplicate = lane.acquire_write_turn().await.committed(35, true);
        let fresh = lane.acquire_write_turn().await.committed(36, false);
        let published = Arc::new(Mutex::new(Vec::new()));

        let published_clone = published.clone();
        let duplicate_completion = duplicate.publish(Box::new(move || {
            published_clone.lock().expect("published").push(35);
        }));
        duplicate_completion
            .await
            .expect("duplicate replay completed");
        let published_clone = published.clone();
        let fresh_completion = fresh.publish(Box::new(move || {
            published_clone.lock().expect("published").push(36);
        }));
        fresh_completion.await.expect("fresh publication completed");
        assert_eq!(*published.lock().expect("published"), vec![35, 36]);
        assert_eq!(lane.pending_len(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reentrant_ready_offer_waits_for_current_publication_to_finish() {
        let lane = Arc::new(ConversationPublicationLane::default());
        let first = lane.acquire_write_turn().await.committed(41, false);
        let second = lane.acquire_write_turn().await.committed(42, false);
        let events = Arc::new(Mutex::new(Vec::new()));
        let second_completion_holder = Arc::new(Mutex::new(None));

        let events_clone = events.clone();
        let holder_clone = second_completion_holder.clone();
        let mut second = Some(second);
        let first_completion = first.publish(Box::new(move || {
            events_clone.lock().expect("events").push("start-41");
            let second_ticket = second.take().expect("second ticket");
            let events_second = events_clone.clone();
            let completion = second_ticket.publish(Box::new(move || {
                events_second.lock().expect("events").push("start-42");
            }));
            *holder_clone.lock().expect("completion holder") = Some(completion);
            events_clone.lock().expect("events").push("end-41");
        }));

        first_completion.await.expect("first publication completed");
        let second_completion = second_completion_holder
            .lock()
            .expect("completion holder")
            .take()
            .expect("second completion receiver");
        second_completion
            .await
            .expect("second publication completed");
        assert_eq!(
            *events.lock().expect("events"),
            vec!["start-41", "end-41", "start-42"]
        );
        assert_eq!(lane.pending_len(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn non_head_cancellation_is_skipped_when_lane_reaches_it() {
        let lane = Arc::new(ConversationPublicationLane::default());
        let first = lane.acquire_write_turn().await.committed(51, false);
        let second = lane.acquire_write_turn().await.committed(52, false);
        let third = lane.acquire_write_turn().await.committed(53, false);
        drop(second);
        let published = Arc::new(Mutex::new(Vec::new()));

        let published_clone = published.clone();
        let first_completion = first.publish(Box::new(move || {
            published_clone.lock().expect("published").push(51);
        }));
        first_completion.await.expect("first publication completed");
        let published_clone = published.clone();
        let third_completion = third.publish(Box::new(move || {
            published_clone.lock().expect("published").push(53);
        }));
        third_completion.await.expect("third publication completed");
        assert_eq!(*published.lock().expect("published"), vec![51, 53]);
        assert_eq!(lane.pending_len(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn panicking_publication_fails_its_completion_without_dropping_following_batch() {
        let lane = Arc::new(ConversationPublicationLane::default());
        let first = lane.acquire_write_turn().await.committed(61, false);
        let second = lane.acquire_write_turn().await.committed(62, false);
        let published = Arc::new(Mutex::new(Vec::new()));

        let published_clone = published.clone();
        let second_completion = second.publish(Box::new(move || {
            published_clone.lock().expect("published").push(62);
        }));
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert!(published.lock().expect("published").is_empty());

        let first_completion = first.publish(Box::new(|| panic!("intentional test panic")));
        assert!(first_completion.await.is_err());
        second_completion
            .await
            .expect("second publication completed despite first panic");
        assert_eq!(*published.lock().expect("published"), vec![62]);
        assert_eq!(lane.pending_len(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn publication_slots_are_released_after_ordered_enqueue() {
        let lane = Arc::new(ConversationPublicationLane::default());
        let ticket = lane.acquire_write_turn().await.committed(41, false);
        assert_eq!(lane.publish_slots.available_permits(), 255);
        let completion = ticket.publish(Box::new(|| {}));
        completion.await.expect("publication completed");
        assert_eq!(lane.publish_slots.available_permits(), 256);
    }
}
