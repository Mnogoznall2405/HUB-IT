import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import health from '../../../modules/hubit-device-health';
import { Animated, Easing } from 'react-native';
import { useReducedMotion } from '../../accessibility/useReducedMotion';

export function TaskStatusMotion({ taskId, status, color, children }: {
  taskId: string;
  status?: string | null;
  color: string;
  children: ReactNode;
}) {
  const reduced = useReducedMotion() || health?.lowRamDevice;
  const previous = useRef({ taskId, status });
  const [progress] = useState(() => new Animated.Value(1));
  useLayoutEffect(() => {
    const changed = previous.current.taskId === taskId && previous.current.status !== status;
    previous.current = { taskId, status };
    if (!changed || reduced) {
      progress.setValue(1);
      return;
    }
    progress.setValue(0);
    const motion = Animated.timing(progress, {
      toValue: 1, duration: 230, easing: Easing.out(Easing.cubic), useNativeDriver: true, isInteraction: false,
    });
    motion.start();
    return () => motion.stop();
  }, [progress, reduced, status, taskId]);

  return (
    <Animated.View style={{
      flexDirection: 'row', alignItems: 'center', gap: 3,
      opacity: progress.interpolate({ inputRange: [0, 1], outputRange: [0.55, 1] }),
      transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [5, 0] }) }],
    }}>
      {status === 'done' ? (
        <Animated.View testID="task-status-check" style={{
          transform: [{ scale: progress.interpolate({ inputRange: [0, 0.75, 1], outputRange: [0.3, 1.14, 1] }) }],
        }}>
          <MaterialCommunityIcons name="check-circle" size={17} color={color} />
        </Animated.View>
      ) : null}
      {children}
    </Animated.View>
  );
}
