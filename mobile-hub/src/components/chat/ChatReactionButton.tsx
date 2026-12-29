import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import { Animated, Pressable, type StyleProp, type ViewStyle, View } from 'react-native';
import type { ChatMessage } from '../../api/types';
import health from '../../../modules/hubit-device-health';
import { useReducedMotion } from '../../accessibility/useReducedMotion';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

export function ChatReactionButton({ children, onPress, onLongPress, label, style, selected, count }: {
  children: ReactNode;
  onPress?: () => void;
  /** "Who reacted" list (Telegram-style long press on the chip). */
  onLongPress?: () => void;
  label: string;
  style: StyleProp<ViewStyle>;
  selected?: boolean;
  count?: number;
}) {
  const reduceMotion = useReducedMotion() || Boolean(health?.lowRamDevice);
  const scale = useRef(new Animated.Value(1)).current;
  useEffect(() => () => scale.stopAnimation(), [scale]);
  const disabled = !onPress && !onLongPress;
  const animate = (value: number) => {
    scale.stopAnimation();
    if (reduceMotion) { scale.setValue(1); return; }
    Animated.timing(scale, { toValue: value, duration: 100, isInteraction: false, useNativeDriver: true }).start();
  };
  return (
    <AnimatedPressable
      onPress={onPress}
      disabled={disabled}
      onPressIn={() => animate(0.96)}
      onPressOut={() => animate(1)}
      onLongPress={onLongPress}
      delayLongPress={350}
      accessibilityRole={disabled ? undefined : 'button'}
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      accessibilityValue={count != null ? { text: `Реакций: ${count}` } : undefined}
      accessibilityHint={onLongPress ? 'Удерживайте, чтобы увидеть участников' : undefined}
      accessibilityActions={onLongPress ? [{ name: 'longpress', label: 'Кто отреагировал' }] : undefined}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === 'longpress') onLongPress?.();
      }}
      style={[{ minWidth: 44, minHeight: 44, justifyContent: 'center', alignItems: 'center' }, { transform: [{ scale }] }]}
    >
      <View style={style}>{children}</View>
    </AnimatedPressable>
  );
}

// A loaded history page is the baseline. Replays, removals and a recycled
// row do not produce a burst. Allocate animated nodes only for a live change.
export const ChatReactionBurst = memo(function ChatReactionBurst({ id, reactions, own }: {
  id: string;
  reactions: ChatMessage['reactions'];
  own: boolean;
}) {
  const previous = useRef({ id, reactions });
  const [burst, setBurst] = useState<{ emoji: string; progress: Animated.Value } | null>(null);
  const reduced = useReducedMotion() || Boolean(health?.lowRamDevice);
  useEffect(() => {
    const before = previous.current;
    previous.current = { id, reactions };
    if (reduced || before.id !== id || !reactions?.length) {
      setBurst(null);
      return;
    }
    if (before.reactions === reactions) return;
    const added = reactions.find(row => {
      const old = before.reactions?.find(candidate => candidate.emoji === row.emoji);
      return row.count > (old?.count ?? 0) || (row.reacted_by_me && !old?.reacted_by_me);
    });
    if (added) {
      setBurst({ emoji: added.emoji, progress: new Animated.Value(0) });
    } else {
      // An optimistic update and its acknowledgement have different array
      // identities. Keep the current burst unless that reaction was removed.
      setBurst(current => {
        if (!current) return null;
        const old = before.reactions?.find(row => row.emoji === current.emoji);
        const next = reactions.find(row => row.emoji === current.emoji);
        return next && next.count >= (old?.count ?? 0) ? current : null;
      });
    }
  }, [id, reactions, reduced]);
  useEffect(() => {
    if (!burst || reduced) return;
    const { progress } = burst;
    const animation = Animated.timing(progress, {
      toValue: 1, duration: 540, useNativeDriver: true, isInteraction: false,
    });
    let active = true;
    animation.start(() => { if (active) setBurst(null); });
    return () => { active = false; animation.stop(); };
  }, [burst, reduced]);
  if (!burst || reduced) return null;
  const { emoji, progress } = burst;
  return (
    <Animated.Text
      testID="chat-reaction-burst"
      accessible={false}
      importantForAccessibility="no"
      pointerEvents="none"
      style={{
        position: 'absolute', top: -12, ...(own ? { right: 12 } : { left: 12 }), fontSize: 32,
        opacity: progress.interpolate({ inputRange: [0, 0.18, 0.68, 1], outputRange: [0, 1, 1, 0] }),
        transform: [
          { translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [22, -24] }) },
          { scale: progress.interpolate({ inputRange: [0, 0.35, 0.65, 1], outputRange: [0.5, 1.18, 1, 0.85] }) },
        ],
      }}
    >{emoji}</Animated.Text>
  );
});
