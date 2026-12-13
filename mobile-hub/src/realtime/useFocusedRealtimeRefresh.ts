import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { hubRealtimeSocket } from './hubRealtimeSocket';

type Options = {
  enabled: boolean;
  subscribe: (invalidate: () => void) => (() => void)[];
  refresh: () => void;
  delayMs?: number;
  loadsOnFocus?: boolean;
  onResume?: () => void;
};

// Standalone screen renderers may provide a router without navigation events.
const useScreenFocusEffect = useFocusEffect ?? useEffect;

function isForeground(state: string | null | undefined) {
  return state !== 'background' && state !== 'inactive';
}

/** Listen while hidden, but retain only a single invalidation, never its payload. */
export function useFocusedRealtimeRefresh({
  enabled, subscribe, refresh, delayMs = 100, loadsOnFocus = false, onResume,
}: Options) {
  const focused = useRef(false);
  const deferredSubscription = useRef<Options['subscribe'] | null>(null);
  const focusChanged = useRef<(() => void) | null>(null);
  const latest = useRef({ refresh, onResume });
  useLayoutEffect(() => { latest.current = { refresh, onResume }; }, [refresh, onResume]);

  useScreenFocusEffect(useCallback(() => {
    focused.current = true;
    focusChanged.current?.();
    return () => {
      focused.current = false;
      focusChanged.current?.();
    };
  }, []));

  useEffect(() => {
    if (!enabled) return;
    let active = isForeground(AppState.currentState);
    let dirty = deferredSubscription.current === subscribe;
    deferredSubscription.current = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cancel = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const flush = () => {
      timer = null;
      if (!dirty || !focused.current || !active || !isForeground(AppState.currentState)) return;
      dirty = false;
      latest.current.refresh();
    };
    const schedule = () => {
      if (!focused.current || !active) {
        cancel();
        return;
      }
      if (!dirty || timer !== null) return;
      if (delayMs === 0) flush();
      else timer = setTimeout(flush, delayMs);
    };
    const invalidate = () => {
      dirty = true;
      schedule();
    };
    focusChanged.current = () => {
      if (focused.current && loadsOnFocus) dirty = false;
      schedule();
    };
    const appState = AppState.isAvailable === false ? undefined : AppState.addEventListener('change', (state) => {
      const resumed = !active && state === 'active';
      active = isForeground(state);
      if (resumed && latest.current.onResume) {
        if (focused.current) {
          dirty = false;
          latest.current.onResume();
          return;
        }
        dirty = true;
      }
      schedule();
    });
    const releases = [
      ...subscribe(invalidate),
      hubRealtimeSocket.on('hub.realtime.connected', invalidate),
    ];
    schedule();
    return () => {
      // Preserve only the pending signal for the same hidden screen across offline toggles.
      deferredSubscription.current = dirty && !focused.current && !loadsOnFocus ? subscribe : null;
      cancel();
      focusChanged.current = null;
      appState?.remove();
      releases.forEach((release) => release());
    };
  }, [delayMs, enabled, loadsOnFocus, subscribe]);
}
