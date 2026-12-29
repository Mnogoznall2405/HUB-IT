import { useSyncExternalStore } from 'react';
import { AccessibilityInfo } from 'react-native';

// Rows and nested navigators share one platform listener while the app is mounted.
const listeners = new Set<() => void>();
let reduced = true;
let disconnect: (() => void) | undefined;

function publish(enabled: boolean) {
  if (reduced === enabled) return;
  reduced = enabled;
  listeners.forEach(notify => notify());
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (!disconnect) {
    let active = true;
    let changed = false;
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', enabled => {
      changed = true;
      if (active) publish(enabled);
    });
    disconnect = () => {
      active = false;
      subscription.remove();
    };
    void AccessibilityInfo.isReduceMotionEnabled().then(enabled => {
      if (active && !changed) publish(enabled);
    }).catch(() => { /* Keep motion disabled when the platform preference is unavailable. */ });
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size) return;
    disconnect?.();
    disconnect = undefined;
    reduced = true;
  };
}

const getSnapshot = () => reduced;

export function useReducedMotion() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
