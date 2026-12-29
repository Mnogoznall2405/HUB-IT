import { useIsFocused } from 'expo-router';
import { useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import health from '../../../modules/hubit-device-health';
import { useReducedMotion } from '../../accessibility/useReducedMotion';

const useScreenFocused = useIsFocused ?? (() => true);

// Cards on the same screen share the platform subscription. While no card is
// listening, read the current state before the next animation can mount.
const listeners = new Set<() => void>();
let subscription: ReturnType<typeof AppState.addEventListener> | undefined;
const getActive = () => AppState.currentState !== 'inactive' && AppState.currentState !== 'background';
const skip = () => () => {};
const inactive = () => false;

function subscribe(notify: () => void) {
  if (AppState.isAvailable === false) return () => {};
  listeners.add(notify);
  if (!subscription) {
    subscription = AppState.addEventListener('change', () => {
      listeners.forEach(listener => listener());
    });
  }
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      subscription?.remove();
      subscription = undefined;
    }
  };
}

/** For continuous decoration only. Keep the underlying control available when off. */
export function useMotionActive(enabled = true): boolean {
  const focused = useScreenFocused();
  const reduced = useReducedMotion();
  const allowed = enabled && focused && !reduced && !health?.lowRamDevice;
  return useSyncExternalStore(allowed ? subscribe : skip, allowed ? getActive : inactive, inactive);
}
