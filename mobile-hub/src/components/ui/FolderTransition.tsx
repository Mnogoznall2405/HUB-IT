import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Animated, Easing } from 'react-native';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import health from '../../../modules/hubit-device-health';

export function FolderTransition({ scope, pending, children }: {
  scope: string; pending: boolean; children: ReactNode;
}) {
  const reduced = useReducedMotion() || health?.lowRamDevice;
  const previous = useRef(scope);
  const waiting = useRef<string | null>(null);
  const [progress] = useState(() => new Animated.Value(1));
  const style = useMemo(() => ({
    flex: 1,
    opacity: progress.interpolate({ inputRange: [0, 1], outputRange: [0.65, 1] }),
    transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [6, 0] }) }],
  }), [progress]);
  useLayoutEffect(() => {
    progress.setValue(1);
    if (pending) {
      waiting.current = scope;
      return;
    }
    const justLoaded = waiting.current === scope;
    waiting.current = null;
    if (previous.current === scope || reduced) {
      previous.current = scope;
      return;
    }
    let animation: Animated.CompositeAnimation | undefined;
    const enter = () => {
      previous.current = scope;
      progress.setValue(0);
      animation = Animated.timing(progress, {
        toValue: 1, duration: 150, easing: Easing.out(Easing.cubic), useNativeDriver: true, isInteraction: false,
      });
      animation.start();
    };
    // Both lists can set loading in the effect following the navigation commit.
    // Do not consume the transition on the old rows before that update.
    const frame = justLoaded ? undefined : requestAnimationFrame(enter);
    if (justLoaded) enter();
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      animation?.stop();
    };
  }, [pending, progress, reduced, scope]);
  return <Animated.View style={style}>{children}</Animated.View>;
}
