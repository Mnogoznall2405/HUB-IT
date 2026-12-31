import { useReducedMotion } from '../../../src/accessibility/useReducedMotion';
import { Stack } from 'expo-router';
import { Platform } from 'react-native';
import { rowPosition, rowScreenLayout } from '../../../src/components/chat/RowReveal';

export default function ShellChatLayout() {
  const reduceMotion = useReducedMotion();
  return (
    <Stack
      screenLayout={rowScreenLayout}
      screenOptions={({ route }) => ({
        headerShown: false,
        // The thread's own pan closes local layers and checks for unsaved
        // drafts. A simultaneous iOS stack swipe can bypass that handler.
        gestureEnabled: Platform.OS === 'ios' && route.name === '[conversationId]' ? false : undefined,
        animation: reduceMotion ? 'none' : rowPosition(route) == null ? 'slide_from_right' : 'fade',
        animationDuration: 280,
        // Transparent: each screen paints its own background (threadBg/sidebarBg).
        // Required for the interactive back gesture — dragging the thread
        // content aside reveals the inbox screen mounted underneath.
        contentStyle: { backgroundColor: 'transparent' },
        freezeOnBlur: true,
      })}
    />
  );
}
