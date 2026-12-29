import { useEffect, useState, type ReactNode } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import Animated, {
  cancelAnimation, Easing, FadeInDown, useAnimatedStyle, useSharedValue, withRepeat, withTiming,
} from 'react-native-reanimated';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import { useMotionActive } from './useMotionActive';
import type { FluentTokens } from '../../theme/fluentTokens';

/** Rows past this index appear at once: a long list must not animate for seconds,
 * and rows scrolled into view later must not fade in again. */
const MAX_ANIMATED_ROWS = 6;
const ROW_STAGGER_MS = 16;

/** A list row that fades in and rises slightly when the list is first filled — rows
 * loaded from 1С arrive late and must not pop in abruptly. */
export function FadeInRow({
  index = 0,
  children,
  style,
}: {
  index?: number;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const reduceMotion = useReducedMotion();
  // Keep the wrapper stable when a live list reorders or the system setting changes.
  const [entrance] = useState(() => index < MAX_ANIMATED_ROWS && !reduceMotion
    ? FadeInDown.duration(150).delay(index * ROW_STAGGER_MS)
    : undefined);
  if (!entrance) return <View style={style}>{children}</View>;
  return (
    <Animated.View
      entering={reduceMotion ? undefined : entrance}
      style={style}
    >
      {children}
    </Animated.View>
  );
}

export function useSkeletonOpacity(active: boolean) {
  const pulse = useSharedValue(0.55);
  useEffect(() => {
    if (!active) return;
    pulse.value = withRepeat(withTiming(1, { duration: 760, easing: Easing.inOut(Easing.ease) }), -1, true);
    return () => { cancelAnimation(pulse); pulse.value = 0.55; };
  }, [pulse, active]);
  return pulse;
}

function SkeletonCard({ tokens }: { tokens: FluentTokens }) {
  const bar = { backgroundColor: tokens.borderSoft };
  return (
    <View
      style={[styles.card, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}
    >
      <View style={[styles.bar, styles.barTitle, bar]} />
      <View style={[styles.bar, styles.barLine, bar]} />
      <View style={[styles.bar, styles.barShort, bar]} />
    </View>
  );
}

/** Placeholder cards shown while a list loads (instead of a lone spinner). */
export function SkeletonCards({
  tokens,
  count = 4,
  testID = 'loading-skeleton',
}: {
  tokens: FluentTokens;
  count?: number;
  testID?: string;
}) {
  const active = useMotionActive(count > 0);
  const pulse = useSkeletonOpacity(active);
  const motion = useAnimatedStyle(() => ({ opacity: pulse.value }));
  return (
    <Animated.View
      testID={testID}
      style={[styles.stack, motion]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {Array.from({ length: count }, (_, index) => (
        <SkeletonCard key={index} tokens={tokens} />
      ))}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  stack: { alignSelf: 'stretch', gap: 10, paddingHorizontal: 12 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 14, gap: 9 },
  bar: { height: 11, borderRadius: 6 },
  barTitle: { width: '68%', height: 14 },
  barLine: { width: '92%' },
  barShort: { width: '44%' },
});
