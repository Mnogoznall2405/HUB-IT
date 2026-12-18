use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{json, Value};

#[derive(Clone, Copy, Debug)]
pub(crate) enum WriteStage {
    FanoutEnqueueExecute,
    SenderDisplayLoad,
    MentionResolution,
    OrderedPublicationWait,
    WritePermitWait,
    LaneAcquireWait,
    StoreWriteTransaction,
}

impl WriteStage {
    const ALL: [Self; 7] = [
        Self::FanoutEnqueueExecute,
        Self::SenderDisplayLoad,
        Self::MentionResolution,
        Self::OrderedPublicationWait,
        Self::WritePermitWait,
        Self::LaneAcquireWait,
        Self::StoreWriteTransaction,
    ];
}

#[derive(Default)]
pub struct WritePathMetrics {
    stages: [(AtomicU64, AtomicU64); 7],
}

impl WritePathMetrics {
    pub(crate) fn record(&self, stage: WriteStage, elapsed: Duration) {
        let index = stage as usize;
        let micros = u64::try_from(elapsed.as_micros()).unwrap_or(u64::MAX);
        self.stages[index].0.fetch_add(1, Ordering::Relaxed);
        self.stages[index].1.fetch_add(micros, Ordering::Relaxed);
    }

    pub fn reset(&self) {
        for (count, total) in &self.stages {
            count.store(0, Ordering::Relaxed);
            total.store(0, Ordering::Relaxed);
        }
    }

    pub fn snapshot(&self) -> Value {
        let mut stages = serde_json::Map::new();
        for stage in WriteStage::ALL {
            let index = stage as usize;
            let count = self.stages[index].0.load(Ordering::Relaxed);
            let sum = self.stages[index].1.load(Ordering::Relaxed);
            stages.insert(
                format!("{stage:?}"),
                json!({"count": count, "total_us": sum}),
            );
        }
        Value::Object(stages)
    }
}
