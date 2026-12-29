import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Animated, Easing, StyleSheet, View, type StyleProp, type TextStyle } from 'react-native';
import type { SharedValue } from 'react-native-reanimated';
import { useSkeletonOpacity } from '../components/ui/LoadingSkeleton';
import { useMotionActive } from '../components/ui/useMotionActive';

const MotionContext = createContext(false);
const PulseContext = createContext<SharedValue<number> | null>(null);
export const useDashboardMotion = () => useContext(MotionContext);
export const useDashboardPulse = () => useContext(PulseContext);

// One foreground subscription and one shared pulse for all loading sections.
export function DashboardMotion({ children, loading }: { children: ReactNode; loading: boolean }) {
  const active = useMotionActive();
  const pulse = useSkeletonOpacity(active && loading);
  return (
    <MotionContext.Provider value={active}>
      <PulseContext.Provider value={pulse}>{children}</PulseContext.Provider>
    </MotionContext.Provider>
  );
}

// Always render the actual value, including zero and truncated 1C counts.
// Only the glyph position animates, so no intermediate count reaches a screen reader.
export function MetricValue({ value, style }: { value: ReactNode; style: StyleProp<TextStyle> }) {
  const active = useContext(MotionContext);
  const previous = useRef(value);
  const [offset] = useState(() => new Animated.Value(0));
  const movement = useRef<Animated.CompositeAnimation | null>(null);
  useLayoutEffect(() => {
    if (!active) return;
    return () => {
      movement.current?.stop();
      movement.current = null;
      offset.setValue(0);
    };
  }, [active, offset]);
  useLayoutEffect(() => {
    const changed = previous.current !== value;
    previous.current = value;
    if (!active || !changed || movement.current) return;
    offset.setValue(5);
    const motion = Animated.timing(offset, {
      toValue: 0, duration: 210, easing: Easing.out(Easing.cubic), useNativeDriver: true, isInteraction: false,
    });
    movement.current = motion;
    motion.start(() => {
      if (movement.current === motion) movement.current = null;
    });
  }, [active, offset, value]);
  return <Animated.Text style={[style, styles.value, { transform: [{ translateY: offset }] }]}>{value}</Animated.Text>;
}

export function MetricBar({ count, maximum, color, track }: {
  count: number; maximum: number; color: string; track: string;
}) {
  const ratio = Number.isFinite(count) && maximum > 0 ? Math.min(1, Math.max(0, count / maximum)) : 0;
  const active = useContext(MotionContext);
  const target = useRef(active ? 0 : ratio);
  const [fill] = useState(() => new Animated.Value(target.current));
  useLayoutEffect(() => {
    const changed = target.current !== ratio;
    target.current = ratio;
    if (!active) { fill.setValue(ratio); return; }
    if (!changed) return;
    const motion = Animated.timing(fill, {
      toValue: ratio, duration: 300, easing: Easing.out(Easing.cubic), useNativeDriver: true, isInteraction: false,
    });
    motion.start();
    return () => motion.stop();
  }, [active, fill, ratio]);
  return (
    <View pointerEvents="none" style={[styles.track, { backgroundColor: track }]}>
      <Animated.View style={[styles.bar, { backgroundColor: color, transform: [{ scaleX: fill }] }]} />
    </View>
  );
}

const styles = StyleSheet.create({
  value: { fontVariant: ['tabular-nums'] },
  track: { height: 5, overflow: 'hidden', borderRadius: 3, marginTop: 6 },
  bar: { height: 5, borderRadius: 3, transformOrigin: 'left center' },
});
