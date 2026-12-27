import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Animated, Easing } from 'react-native';
import { useReducedMotion } from '../../accessibility/useReducedMotion';

export function FolderTransition({ scope, pending, children }: {
  scope: string; pending: boolean; children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const previous = useRef(scope);
  const progress = useRef(new Animated.Value(1)).current;
  useLayoutEffect(() => {
    progress.setValue(1);
    if (pending || previous.current === scope) return;
    previous.current = scope;
    if (reduced) return;
    progress.setValue(0);
    const animation = Animated.timing(progress, {
      toValue: 1, duration: 150, easing: Easing.out(Easing.cubic), useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [pending, progress, reduced, scope]);
  return <Animated.View style={{
    flex: 1,
    opacity: progress.interpolate({ inputRange: [0, 1], outputRange: [0.65, 1] }),
    transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [6, 0] }) }],
  }}>{children}</Animated.View>;
}
