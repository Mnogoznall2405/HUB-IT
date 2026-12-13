import type { NativeConnectivitySnapshot } from '../network/nativeConnectivity';

// A physical offline event right after a successful API call is held back this long
// (Wi-Fi <-> mobile handover flaps end within seconds) and then rechecked. 30 s made
// the app look online long after the network was gone.
export const RECENT_API_SUCCESS_GRACE_MS = 8_000;

export type DeferredOfflineController = {
  apply: (snapshot: NativeConnectivitySnapshot) => void;
  dispose: () => void;
};

/**
 * Physical offline events inside the API-success grace window must be retained
 * and rechecked after the grace ends (OFF-03). Online events clear the deferral.
 */
export function createDeferredOfflineConnectivityController(options: {
  getLastApiSuccessAt: () => number;
  getNow?: () => number;
  setOffline: (offline: boolean) => void;
  setKnownOnline: (online: boolean) => void;
  setVpnActive: (active: boolean) => void;
  recheck: () => Promise<NativeConnectivitySnapshot>;
  schedule?: (fn: () => void, ms: number) => unknown;
  clearSchedule?: (timer: unknown) => void;
}): DeferredOfflineController {
  const getNow = options.getNow || Date.now;
  const schedule = options.schedule || ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearSchedule = options.clearSchedule || ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let deferredTimer: unknown = null;
  let pendingOffline: NativeConnectivitySnapshot | null = null;
  let active = true;
  let generation = 0;
  // Snapshots carry the native change timestamp: a stale read or event must
  // never undo a newer state that was already applied.
  let lastAcceptedChangedAtMs = 0;

  const clearDeferred = () => {
    if (deferredTimer != null) {
      clearSchedule(deferredTimer);
      deferredTimer = null;
    }
    pendingOffline = null;
  };

  const apply = (snapshot: NativeConnectivitySnapshot) => {
    if (!active || !snapshot.available) return;
    if (snapshot.changedAtMs < lastAcceptedChangedAtMs) return;
    lastAcceptedChangedAtMs = snapshot.changedAtMs;
    generation += 1;
    const canReachNetwork = snapshot.connected || snapshot.online;
    options.setVpnActive(snapshot.transport === 'vpn');
    if (canReachNetwork) {
      clearDeferred();
      options.setOffline(false);
      options.setKnownOnline(true);
      return;
    }
    const lastSuccess = options.getLastApiSuccessAt();
    const withinGrace = lastSuccess > 0
      && getNow() - lastSuccess <= RECENT_API_SUCCESS_GRACE_MS;
    if (!withinGrace) {
      clearDeferred();
      options.setOffline(true);
      options.setKnownOnline(false);
      return;
    }
    pendingOffline = snapshot;
    if (deferredTimer) return;
    const delay = Math.max(0, RECENT_API_SUCCESS_GRACE_MS - (getNow() - lastSuccess));
    deferredTimer = schedule(() => {
      deferredTimer = null;
      if (!active || !pendingOffline) return;
      const pendingChangedAtMs = pendingOffline.changedAtMs;
      pendingOffline = null;
      const lease = generation;
      void options.recheck().then((current) => {
        if (!active || lease !== generation) return;
        if (!current.available) {
          options.setOffline(true);
          options.setKnownOnline(false);
          return;
        }
        // A recheck answer older than the drop itself cannot cancel the
        // offline decision: it describes the world before the disconnect.
        const stale = current.changedAtMs < pendingChangedAtMs;
        const recovered = !stale && (current.connected || current.online);
        if (!stale) {
          lastAcceptedChangedAtMs = Math.max(lastAcceptedChangedAtMs, current.changedAtMs);
          options.setVpnActive(current.transport === 'vpn');
        }
        options.setOffline(!recovered);
        options.setKnownOnline(recovered);
      }).catch(() => {
        if (!active || lease !== generation) return;
        options.setOffline(true);
        options.setKnownOnline(false);
      });
    }, delay);
  };

  return {
    apply,
    dispose: () => {
      active = false;
      clearDeferred();
    },
  };
}
