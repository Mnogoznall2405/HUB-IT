import { useEffect, useRef, type ReactNode } from 'react';
import { Animated, Pressable, type StyleProp, type ViewStyle, View } from 'react-native';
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
  const reduceMotion = useReducedMotion();
  const scale = useRef(new Animated.Value(1)).current;
  useEffect(() => () => scale.stopAnimation(), [scale]);
  const disabled = !onPress && !onLongPress;
  const animate = (value: number) => {
    scale.stopAnimation();
    if (reduceMotion) { scale.setValue(1); return; }
    Animated.timing(scale, { toValue: value, duration: 100, useNativeDriver: true }).start();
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
