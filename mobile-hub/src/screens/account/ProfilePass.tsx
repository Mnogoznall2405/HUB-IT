import { useEffect, type ReactNode } from 'react';
import { type LayoutChangeEvent, Platform, StyleSheet, Text, View } from 'react-native';
import Animated, {
  cancelAnimation, SensorType, type SharedValue, useAnimatedReaction, useAnimatedSensor, useAnimatedStyle,
  useSharedValue, withSpring,
} from 'react-native-reanimated';
import { useMotionActive } from '../../components/ui/useMotionActive';

type Tilt = { x: number; y: number };
const spring = { mass: 0.5, damping: 20, stiffness: 200, overshootClamping: true };

function axisTarget(delta: number, last: number) {
  'worklet';
  const target = Math.max(-1, Math.min(1, delta / 4));
  // Ignore sensor jitter smaller than 0.28 dp at maximum parallax.
  if (Math.abs(target) < 0.02) return 0;
  return Math.abs(target - last) < 0.02 ? last : target;
}

// Mount the sensor only while the card is visible. An unavailable gravity sensor
// never emits a valid sample, so the card stays in its neutral pose.
function GravityInput({ tiltX, tiltY }: { tiltX: SharedValue<number>; tiltY: SharedValue<number> }) {
  const { sensor } = useAnimatedSensor(SensorType.GRAVITY, { interval: 50 });
  const origin = useSharedValue<Tilt | null>(null);
  const target = useSharedValue<Tilt>({ x: 0, y: 0 });
  useAnimatedReaction(() => sensor.value, (sample, previous) => {
    // The initial sensor snapshot can still describe the previous session.
    if (!previous || !sample) return;
    const { x, y, z } = sample;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    const magnitudeSquared = x * x + y * y + z * z;
    if (magnitudeSquared < 1 || magnitudeSquared > 400) return;
    const base = origin.value;
    if (!base) {
      origin.value = { x, y: z };
      return;
    }
    const last = target.value;
    const dx = axisTarget(x - base.x, last.x);
    const dy = axisTarget(z - base.y, last.y);
    if (dx === last.x && dy === last.y) return;
    target.value = { x: dx, y: dy };
    if (dx !== last.x) tiltX.value = withSpring(dx, spring);
    if (dy !== last.y) tiltY.value = withSpring(dy, spring);
  });
  useEffect(() => () => {
    cancelAnimation(tiltX);
    cancelAnimation(tiltY);
    tiltX.value = 0;
    tiltY.value = 0;
  }, [tiltX, tiltY]);
  return null;
}

export function ProfilePass({ children, enabled, onLayout }: {
  children: ReactNode; enabled: boolean; onLayout: (event: LayoutChangeEvent) => void;
}) {
  const active = useMotionActive(enabled && (Platform.OS === 'android' || Platform.OS === 'ios'));
  const tiltX = useSharedValue(0);
  const tiltY = useSharedValue(0);
  const card = useAnimatedStyle(() => ({
    transform: [
      { perspective: 950 },
      { rotateY: `${active ? tiltX.value * 4 : 0}deg` },
      { rotateX: `${active ? -tiltY.value * 3 : 0}deg` },
    ],
  }));
  const depth = useAnimatedStyle(() => ({
    transform: [{ translateX: active ? -tiltX.value * 14 : 0 }, { translateY: active ? tiltY.value * 10 : 0 }],
  }));
  return (
    <Animated.View testID="profile-pass" onLayout={onLayout} style={[styles.card, card]}>
      {active ? <GravityInput tiltX={tiltX} tiltY={tiltY} /> : null}
      <Animated.View style={[StyleSheet.absoluteFill, depth]} pointerEvents="none">
        <View style={styles.halo} />
        <View style={styles.ring} />
        <View style={[styles.ring, { left: -123, top: -98 }]} />
      </Animated.View>
      <View style={styles.mark}>
        <View style={styles.beacon} />
        <Text style={styles.wordmark} allowFontScaling={false}>HUB-IT</Text>
      </View>
      {children}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  card: { alignItems: 'center', padding: 18, paddingTop: 32, gap: 10, borderWidth: 1, borderColor: '#3776ab', backgroundColor: '#102d55', borderRadius: 22, overflow: 'hidden' },
  mark: { position: 'absolute', top: 14, left: 16, flexDirection: 'row', gap: 6, alignItems: 'center' },
  beacon: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#6cf0d2' },
  wordmark: { fontSize: 12, fontWeight: '800', letterSpacing: 1.4, color: '#d3efff' },
  halo: { position: 'absolute', top: -182, right: -78, width: 300, height: 300, borderRadius: 150, backgroundColor: '#21528e', borderWidth: 22, borderColor: '#194477' },
  ring: { position: 'absolute', top: -118, left: -140, width: 218, height: 218, borderRadius: 109, borderWidth: 1, borderColor: '#81e2ff4a' },
});
