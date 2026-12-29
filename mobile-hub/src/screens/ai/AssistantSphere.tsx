import { memo, useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, { cancelAnimation, Easing, type SharedValue, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';
import { useMotionActive } from '../../components/ui/useMotionActive';

// Equal-area latitude bands and a golden-angle offset keep even a small cloud uniform.
const particles = Array.from({ length: 44 }, (_, index) => {
  const y = 1 - (index + 0.5) / 22;
  return { y, radius: Math.sqrt(1 - y * y), angle: index * 2.399963 };
});

function Particle({ point, turn, bright }: {
  point: typeof particles[number]; turn: SharedValue<number>; bright: boolean;
}) {
  const projected = useAnimatedStyle(() => {
    const theta = point.angle + turn.value;
    const x = point.radius * Math.cos(theta);
    const z = point.radius * Math.sin(theta);
    // Tilt the rotation axis and bring nearby points into the light.
    const depth = z * 0.92 + point.y * 0.39;
    const radius = 65 + depth * 6;
    const sheen = Math.sin(theta * 2 + point.y * 4);
    return {
      opacity: 0.62 + depth * 0.37,
      backgroundColor: sheen > 0.55 ? '#ffffff' : sheen < -0.5 ? '#bcb1ff' : bright ? '#77ffda' : '#79deff',
      transform: [
        { translateX: x * radius },
        { translateY: (point.y * 0.92 - z * 0.39) * radius },
        { scale: 0.85 + depth * 0.48 + sheen * 0.1 },
      ],
    };
  });
  return <Animated.View style={[styles.point, projected]} />;
}

// Rotation runs on the UI thread. Only phase or motion visibility changes
// need to revisit the particle tree when the host screen updates.
export const AssistantSphere = memo(function AssistantSphere({ phase }: { phase: 'bootstrap' | 'opencode' }) {
  const active = useMotionActive();
  const turn = useSharedValue(0);
  const bright = phase === 'opencode';
  useEffect(() => {
    if (!active) return;
    const end = turn.value + Math.PI * 2;
    turn.value = withRepeat(withTiming(end, { duration: bright ? 3900 : 6800, easing: Easing.linear }), -1);
    return () => cancelAnimation(turn);
  }, [active, bright, turn]);
  return (
    <View testID={`opencode-sphere-${phase}`} pointerEvents="none" accessible={false} style={styles.halo}>
      <View style={styles.rim}>
        <View style={[styles.light, bright && { backgroundColor: '#146a97' }]} />
        <View style={styles.glint} />
        <View style={styles.orbit} />
        <View style={[styles.orbit, { transform: [{ rotate: '62deg' }] }]} />
      </View>
      {active && particles.map((point, index) => <Particle key={index} point={point} turn={turn} bright={bright} />)}
    </View>
  );
});

const styles = StyleSheet.create({
  halo: { width: 164, height: 164, borderRadius: 82, alignItems: 'center', justifyContent: 'center', backgroundColor: '#4984ff18' },
  rim: { width: 146, height: 146, borderRadius: 73, backgroundColor: '#101f54', overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
  light: { position: 'absolute', width: 132, height: 132, top: -9, left: -3, borderRadius: 66, backgroundColor: '#2349a0' },
  glint: { position: 'absolute', width: 94, height: 94, top: 3, left: 7, borderRadius: 47, backgroundColor: '#6be6ff28' },
  orbit: { position: 'absolute', width: 135, height: 58, borderRadius: '50%', borderWidth: 1, borderColor: '#9aeaff52', transform: [{ rotate: '-28deg' }] },
  point: { position: 'absolute', width: 6, height: 6, borderRadius: 3 },
});
