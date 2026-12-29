import { forwardRef, useEffect, useRef } from 'react';
import { Pressable, type PressableProps, type StyleProp, type View, type ViewStyle } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';
import health from '../../../modules/hubit-device-health';
import { useReducedMotion } from '../../accessibility/useReducedMotion';

// Keep the Pressable itself as the layout and accessibility node, including
// caller-supplied pressed styles, flex sizing, hit slop and long-press handling.
const Surface = Animated.createAnimatedComponent(forwardRef<View, Omit<PressableProps, 'style'> & {
  baseStyle: PressableProps['style']; style?: StyleProp<ViewStyle>;
}>(function Surface({ baseStyle, style, ...props }, ref) {
  return <Pressable {...props} ref={ref} style={state => [
    typeof baseStyle === 'function' ? baseStyle(state) : baseStyle, style,
  ]} />;
}));

export function DepthPressable({ style, onLayout, onPressIn, onPressOut, ...props }: PressableProps) {
  const reduced = useReducedMotion();
  const still = reduced || health?.lowRamDevice || props.disabled;
  const size = useRef({ width: 0, height: 0 });
  const amount = useSharedValue(0);
  const tilt = useSharedValue({ x: 0, y: 0 });
  useEffect(() => { if (still) amount.value = 0; }, [amount, still]);
  const depth = useAnimatedStyle(() => ({
    transform: [
      { perspective: 900 },
      { rotateX: `${tilt.value.x * amount.value}deg` },
      { rotateY: `${tilt.value.y * amount.value}deg` },
      { scale: 1 - amount.value * 0.022 },
    ],
  }));
  return (
    <Surface {...props} baseStyle={style} style={still ? undefined : depth}
      onLayout={event => {
        size.current = event.nativeEvent.layout;
        onLayout?.(event);
      }}
      onPressIn={event => {
        if (!still) {
          const { width, height } = size.current;
          const { locationX, locationY } = event?.nativeEvent ?? {};
          const axis = (pos: number, length: number) => length && Number.isFinite(pos)
            ? Math.max(-1, Math.min(1, 2 * pos / length - 1)) : 0;
          tilt.value = { x: -axis(locationY, height) * 2.4, y: axis(locationX, width) * 2.4 };
          amount.value = withTiming(1, { duration: 85 });
        }
        onPressIn?.(event);
      }}
      onPressOut={event => {
        if (!still) amount.value = withSpring(0, { damping: 20, stiffness: 340, mass: 0.55 });
        onPressOut?.(event);
      }}
    />
  );
}
