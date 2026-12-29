import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Dimensions, Pressable, StyleSheet, Text, View } from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Reanimated, { runOnJS, useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useReducedMotion } from '../accessibility/useReducedMotion';
import { useChatStyles, type ChatTokens } from '../theme/chatTokens';

// Lightweight global toast for non-blocking feedback. Alerts stay for
// choices; transient success/error notices surface here without stealing
// focus or requiring a tap.
type ToastListener = (message: string) => void;
const listeners = new Set<ToastListener>();

export function showNativeToast(title: string, detail?: string) {
  const head = String(title || '').trim();
  const tail = String(detail || '').trim();
  const text = tail ? `${head}${/[.!?…:]$/.test(head) ? ' ' : '. '}${tail}` : head;
  if (!text) return;
  listeners.forEach((listener) => {
    try { listener(text); } catch { /* Observer only. */ }
  });
}

export function NativeToastHost({ muted = false }: { muted?: boolean }) {
  const { styles } = useChatStyles(createStyles);
  const reduceMotion = useReducedMotion();
  const [message, setMessage] = useState<{ text: string; id: number } | null>(null);
  const serial = useRef(0);
  const [opacity] = useState(() => new Animated.Value(0));
  const entrance = useMemo(() => ({ opacity, transform: [
    { translateY: opacity.interpolate({ inputRange: [0, 1], outputRange: [10, 0] }) },
    { scale: opacity.interpolate({ inputRange: [0, 1], outputRange: [0.97, 1] }) },
  ] }), [opacity]);
  const close = useCallback(() => setMessage(current => current === message ? null : current), [message]);
  // Сканер живёт в нативной Modal и показывает собственный хост поверх камеры.
  // Внешний хост на это время заглушается, чтобы не продублировать тост после
  // закрытия сканера (слушатель глобальный — без muted он отложил бы показ).
  const mutedRef = useRef(muted);
  useEffect(() => {
    mutedRef.current = muted;
    if (muted) setMessage(null);
  }, [muted]);

  useEffect(() => {
    const listener: ToastListener = (text) => {
      if (!mutedRef.current) setMessage({ text, id: ++serial.current });
    };
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);

  useEffect(() => {
    if (!message) { opacity.setValue(0); return; }
    let active = true;
    let animation: Animated.CompositeAnimation | undefined;
    if (reduceMotion) {
      opacity.setValue(1);
    } else {
      animation = Animated.timing(opacity, { toValue: 1, duration: 140, useNativeDriver: true, isInteraction: false });
      animation.start();
    }
    const dismiss = () => {
      if (active) close();
    };
    const timer = setTimeout(() => {
      if (reduceMotion) return dismiss();
      animation = Animated.timing(opacity, { toValue: 0, duration: 180, useNativeDriver: true, isInteraction: false });
      animation.start(({ finished }) => { if (finished) dismiss(); });
    }, 2600);
    return () => {
      active = false;
      clearTimeout(timer);
      animation?.stop();
    };
  }, [close, message, opacity, reduceMotion]);

  if (!message) return null;
  return (
    <GestureHandlerRootView pointerEvents="box-none" style={styles.layer}>
      <Animated.View style={[styles.wrap, !reduceMotion && entrance]}>
        <SwipeNotice key={message.id} text={message.text} close={close} reduced={reduceMotion} />
      </Animated.View>
    </GestureHandlerRootView>
  );
}

function SwipeNotice({ text, close, reduced }: { text: string; close: () => void; reduced: boolean }) {
  const { styles, chatTokens } = useChatStyles(createStyles);
  const x = useSharedValue(0);
  const offset = useAnimatedStyle(() => ({ transform: [{ translateX: reduced ? 0 : x.value }] }));
  const pan = useMemo(() => {
    const width = Dimensions.get('window').width;
    return Gesture.Pan().activeOffsetX([-10, 10]).failOffsetY([-12, 12])
      .onUpdate(event => { if (!reduced) x.value = event.translationX; })
      .onEnd((event, success) => {
        const distance = Math.abs(event.translationX);
        const flick = distance > 25 && Math.abs(event.velocityX) > 700 && event.velocityX * event.translationX > 0;
        if (!success || (!flick && distance < Math.min(width * 0.22, 94))) {
          x.value = reduced ? 0 : withSpring(0, { damping: 22, stiffness: 340 });
          return;
        }
        if (reduced) { runOnJS(close)(); return; }
        x.value = withTiming(Math.sign(event.translationX) * width, { duration: 145 }, finished => {
          if (finished) runOnJS(close)();
        });
      });
  }, [close, reduced, x]);
  return (
    <GestureDetector gesture={pan}>
      <Reanimated.View style={[styles.toast, offset]}>
        <View style={styles.mark} accessible={false} />
        <Text testID="native-toast" accessibilityLiveRegion="polite" numberOfLines={3} style={styles.text}>{text}</Text>
        <Pressable accessibilityLabel="Скрыть уведомление" accessibilityRole="button"
          onPress={close} style={styles.close}>
          <MaterialCommunityIcons name="close" size={19} color={chatTokens.textSecondary} />
        </Pressable>
      </Reanimated.View>
    </GestureDetector>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  layer: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 88,
    alignItems: 'center',
    zIndex: 60,
  },
  wrap: { maxWidth: '92%' },
  mark: { width: 4, height: 22, borderRadius: 2, backgroundColor: chatTokens.accentText, marginRight: 10 },
  close: { width: 44, height: 44, justifyContent: 'center', alignItems: 'center' },
  toast: {
    flexDirection: 'row', alignItems: 'center', minHeight: 50, elevation: 7,
    paddingLeft: 13, paddingRight: 2, paddingVertical: 3,
    borderRadius: 17,
    backgroundColor: chatTokens.panelBg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: chatTokens.borderSoft,
  },
  text: {
    flexShrink: 1,
    color: chatTokens.textPrimary,
    fontSize: 13,
    lineHeight: 18,
  },
});
