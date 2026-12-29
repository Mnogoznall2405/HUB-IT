import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Animated, Easing } from 'react-native';
import Reanimated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import type { ChatMessage } from '../../api/types';

export type ChatMessageEnterKind = 'outgoing' | 'incoming';

export const CHAT_MESSAGE_ENTER_DURATION_MS = 250;

export function chatMessageMotionKey(
  message: Pick<ChatMessage, 'id' | 'client_message_id' | 'sender_user_id'>,
): string {
  const clientMessageId = String(message.client_message_id || '').trim();
  const senderId = Number(message.sender_user_id || 0);
  return clientMessageId
    ? `client:${senderId}:${clientMessageId}`
    : `message:${String(message.id || '').trim()}`;
}

// Replace private content immediately. Only this row contracts, so list
// neighbours follow its bounds without layout transitions on the whole feed.
function DeletedPlaceholder({ height, children }: { height: number; children: ReactNode }) {
  const progress = useSharedValue(0);
  useEffect(() => { progress.value = withTiming(1, { duration: 190 }); }, [progress]);
  const style = useAnimatedStyle(() => ({
    minHeight: height * (1 - progress.value),
    opacity: 0.25 + 0.75 * progress.value,
    transform: [{ scale: 0.96 + 0.04 * progress.value }],
  }));
  return <Reanimated.View testID="chat-deletion-transition" style={style}>{children}</Reanimated.View>;
}

export const ChatMessageEnterMotion = memo(function ChatMessageEnterMotion({
  motionKey,
  kind,
  deleted,
  reduceMotion,
  onFinished,
  children,
}: {
  motionKey: string;
  kind?: ChatMessageEnterKind;
  deleted?: boolean;
  reduceMotion: boolean;
  onFinished: (motionKey: string) => void;
  children: ReactNode;
}) {
  const lastLayout = useRef<{ key: string; height: number } | null>(null);
  const previousHeight = deleted && !reduceMotion && lastLayout.current?.key === motionKey
    ? lastLayout.current.height : 0;
  const [progress] = useState(() => new Animated.Value(reduceMotion || !kind ? 1 : 0));
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;
  const consumedMotionRef = useRef<{ key: string; consumed: boolean } | null>(null);

  useEffect(() => {
    if (consumedMotionRef.current?.key !== motionKey) {
      consumedMotionRef.current = { key: motionKey, consumed: false };
    }
    const motion = consumedMotionRef.current;
    const consume = () => {
      if (motion.consumed) return;
      motion.consumed = true;
      onFinishedRef.current(motionKey);
    };
    if (reduceMotion || !kind || motion.consumed) {
      progress.setValue(1);
      if (kind) consume();
      return undefined;
    }

    progress.setValue(0);
    let stopped = false;
    const animation = Animated.timing(progress, {
      toValue: 1,
      duration: CHAT_MESSAGE_ENTER_DURATION_MS,
      easing: Easing.bezier(0.18, 0.82, 0.22, 1),
      isInteraction: false,
      useNativeDriver: true,
    });
    animation.start(() => {
      if (stopped) return;
      // Native interruption must not leave the message faded or translated.
      progress.setValue(1);
      consume();
    });
    return () => {
      stopped = true;
      animation.stop();
      consume();
    };
  }, [kind, motionKey, progress, reduceMotion]);

  const style = useMemo(() => {
    if (!kind || reduceMotion) return undefined;
    const outgoing = kind === 'outgoing';
    const opacity = progress.interpolate({ inputRange: [0, 1], outputRange: [outgoing ? 0.28 : 0.12, 1] });
    const translateY = progress.interpolate({ inputRange: [0, 1], outputRange: [outgoing ? 48 : 12, 0] });
    if (!outgoing) return { opacity, transform: [{ translateY }] };
    const translateX = progress.interpolate({ inputRange: [0, 1], outputRange: [-14, 0] });
    const scale = progress.interpolate({ inputRange: [0, 0.8, 1], outputRange: [0.9, 1.008, 1] });
    return { opacity, transform: [{ translateY }, { translateX }, { scale }] };
  }, [kind, progress, reduceMotion]);

  return (
    <Animated.View
      testID={kind ? `chat-message-enter-${kind}` : undefined}
      style={style}
      onLayout={deleted === false && !reduceMotion ? event => {
        lastLayout.current = { key: motionKey, height: event.nativeEvent.layout.height };
      } : undefined}
    >
      {previousHeight > 0
        ? <DeletedPlaceholder height={previousHeight}>{children}</DeletedPlaceholder>
        : children}
    </Animated.View>
  );
});
