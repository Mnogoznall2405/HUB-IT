import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import { StyleSheet } from 'react-native';
import { useWindowLayout } from '../layout/useWindowLayout';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import {
  BACK_SWIPE_START_DP,
  CHAT_BACK_RECOVERY_MS,
  shouldEngageEdgeBackSwipe,
} from '../../chat/chatGestures';

export const BACK_GESTURE_TRIGGER_RATIO = 0.35;
export const BACK_GESTURE_VELOCITY = 500; // RNGH reports points per second
const restoreSpring = { damping: 26, stiffness: 320, mass: 0.7 };

export function shouldCommitBackGesture(
  dx: number,
  velocityX: number,
  width: number,
): boolean {
  'worklet';
  return dx >= width * BACK_GESTURE_TRIGGER_RATIO
    || (dx >= 28 && velocityX >= BACK_GESTURE_VELOCITY);
}

/**
 * Interactive drag-to-go-back: wraps the whole thread screen. The Pan uses
 * manual activation so a reply-swipe starting on a bubble (dx>8) wins first,
 * and this gesture only engages for horizontal drags started in the left half
 * of the screen. The native stack owns the exit animation once the user lets go.
 */
export const ChatInteractiveBackGesture = memo(function ChatInteractiveBackGesture({
  enabled = true,
  onBack,
  children,
}: {
  enabled?: boolean;
  /** True when the navigator is leaving the thread, false for a local layer or guard. */
  onBack: () => boolean;
  children: React.ReactNode;
}) {
  const { width } = useWindowLayout();
  const reduceMotion = useReducedMotion();
  const dragX = useSharedValue(0);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);
  const swipeId = useSharedValue(0);
  const recovery = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (recovery.current !== null) clearTimeout(recovery.current);
  }, []);
  const commitBack = useCallback((id: number) => {
    if (recovery.current !== null) clearTimeout(recovery.current);
    const leaving = onBack();
    if (reduceMotion) return;
    if (!leaving) {
      dragX.value = withSpring(0, restoreSpring);
      return;
    }
    // A dropped pop must not strand the header and its touch targets offscreen.
    recovery.current = setTimeout(() => {
      if (swipeId.value === id && dragX.value > 0) dragX.value = withSpring(0, restoreSpring);
    }, CHAT_BACK_RECOVERY_MS);
  }, [dragX, onBack, reduceMotion, swipeId]);

  const gesture = useMemo(() => Gesture.Pan()
    .enabled(enabled)
    .manualActivation(true)
    .onTouchesDown((event) => {
      const touch = event.allTouches[0];
      if (touch) { startX.value = touch.x; startY.value = touch.y; }
    })
    .onTouchesMove((event, manager) => {
      const touch = event.changedTouches[0];
      if (!touch) return;
      // Only the left half: right-side right-drags belong to reply swipes.
      if (startX.value > width / 2) { manager.fail(); return; }
      const dx = touch.x - startX.value;
      const dy = touch.y - startY.value;
      if (dx >= BACK_SWIPE_START_DP && shouldEngageEdgeBackSwipe(dx, dy)) {
        manager.activate();
      } else if (Math.abs(dy) > 18 && Math.abs(dy) > Math.abs(dx)) {
        manager.fail();
      }
    })
    .onStart(() => { swipeId.value += 1; })
    .onUpdate((event) => {
      dragX.value = Math.max(0, event.translationX);
    })
    .onEnd((event, success) => {
      const commit = success && shouldCommitBackGesture(event.translationX, event.velocityX, width);
      if (commit) {
        if (reduceMotion) dragX.value = 0;
        runOnJS(commitBack)(swipeId.value);
        return;
      }
      dragX.value = reduceMotion || dragX.value <= 0 ? 0 : withSpring(0, restoreSpring);
    }), [commitBack, dragX, enabled, reduceMotion, startX, startY, swipeId, width]);

  const screenStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: dragX.value }],
  }));

  return (
    <GestureDetector gesture={gesture}>
      <Animated.View style={[styles.container, screenStyle]}>
        {children}
      </Animated.View>
    </GestureDetector>
  );
});

const styles = StyleSheet.create({
  container: { flex: 1 },
});
