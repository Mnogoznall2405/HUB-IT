import { forwardRef, memo, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Animated, StyleSheet, Text } from 'react-native';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import { formatChatThreadDate } from '../../chat/chatState';
import { useChatTokens } from '../../theme/chatTokens';

export type ScrollDateHandle = {
  update: (date?: string | null) => void;
  start: () => void;
  stop: () => void;
};

// Viewability changes feed only this badge. No state updates on scroll frames.
export const ChatScrollDate = memo(forwardRef<ScrollDateHandle>(function ChatScrollDate(_, ref) {
  const tokens = useChatTokens();
  const reduced = useReducedMotion();
  const opacity = useRef(new Animated.Value(0)).current;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const active = useRef(false);
  const date = useRef('');
  const [label, setLabel] = useState('');
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
    opacity.stopAnimation();
  }, [opacity]);
  useImperativeHandle(ref, () => ({
    update(value) {
      if (!value || value === date.current) return;
      date.current = value;
      if (active.current) setLabel(formatChatThreadDate(value));
    },
    start() {
      if (timer.current) clearTimeout(timer.current);
      active.current = true;
      if (date.current) setLabel(formatChatThreadDate(date.current));
      opacity.setValue(1);
    },
    stop() {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        active.current = false;
        if (reduced) opacity.setValue(0);
        else Animated.timing(opacity, { toValue: 0, duration: 150, useNativeDriver: true, isInteraction: false }).start();
      }, 650);
    },
  }), [opacity, reduced]);
  if (!label) return null;
  return <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={[styles.badge, { opacity, backgroundColor: tokens.datePillBg }]}>
    <Text style={styles.text}>{label}</Text>
  </Animated.View>;
}));
const styles = StyleSheet.create({
  badge: { position: 'absolute', top: 8, alignSelf: 'center', paddingHorizontal: 12, paddingVertical: 5, borderRadius: 16 },
  text: { fontSize: 13, fontWeight: '600', color: '#fff' },
});
