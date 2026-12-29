import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type PropsWithChildren } from 'react';
import { Animated, PanResponder, StyleSheet, Text, View } from 'react-native';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import {
  resolveNativeMailSwipeAction,
  resolveNativeMailSwipeAvailability,
  type NativeMailSwipeAction,
  type NativeMailSwipeSetting,
} from '../../mail/nativeMailModel';
import type { useFluentTokens } from '../../theme/fluentTokens';

const MAX_TRANSLATE = 104;

type SwipeVisual = { icon: React.ComponentProps<typeof MaterialCommunityIcons>['name']; label: string; destructive: boolean };

function swipeVisual(action: NativeMailSwipeSetting | 'delete-forever', isRead: boolean): SwipeVisual | null {
  if (action === 'toggle-read') {
    return { icon: isRead ? 'email-outline' : 'email-open-outline', label: isRead ? 'Не прочитано' : 'Прочитано', destructive: false };
  }
  if (action === 'archive') return { icon: 'archive-arrow-down-outline', label: 'Архив', destructive: false };
  if (action === 'delete') return { icon: 'trash-can-outline', label: 'Удалить', destructive: true };
  if (action === 'delete-forever') return { icon: 'delete-forever-outline', label: 'Удалить навсегда', destructive: true };
  return null;
}

