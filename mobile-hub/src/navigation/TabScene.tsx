import { useIsFocused } from 'expo-router';
import { useLayoutEffect, useMemo, useState, type ReactNode, type RefObject } from 'react';
import { Animated, Easing } from 'react-native';
import { useReducedMotion } from '../accessibility/useReducedMotion';
import health from '../../modules/hubit-device-health';

// Animate only the destination. Tabs can detach and freeze the old screen immediately.
export function TabScene({ routeKey, last, children }: {
  routeKey: string;
  last: RefObject<string | null>;
  children: ReactNode;
}) {
  const focused = useIsFocused();
  const reduced = useReducedMotion() || health?.lowRamDevice;
  const [offset] = useState(() => new Animated.Value(0));
  const style = useMemo(() => reduced ? { flex: 1 } : ({
    flex: 1,
    transform: [
      { translateY: offset },
      { scale: offset.interpolate({ inputRange: [0, 5], outputRange: [1, 0.987] }) },
    ],
  }), [offset, reduced]);
  useLayoutEffect(() => {
    if (!focused) return;
    const previous = last.current;
    last.current = routeKey;
    if (!previous || previous === routeKey || reduced) return;

    offset.setValue(5);
    const entrance = Animated.timing(offset, {
      toValue: 0,
      duration: 135,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
      isInteraction: false,
    });
    entrance.start();
    return () => {
      entrance.stop();
      offset.setValue(0);
    };
  }, [focused, last, offset, reduced, routeKey]);

  return (
    <Animated.View style={style}>
      {children}
    </Animated.View>
  );
}
