import { useMemo, type ReactElement } from 'react';
import { Animated, Platform } from 'react-native';
import { useTransitionProgress } from 'react-native-screens';
import health from '../../modules/hubit-device-health';
import { useReducedMotion } from '../accessibility/useReducedMotion';

export function stackDepthLayout({ children }: { children: ReactElement }) {
  if (Platform.OS === 'web' || health?.lowRamDevice) return children;
  return <StackDepth>{children}</StackDepth>;
}

function StackDepth({ children }: { children: ReactElement }) {
  const { progress, closing, goingForward } = useTransitionProgress();
  const reduced = useReducedMotion();
  const depth = useMemo(() => {
    // Both flags agree on the screen underneath a push or pop. Progress is
    // driven by native-stack. Keep either resting endpoint at full size.
    const covering = Animated.multiply(closing, goingForward);
    const uncovering = Animated.multiply(Animated.subtract(1, closing), Animated.subtract(1, goingForward));
    const amount = Animated.multiply(Animated.add(covering, uncovering),
      progress.interpolate({ inputRange: [0, 0.48, 1], outputRange: [0, 1, 0], extrapolate: 'clamp' }));
    return { transform: [{ scale: amount.interpolate({ inputRange: [0, 1], outputRange: [1, 0.972] }) }] };
  }, [closing, goingForward, progress]);
  return <Animated.View testID="stack-depth" style={[{ flex: 1 }, !reduced && depth]}>{children}</Animated.View>;
}