export function NativeMailSwipeRow({
  children,
  blockPressUntil,
  disabled,
  isRead,
  canArchive,
  canDelete,
  canDeleteForever,
  swipeRight,
  swipeLeft,
  tokens,
  onAction,
}: PropsWithChildren<{
  blockPressUntil?: MutableRefObject<number>;
  disabled?: boolean;
  isRead: boolean;
  canArchive?: boolean;
  canDelete?: boolean;
  canDeleteForever?: boolean;
  swipeRight?: NativeMailSwipeSetting;
  swipeLeft?: NativeMailSwipeSetting;
  tokens: ReturnType<typeof useFluentTokens>;
  onAction: (action: Exclude<NativeMailSwipeAction, null>) => Promise<void> | void;
}>) {
  const [translateX] = useState(() => new Animated.Value(0));
  const drag = useRef<number | null>(null);
  const returning = useRef<Animated.CompositeAnimation | null>(null);
  const actionInProgress = useRef(false);
  const reduceMotion = useReducedMotion();

  const capabilities = { canArchive, canDelete, canDeleteForever };
  const leadingSetting: NativeMailSwipeSetting = swipeRight || 'toggle-read';
  const trailingSetting: NativeMailSwipeSetting | 'delete-forever' = canDeleteForever ? 'delete-forever' : (swipeLeft || 'archive');
  const leadingAvailable = !disabled && leadingSetting !== 'none'
    && resolveNativeMailSwipeAvailability(leadingSetting, capabilities);
  const trailingAvailable = !disabled && (trailingSetting === 'delete-forever'
    ? true
    : trailingSetting !== 'none' && resolveNativeMailSwipeAvailability(trailingSetting, capabilities));

  const config = { reduceMotion, disabled, isRead, ...capabilities, swipeRight, swipeLeft, leadingAvailable, trailingAvailable, onAction };
  const current = useRef(config);
  useLayoutEffect(() => { current.current = config; });

  const stopReturn = useCallback(() => {
    const motion = returning.current;
    if (!motion) return;
    returning.current = null;
    motion.stop();
    translateX.setValue(0);
  }, [translateX]);

  useLayoutEffect(() => {
    if (reduceMotion) stopReturn();
  }, [reduceMotion, stopReturn]);

  // A change in the mailbox actions invalidates this gesture even if the
  // original settings are restored before the user lifts their finger.
  useLayoutEffect(() => {
    if (drag.current === null) return;
    drag.current = null;
    translateX.setValue(0);
  }, [disabled, isRead, leadingAvailable, trailingAvailable, leadingSetting, trailingSetting, translateX]);

  useLayoutEffect(() => () => {
    drag.current = null;
    returning.current?.stop();
    returning.current = null;
  }, []);

  const finishDrag = useCallback(() => {
    if (blockPressUntil) blockPressUntil.current = Date.now() + 500;
    const distance = drag.current;
    drag.current = null;
    if (!distance) return;
    if (current.current.reduceMotion) {
      translateX.setValue(0);
      return;
    }
    const motion = Animated.spring(translateX, {
      toValue: 0,
      bounciness: 0,
      speed: 28,
      useNativeDriver: true,
      isInteraction: false,
    });
    returning.current = motion;
    motion.start(() => {
      if (returning.current === motion) returning.current = null;
    });
  }, [blockPressUntil, translateX]);

  const panResponder = useMemo(() =>
    PanResponder.create({
      // A platform may dispatch a press from the same pointer-up as a pan.
      // Reset at the next pointer-down so a new tap never has to wait.
      onStartShouldSetPanResponderCapture: (_event, gesture) => {
        if (blockPressUntil && !(gesture.numberActiveTouches > 1)) blockPressUntil.current = 0;
        return false;
      },
      onPanResponderGrant: (_event, gesture) => {
        if (blockPressUntil) blockPressUntil.current = Infinity;
        if (current.current.disabled || actionInProgress.current || gesture.numberActiveTouches > 1) return;
        stopReturn();
        drag.current = 0;
      },
      onPanResponderStart: (_event, gesture) => {
        if (gesture.numberActiveTouches > 1) finishDrag();
      },
      onMoveShouldSetPanResponder: (_event, gesture) => {
        if (gesture.numberActiveTouches > 1 || actionInProgress.current) return false;
        if (!(gesture.dx > 0 ? current.current.leadingAvailable : current.current.trailingAvailable)) return false;
        return Math.abs(gesture.dx) > 16
          && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.6;
      },
      onPanResponderMove: (_event, gesture) => {
        if (drag.current === null) return;
        if (gesture.numberActiveTouches > 1) { finishDrag(); return; }
        const clamped = Math.max(current.current.trailingAvailable ? -MAX_TRANSLATE : 0,
          Math.min(current.current.leadingAvailable ? MAX_TRANSLATE : 0, gesture.dx));
        if (drag.current === clamped) return;
        drag.current = clamped;
        translateX.setValue(clamped);
      },
      onPanResponderRelease: (_event, gesture) => {
        const distance = drag.current;
        finishDrag();
        if (!distance || current.current.disabled || gesture.numberActiveTouches > 1
          || Math.sign(distance) !== Math.sign(gesture.dx) || Math.abs(gesture.dy) >= Math.abs(gesture.dx)) return;
        const resolved = resolveNativeMailSwipeAction(gesture.dx, current.current);
        if (!resolved || actionInProgress.current) return;
        actionInProgress.current = true;
        Promise.resolve(current.current.onAction(resolved)).catch(() => undefined).finally(() => {
          actionInProgress.current = false;
        });
      },
      onPanResponderTerminate: finishDrag,
    }), [blockPressUntil, finishDrag, stopReturn, translateX]);

  const leading = leadingAvailable ? swipeVisual(leadingSetting, isRead) : null;
  const trailing = trailingAvailable ? swipeVisual(trailingSetting, isRead) : null;

  return (
    <View style={styles.clip}>
      <View style={StyleSheet.absoluteFill} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <View style={styles.underlay}>
          {leading ? (
            <View style={[styles.action, styles.leading, { backgroundColor: leading.destructive ? tokens.error : tokens.primary }]}>
              <MaterialCommunityIcons name={leading.icon} size={19} color="#fff" />
              <Text style={[styles.actionText, { color: '#fff' }]} numberOfLines={2}>{leading.label}</Text>
            </View>
          ) : <View style={styles.action} />}
          {trailing ? (
            <View style={[styles.action, styles.trailing, { backgroundColor: trailing.destructive ? tokens.error : tokens.primary }]}>
              <MaterialCommunityIcons name={trailing.icon} size={19} color="#fff" />
              <Text style={[styles.actionText, { color: '#fff' }]} numberOfLines={2}>{trailing.label}</Text>
            </View>
          ) : null}
        </View>
      </View>
      <Animated.View {...panResponder.panHandlers} style={{ transform: [{ translateX }] }}>
        {children}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  clip: { overflow: 'hidden' },
  underlay: { flex: 1, flexDirection: 'row', justifyContent: 'space-between' },
  action: { width: MAX_TRANSLATE, alignItems: 'center', justifyContent: 'center', gap: 2 },
  leading: { alignSelf: 'flex-start' },
  trailing: { alignSelf: 'flex-end' },
  actionText: { fontSize: 12, fontWeight: '800', textAlign: 'center' },
});
