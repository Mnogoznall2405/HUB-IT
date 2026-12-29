import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { memo, useCallback, useMemo, useRef } from 'react';
import { StyleSheet } from 'react-native';
import { Gesture, GestureDetector, State } from 'react-native-gesture-handler';
import Animated, {
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import * as Haptics from 'expo-haptics';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import { isChatVoiceSurfaceLocked } from '../../chat/chatVoice';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { ChatBubble } from './ChatBubble';

export const REPLY_THRESHOLD = 44;
const MAX_OFFSET = 60;
// Rubber-band resistance past MAX_OFFSET: dx beyond the cap contributes 1/4
// of its excess, hard-capped so the bubble cannot travel far.
const OVERDRAG_FACTOR = 0.25;
const OVERDRAG_MAX = 14;

export function shouldStartReplySwipe(dx: number, dy: number): boolean {
  'worklet';
  return dx < -8 && -dx > Math.abs(dy) * 1.4;
}

export function shouldTriggerReply(dx: number): boolean {
  'worklet';
  return dx <= -REPLY_THRESHOLD;
}

export function applySwipeResistance(dx: number, minimum: number, maximum: number): number {
  'worklet';
  if (dx < minimum) return Math.max(minimum - OVERDRAG_MAX, minimum + (dx - minimum) * OVERDRAG_FACTOR);
  if (dx > maximum) return Math.min(maximum + OVERDRAG_MAX, maximum + (dx - maximum) * OVERDRAG_FACTOR);
  return dx;
}

const SPRING_CONFIG = { damping: 24, stiffness: 400, mass: 0.6 };

function fireHaptic() {
  void Haptics.selectionAsync().catch(() => undefined);
}

// JS-side release: the voice-surface lock lives in JS state, so the trigger
// guard runs here (the worklet cannot read it mid-gesture).
export function fireSwipe(onSwipeReply?: () => void) {
  if (!isChatVoiceSurfaceLocked()) onSwipeReply?.();
}

export const SwipeableChatBubble = memo(function SwipeableChatBubble({
  onSwipeReply,
  swipeEnabled = true,
  ...bubbleProps
}: React.ComponentProps<typeof ChatBubble> & {
  onSwipeReply?: () => void;
  swipeEnabled?: boolean;
}) {
  const { styles } = useChatStyles(createStyles);
  const reduceMotion = useReducedMotion();
  const offset = useSharedValue(0);
  const start = useSharedValue({ x: 0, y: 0 });
  const pastThreshold = useSharedValue(false);
  const enabled = swipeEnabled && Boolean(onSwipeReply);
  const callbackRef = useRef(onSwipeReply);
  callbackRef.current = onSwipeReply;
  const handleRelease = useCallback(() => fireSwipe(callbackRef.current), []);
  const gesture = useMemo(() => Gesture.Pan()
    .enabled(enabled)
    .maxPointers(1)
    .manualActivation(true)
    .onTouchesDown((event, manager) => {
      if (event.allTouches.length !== 1) { manager.fail(); return; }
      const touch = event.allTouches[0];
      start.value = { x: touch.absoluteX, y: touch.absoluteY };
    })
    .onTouchesMove((event, manager) => {
      if (event.state === State.ACTIVE) return;
      const touch = event.changedTouches[0];
      if (!touch) return;
      const dx = touch.absoluteX - start.value.x;
      const dy = touch.absoluteY - start.value.y;
      if (shouldStartReplySwipe(dx, dy)) manager.activate();
      else if (Math.abs(dy) > 8 || Math.abs(dx) > 8) manager.fail();
    })
    .onUpdate((event) => {
      offset.value = applySwipeResistance(Math.min(event.translationX, 0), -MAX_OFFSET, 0);
      const ready = shouldTriggerReply(event.translationX);
      if (ready && !pastThreshold.value) runOnJS(fireHaptic)();
      pastThreshold.value = ready;
    })
    .onEnd((event, success) => {
      if (success && shouldTriggerReply(event.translationX)) runOnJS(handleRelease)();
    })
    .onFinalize(() => {
      // Finalize runs after both release and cancellation. Start one spring.
      if (offset.value !== 0) offset.value = reduceMotion ? 0 : withSpring(0, SPRING_CONFIG);
      pastThreshold.value = false;
    }), [enabled, handleRelease, offset, pastThreshold, reduceMotion, start]);

  const bubbleStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: offset.value }],
  }));
  const replyStyle = useAnimatedStyle(() => ({
    opacity: interpolate(offset.value, [-REPLY_THRESHOLD, 0], [1, 0], 'clamp'),
    transform: [{ scale: interpolate(offset.value, [-REPLY_THRESHOLD, 0], [1, 0.5], 'clamp') }],
  }));

  return (
    <GestureDetector gesture={gesture}>
      <Animated.View style={styles.container}>
        {enabled ? (
          <Animated.View style={[styles.indicator, styles.replyIndicator, replyStyle]} pointerEvents="none">
            <MaterialCommunityIcons name="reply" size={22} color="#fff" />
          </Animated.View>
        ) : null}
        <Animated.View style={bubbleStyle}>
          <ChatBubble {...bubbleProps} />
        </Animated.View>
      </Animated.View>
    </GestureDetector>
  );
});

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  container: { position: 'relative' },
  indicator: {
    position: 'absolute',
    top: '50%',
    width: 34,
    height: 34,
    marginTop: -17,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 17,
    backgroundColor: chatTokens.composerActionBg,
  },
  replyIndicator: { right: 6 },
});
