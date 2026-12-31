import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View, type LayoutRectangle, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import health from '../../../modules/hubit-device-health';
import { useReducedMotion } from '../../accessibility/useReducedMotion';

// Keep measurements for the next tap, but only redraw when the selected tab moves.
function createTabLayout() {
  const frames = new Map<string, LayoutRectangle>();
  const listeners = new Set<() => void>();
  return {
    subscribe(update: () => void) {
      listeners.add(update);
      return () => { listeners.delete(update); };
    },
    get: (key: string) => frames.get(key),
    measure(key: string, rect: LayoutRectangle) {
      if (rect.width <= 0 || rect.height <= 0) return;
      const old = frames.get(key);
      if (old && old.x === rect.x && old.y === rect.y && old.width === rect.width && old.height === rect.height) return;
      frames.set(key, rect);
      listeners.forEach(update => update());
    },
  };
}

export function SlidingTabs<T extends string>({
  options, selected, onSelect, testIDPrefix, style, tabStyle, labelStyle, highlight, activeColor, textColor, radius,
}: {
  options: readonly (readonly [T, string])[];
  selected: T;
  onSelect: (key: T) => void;
  testIDPrefix: string;
  style?: StyleProp<ViewStyle>;
  tabStyle?: StyleProp<ViewStyle>;
  labelStyle?: StyleProp<TextStyle>;
  highlight: string;
  activeColor: string;
  textColor: string;
  radius: number;
}) {
  const still = useReducedMotion() || health?.lowRamDevice;
  const [layout] = useState(createTabLayout);
  const target = useSyncExternalStore(layout.subscribe, () => layout.get(selected), () => undefined);
  const previous = useRef<{ key: T; frame: LayoutRectangle } | null>(null);
  const position = useSharedValue([0, 1]);
  const width = target?.width || 1;
  // Animate only the backing shape. Text and touch targets never move or scale.
  const motion = useAnimatedStyle(() => ({
    transform: [{ translateX: position.value[0] - width / 2 }, { scaleX: position.value[1] / width }],
  }));
  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = target ? { key: selected, frame: target } : null;
    if (!target) return;
    const next = [target.x + target.width / 2, target.width];
    // A diagonal sweep would cross unrelated controls on large fonts and narrow screens.
    const slide = !still && last && last.key !== selected && last.frame.y === target.y;
    position.value = slide ? withTiming(next, { duration: 175, easing: Easing.out(Easing.cubic) }) : next;
  }, [position, selected, still, target]);

  return (
    <View style={style} accessibilityRole="tablist">
      {target && !still ? (
        <Animated.View pointerEvents="none" style={[{
          position: 'absolute', left: 0, top: target.y, width, height: target.height,
          backgroundColor: highlight, borderRadius: radius,
        }, motion]} />
      ) : null}
      {options.map(([key, label]) => {
        const active = selected === key;
        return (
          <Pressable key={key} testID={`${testIDPrefix}-${key}`} accessibilityRole="tab"
            accessibilityState={{ selected: active }} onPress={() => onSelect(key)}
            onLayout={event => layout.measure(key, event.nativeEvent.layout)}
            style={[tabStyle, active && (!target || still) && { backgroundColor: highlight }]}>
            <Text style={[labelStyle, { color: active ? activeColor : textColor }]}>{label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}
