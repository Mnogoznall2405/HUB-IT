import { stackDepthLayout } from '../../../src/navigation/StackDepth';
import { useReducedMotion } from '../../../src/accessibility/useReducedMotion';
import { Stack } from 'expo-router';

export default function NativeDocflowLayout() {
  const reduceMotion = useReducedMotion();
  return <Stack screenLayout={stackDepthLayout} screenOptions={{ headerShown: false, animation: reduceMotion ? 'none' : 'slide_from_right' }} />;
}

