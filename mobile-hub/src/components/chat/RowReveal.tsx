import { createContext, useContext, useLayoutEffect, useMemo, useState, type ReactElement } from 'react';
import { Animated, Dimensions, Platform } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { useTransitionProgress } from 'react-native-screens';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import { stackDepthLayout } from '../../navigation/StackDepth';
import { useWindowLayout } from '../layout/useWindowLayout';
import health from '../../../modules/hubit-device-health';

// Keep only a normalized press position. No screenshots, item data or waiting
// for measureInWindow, and no origin for links or accessibility activations.
export function rowOrigin(pageY?: number) {
  const height = Dimensions.get('window').height;
  return pageY && pageY > 0 && pageY < height ? { rowOrigin: String(Math.round(pageY / height * 1000)) } : {};
}

type Route = { name: string; params?: object };

export function rowPosition(route: Route) {
  if (Platform.OS === 'android' && route.name === '[conversationId]') return null;
  if (Platform.OS === 'web' || health?.lowRamDevice || !['[conversationId]', '[messageId]', 'conversation/[conversationId]'].includes(route.name)) return null;
  const value = (route.params as { rowOrigin?: unknown } | undefined)?.rowOrigin;
  return typeof value === 'string' && /^\d{1,3}$/.test(value) ? Number(value) / 1000 : null;
}

export function rowScreenLayout({ route, children }: { route: Route; children: ReactElement }) {
  // Keep the entire Android thread, including gesture detectors and the
  // menu viewport, in native stack coordinates even on the first frame.
  if (Platform.OS === 'android' && route.name === '[conversationId]') return children;
  const origin = rowPosition(route);
  return origin == null ? stackDepthLayout({ children }) : <RowReveal origin={origin}>{children}</RowReveal>;
}

const AvatarMotion = createContext<{
  folded: Animated.AnimatedAddition<number>; origin: number; height: Animated.Value;
} | null>(null);

// Use the very same native stack driver as the row. Correct for the parent
// transform so the avatar travels from the selected row without flattening.
export function RowRevealAvatar({ children }: { children: ReactElement }) {
  const motion = useContext(AvatarMotion);
  const top = useContext(SafeAreaInsetsContext)?.top ?? 0;
  const transform = useMemo(() => {
    if (!motion) return null;
    const center = Animated.subtract(top + 26, Animated.multiply(motion.height, 0.5));
    const distance = Animated.multiply(motion.height, motion.origin - 0.5);
    const inputRange = [0, 0.35, 0.55, 0.75, 0.9, 0.97, 1];
    const stretch = inputRange.map(t => t <= 0.55 ? 1 - t * 0.18 / 0.55 : 0.82 - (t - 0.55) * 0.68 / 0.45);
    const interpolate = (fn: (t: number, i: number) => number) =>
      motion.folded.interpolate({ inputRange, outputRange: inputRange.map(fn) });
    return [
      { translateX: interpolate(t => -30 * t) },
      { translateY: Animated.add(
        Animated.multiply(center, interpolate((t, i) => (1 - t) / stretch[i] - 1)),
        Animated.multiply(distance, interpolate((t, i) => 0.12 * t / stretch[i])),
      ) },
      { scaleX: interpolate(t => (1 + 0.3 * t) / (1 - 0.06 * t)) },
      { scaleY: interpolate((t, i) => (1 + 0.3 * t) / stretch[i]) },
    ];
  }, [motion, top]);
  return transform ? <Animated.View pointerEvents="none" style={{ transform }}>{children}</Animated.View> : children;
}

function RowReveal({ origin, children }: { origin: number; children: ReactElement }) {
  const { progress, closing, goingForward } = useTransitionProgress();
  const reduced = useReducedMotion();
  const { height: windowHeight } = useWindowLayout(true);
  // Keep the native animation graph stable across rotations and keyboard frames.
  const [height] = useState(() => new Animated.Value(windowHeight ?? 0));
  useLayoutEffect(() => {
    if (windowHeight) height.setValue(windowHeight);
  }, [height, windowHeight]);
  const motion = useMemo(() => {
    // Screens reports 0 -> 1 for both directions. Stay flat while a nested
    // route covers this screen or pops back to it (e.g. compose / search).
    const opening = Animated.multiply(goingForward, Animated.subtract(1, closing));
    const popping = Animated.multiply(closing, Animated.subtract(1, goingForward));
    const folded = Animated.add(Animated.multiply(opening, Animated.subtract(1, progress)), Animated.multiply(popping, progress));
    return { folded, origin, height };
  }, [closing, goingForward, height, origin, progress]);
  const transform = useMemo(() => {
    const { folded, origin, height } = motion;
    return [
      { translateY: Animated.multiply(height, folded.interpolate({ inputRange: [0, 1], outputRange: [0, (origin - 0.5) * 0.88] })) },
      { perspective: 1200 },
      { rotateX: folded.interpolate({ inputRange: [0, 1], outputRange: ['0deg', origin < 0.5 ? '-7deg' : '7deg'] }) },
      { scaleX: folded.interpolate({ inputRange: [0, 1], outputRange: [1, 0.94] }) },
      { scaleY: folded.interpolate({ inputRange: [0, 0.55, 1], outputRange: [1, 0.82, 0.14] }) },
    ];
  }, [motion]);
  return <Animated.View testID="row-reveal" style={{ flex: 1, transform: reduced ? [] : transform }}>
    <AvatarMotion.Provider value={reduced ? null : motion}>{children}</AvatarMotion.Provider>
  </Animated.View>;
}
