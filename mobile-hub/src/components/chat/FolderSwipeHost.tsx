import { createContext, type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { Gesture, GestureDetector, State } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  Easing,
  runOnJS,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import {
  folderSwipeDirection,
  shouldLockInboxRefresh,
  shouldStartFolderSwipe,
  shouldTriggerFolderSwipe,
} from '../../chat/chatGestures';

export type FolderSwipeGestureSync = {
  rowTouchActive: SharedValue<number>;
  pageOverRows: boolean;
  suppressRowPress?: () => boolean;
};

export const FolderSwipeGestureContext = createContext<FolderSwipeGestureSync | null>(null);

type Side = 'prev' | 'next';
const SPRING = { damping: 32, stiffness: 340, overshootClamping: true };
const COMMIT_FALLBACK_MS = 500;

function FolderPage({ index, position, width, side, children }: {
  index: number;
  position: SharedValue<number>;
  width: number;
  side: Side | null;
  children: ReactNode;
}) {
  const style = useAnimatedStyle(() => ({
    transform: [{ translateX: (index - position.value) * width }],
  }));
  return (
    <Animated.View
      testID={side ? `folder-swipe-preview-${side}` : undefined}
      style={[StyleSheet.absoluteFill, style]}
      pointerEvents={side ? 'none' : 'auto'}
      aria-hidden={Boolean(side)}
      accessibilityElementsHidden={Boolean(side)}
      importantForAccessibility={side ? 'no-hide-descendants' : 'auto'}
    >
      {children}
    </Animated.View>
  );
}

/**
 * Keep the active folder and its immediate neighbours keyed by folder, not slot.
 * The incoming list stays mounted at the same coordinate through the handoff.
 * Position is in pages, so the tab indicator can follow the same animation.
 */
export function FolderSwipeHost({
  enabled = true,
  capture = false,
  folderKey = 'current',
  pageIndex = 0,
  pagePosition,
  prevKey = 'prev',
  nextKey = 'next',
  renderNeighbor,
  onSwipeFolder,
  onSwipeCommit,
  onSwipeEngage,
  children,
}: {
  enabled?: boolean;
  capture?: boolean;
  folderKey?: string;
  pageIndex?: number;
  pagePosition?: SharedValue<number>;
  prevKey?: string | null;
  nextKey?: string | null;
  renderNeighbor?: (side: Side) => ReactNode;
  onSwipeFolder: (direction: Side) => void;
  /** Start optional I/O during the glide, before the visible folder changes. */
  onSwipeCommit?: (direction: Side) => void;
  onSwipeEngage?: (engaged: boolean) => void;
  children: ReactNode;
}) {
  const reduceMotion = useReducedMotion();
  const window = useWindowDimensions();
  const [layoutWidth, setLayoutWidth] = useState(0);
  const width = layoutWidth || window.width || 1;
  const localPosition = useSharedValue(pageIndex);
  const position = pagePosition ?? localPosition;
  const rowTouchActive = useSharedValue(0);
  const locked = useSharedValue(false);
  const settling = useSharedValue(false);
  const originX = useSharedValue(-1);
  const originY = useSharedValue(-1);
  const startPosition = useSharedValue(pageIndex);
  const pageOverRows = enabled && capture;
  // A press may be delivered in the same event sequence as the pan release.
  const blockPressUntil = useSharedValue(0);
  const gestureSync = useMemo(() => ({
    rowTouchActive, pageOverRows, suppressRowPress: () => Date.now() < blockPressUntil.value,
  }), [blockPressUntil, rowTouchActive, pageOverRows]);

  const swipe = useRef(onSwipeFolder);
  const commit = useRef(onSwipeCommit);
  const prepare = Boolean(onSwipeCommit);
  const engage = useRef(onSwipeEngage);
  swipe.current = onSwipeFolder;
  commit.current = onSwipeCommit;
  engage.current = onSwipeEngage;
  const engaged = useRef(false);
  const setEngaged = useCallback((value: boolean) => {
    if (engaged.current === value) return;
    engaged.current = value;
    engage.current?.(value);
  }, []);

  // Ignore a queued UI-thread completion after a tab tap, account change or resize.
  const scope = useMemo(() => ({ active: false, timer: null as ReturnType<typeof setTimeout> | null }),
    [folderKey, prevKey, nextKey, width, enabled, pageIndex, reduceMotion]);
  useLayoutEffect(() => {
    scope.active = enabled;
    position.value = pageIndex;
    originX.value = -1;
    settling.value = false;
    locked.value = false;
    if (blockPressUntil.value === Infinity) blockPressUntil.value = 0;
    return () => {
      scope.active = false;
      if (scope.timer) clearTimeout(scope.timer);
      cancelAnimation(position);
      setEngaged(false);
    };
  }, [scope, blockPressUntil, enabled, pageIndex, position, originX, locked, settling, setEngaged]);

  const prepareSwipe = useCallback((direction: Side) => {
    if (scope.active) commit.current?.(direction);
  }, [scope]);

  const fireSwipe = useCallback((direction: Side) => {
    if (!scope.active) return;
    // A folder may disappear between the gesture and the state update.
    scope.timer = setTimeout(() => {
      settling.value = false;
      position.value = reduceMotion ? pageIndex : withSpring(pageIndex, SPRING);
    }, COMMIT_FALLBACK_MS);
    swipe.current(direction);
  }, [pageIndex, position, reduceMotion, scope, settling]);

  const gesture = useMemo(() => Gesture.Pan()
    .enabled(enabled)
    .manualActivation(true)
    .maxPointers(1)
    .onTouchesDown((event, manager) => {
      'worklet';
      if (settling.value || event.allTouches.length !== 1) {
        originX.value = -1;
        manager.fail();
        return;
      }
      // A fresh tap can open a row immediately. The timeout only applies to
      // synthesized clicks from the previous release with no new touch-down.
      blockPressUntil.value = 0;
      const touch = event.allTouches[0];
      originX.value = touch.x;
      originY.value = touch.y;
    })
    .onTouchesMove((event, manager) => {
      'worklet';
      if (settling.value || originX.value < 0 || event.allTouches.length !== 1) {
        originX.value = -1;
        manager.fail();
        return;
      }
      if (event.state === State.ACTIVE) return;
      const touch = event.changedTouches[0];
      if (!touch) return;
      const dx = touch.x - originX.value;
      const dy = touch.y - originY.value;
      if (!locked.value && shouldLockInboxRefresh(dx, dy)) {
        locked.value = true;
        runOnJS(setEngaged)(true);
      }
      if ((!pageOverRows && rowTouchActive.value === 1) || (Math.abs(dy) > 18 && Math.abs(dy) > Math.abs(dx))) {
        manager.fail();
      } else if (shouldStartFolderSwipe(dx, dy)) {
        manager.activate();
      }
    })
    .onStart(() => {
      'worklet';
      blockPressUntil.value = Infinity;
      if (!locked.value) {
        locked.value = true;
        runOnJS(setEngaged)(true);
      }
      // Catch a returning page where the previous drag left it.
      cancelAnimation(position);
      startPosition.value = position.value;
    })
    .onUpdate((event) => {
      'worklet';
      if (reduceMotion || settling.value || originX.value < 0) return;
      const dx = (pageIndex - startPosition.value) * width + event.translationX;
      const available = dx > 0 ? prevKey : nextKey;
      const offset = available
        ? Math.max(-width, Math.min(width, dx))
        : Math.max(-64, Math.min(64, dx * 0.22));
      position.value = pageIndex - offset / width;
    })
    .onEnd((event, success) => {
      'worklet';
      if (!enabled || success === false || originX.value < 0 || settling.value) return;
      const dx = event.translationX;
      const direction = folderSwipeDirection(dx);
      if (!(dx > 0 ? prevKey : nextKey) || !shouldTriggerFolderSwipe(dx, event.velocityX)
        || !shouldStartFolderSwipe(dx, event.translationY)) return;
      settling.value = true;
      if (reduceMotion) {
        runOnJS(fireSwipe)(direction);
        return;
      }
      if (prepare) runOnJS(prepareSwipe)(direction);
      const target = pageIndex + (dx > 0 ? -1 : 1);
      const remaining = Math.abs(target - position.value);
      // Shorten the glide for a fast flick or an almost completed drag.
      const duration = Math.max(75, Math.min(240, 280 * remaining,
        1800 * remaining * width / Math.max(1, Math.abs(event.velocityX))));
      position.value = withTiming(target, { duration, easing: Easing.out(Easing.cubic) }, (finished) => {
        'worklet';
        if (finished) runOnJS(fireSwipe)(direction);
      });
    })
    .onFinalize(() => {
      'worklet';
      originX.value = -1;
      if (locked.value) {
        blockPressUntil.value = Date.now() + 500;
        locked.value = false;
        runOnJS(setEngaged)(false);
      }
      // A failed pan (e.g. vertical scrolling) must never interrupt a commit.
      if (!settling.value && position.value !== pageIndex) {
        position.value = reduceMotion ? pageIndex : withSpring(pageIndex, SPRING);
      }
    }), [blockPressUntil, enabled, fireSwipe, locked, nextKey, originX, originY, pageIndex, pageOverRows, position,
    prepare, prepareSwipe, prevKey, reduceMotion, rowTouchActive, setEngaged, settling, startPosition, width]);

  const preload = enabled && !reduceMotion && renderNeighbor;
  return (
    <FolderSwipeGestureContext.Provider value={gestureSync}>
      <GestureDetector gesture={gesture}>
        <View style={styles.host} onLayout={event => setLayoutWidth(event.nativeEvent.layout.width)}>
          {preload && prevKey ? (
            <FolderPage key={prevKey} index={pageIndex - 1} position={position} width={width} side="prev">
              {renderNeighbor('prev')}
            </FolderPage>
          ) : null}
          <FolderPage key={folderKey} index={pageIndex} position={position} width={width} side={null}>
            {children}
          </FolderPage>
          {preload && nextKey ? (
            <FolderPage key={nextKey} index={pageIndex + 1} position={position} width={width} side="next">
              {renderNeighbor('next')}
            </FolderPage>
          ) : null}
        </View>
      </GestureDetector>
    </FolderSwipeGestureContext.Provider>
  );
}

const styles = StyleSheet.create({ host: { flex: 1, overflow: 'hidden' } });
