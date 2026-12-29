import { stackDepthLayout } from '../../../src/navigation/StackDepth';
import { useReducedMotion } from '../../../src/accessibility/useReducedMotion';
import { useAppFluentTokens } from '../../../src/theme/fluentTokens';
import { Stack } from 'expo-router';

export default function TasksLayout() {
  const reduceMotion = useReducedMotion();
  const tokens = useAppFluentTokens();
  return (
    <Stack screenLayout={stackDepthLayout} screenOptions={{
      animation: reduceMotion ? 'none' : 'slide_from_right',
      headerShown: false,
      statusBarStyle: tokens.scheme === 'dark' ? 'light' : 'dark',
      contentStyle: { backgroundColor: tokens.pageBg },
    }} />
  );
}
