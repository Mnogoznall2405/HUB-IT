import {
  drainOfflineCommandQueue,
  getOfflineCommandCount,
  subscribeOfflineCommandQueue,
} from './offlineCommandQueue';

const READ_RETRY_DELAYS_MS = [5_000, 15_000, 60_000];

export function watchReadQueue(userId: number, isActive: () => boolean) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let disposed = false;

  function cancel() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function schedule(attempt: number) {
    if (disposed || !isActive() || timer !== null || attempt >= READ_RETRY_DELAYS_MS.length) return;
    timer = setTimeout(() => {
      timer = null;
      void drain(attempt + 1);
    }, READ_RETRY_DELAYS_MS[attempt]);
  }

  async function drain(attempt = 0) {
    if (disposed || !isActive() || running || timer !== null) return;
    running = true;
    try {
      // Queue notifications count all accounts, not just this session.
      if (attempt > 0 && (await getOfflineCommandCount(userId)) === 0) return;
      if (disposed || !isActive()) return;
      if (await drainOfflineCommandQueue(userId)) schedule(attempt);
    } catch {
      // Storage failures wait for the next lifecycle or queue event.
    } finally {
      running = false;
    }
  }

  const unsubscribe = subscribeOfflineCommandQueue((count) => {
    // Each drain also emits changes. Only its final remainder controls backoff.
    if (running) return;
    if (count) schedule(0);
    else cancel();
  });
  return {
    drain: () => drain(),
    cancel,
    dispose() {
      disposed = true;
      cancel();
      unsubscribe();
    },
  };
}
