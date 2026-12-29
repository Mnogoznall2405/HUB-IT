import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type RefObject } from 'react';
import {
  ActivityIndicator,
  Animated,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from 'react-native';
import { initialWindowMetrics, SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import { clearPhotoOrigin, photoOrigin } from '../../chat/chatPhotoOrigin';
import { useUiOpenTiming } from '../../diagnostics/uiOpenTiming';
import {
  clampMediaTranslation,
  clampMediaZoom,
  findThreadMediaIndex,
  getMediaViewerPanBounds,
  isVideoChatAttachment,
  mediaViewerDragAxis,
  pickChatAttachmentOriginalUrl,
  pickChatAttachmentPreviewUrl,
  resolveMediaViewerRelease,
  stepThreadMediaIndex,
  type ChatMediaItem,
} from '../../chat/chatMedia';
import { resolveAttachmentUrl } from '../../utils/attachmentUrl';
import { ChatAuthenticatedImage, type ChatImageLoadEvent } from './ChatAuthenticatedImage';
import { ChatVideoPlayer } from './ChatVideoPlayer';
import { PresenceAvatar } from './PresenceAvatar';

type Point = { x: number; y: number };

function pinchMetrics(event: GestureResponderEvent): { distance: number; center: Point } | null {
  const touches = event.nativeEvent.touches;
  if (!touches || touches.length < 2) return null;
  const first = touches[0];
  const second = touches[1];
  return {
    distance: Math.hypot(first.pageX - second.pageX, first.pageY - second.pageY),
    center: {
      x: (first.locationX + second.locationX) / 2,
      y: (first.locationY + second.locationY) / 2,
    },
  };
}

function mediaKey(item?: ChatMediaItem | null): string {
  return item ? `${item.message.id}:${item.attachment.id}` : '';
}

type ViewerProps = Omit<ComponentProps<typeof ChatMediaViewerPage>, 'closeRequestRef'>;

export function ChatMediaViewer(props: ViewerProps) {
  useUiOpenTiming('media-viewer', Boolean(props.item));
  return props.item ? <OpenMediaViewer {...props} /> : null;
}

function OpenMediaViewer(props: ViewerProps) {
  const reduceMotion = useReducedMotion();
  // Android recreates the native dialog if animationType changes. Keep the
  // opening transition stable even after the page consumes the thumbnail.
  const [animationType] = useState<'none' | 'fade'>(() =>
    reduceMotion || photoOrigin(props.item?.attachment) ? 'none' : 'fade');
  const closeRequestRef = useRef<(() => void) | null>(null);
  return (
    <Modal testID="chat-media-modal" visible animationType={animationType} transparent
      statusBarTranslucent navigationBarTranslucent presentationStyle="overFullScreen" onRequestClose={() => (closeRequestRef.current || props.onClose)()}>
      <ChatMediaViewerPage {...props} closeRequestRef={closeRequestRef} />
    </Modal>
  );
}

function ChatMediaViewerPage({
  item,
  items = [],
  onChange,
  onClose,
  onOpen,
  onShare,
  onSave,
  onForward,
  onRequestMore,
  offline = false,
  closeRequestRef,
}: {
  item: ChatMediaItem | null;
  items?: ChatMediaItem[];
  onChange?: (next: ChatMediaItem) => void;
  onClose: () => void;
  onOpen: () => void;
  onShare: () => void;
  onSave: () => void;
  onForward: () => void;
  onRequestMore?: (anchor?: string) => Promise<boolean>;
  offline?: boolean;
  closeRequestRef: RefObject<(() => void) | null>;
}) {
  const reduceMotion = useReducedMotion();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const message = item?.message || null;
  const attachment = item?.attachment || null;
  const visible = Boolean(item);
  const [origin] = useState(() => {
    const frame = !reduceMotion && photoOrigin(attachment);
    return frame && item ? { frame, key: mediaKey(item), windowWidth, windowHeight } : null;
  });
  const [flight] = useState(() => new Animated.Value(origin ? 0 : 1));
  const closing = useRef(false);
  useLayoutEffect(() => {
    if (attachment) clearPhotoOrigin(attachment);
  }, [attachment]);
  useLayoutEffect(() => {
    if (!origin || reduceMotion) {
      flight.setValue(1);
      return;
    }
    const animation = Animated.timing(flight, { toValue: 1, duration: 205, useNativeDriver: true, isInteraction: false });
    animation.start();
    return () => animation.stop();
  }, [flight, origin, reduceMotion]);
  useLayoutEffect(() => () => flight.stopAnimation(), [flight]);
  const transitionGeneration = useRef(0);
  const transitioning = useRef(false);
  const offsetY = useRef(new Animated.Value(0)).current;
  const scale = useRef(new Animated.Value(1)).current;
  const pageX = useRef(new Animated.Value(0)).current;
  const translateX = useRef(new Animated.Value(0)).current;
  const translateY = useRef(new Animated.Value(0)).current;
  const scaleValue = useRef(1);
  const translateValue = useRef<Point>({ x: 0, y: 0 });
  const panStart = useRef<Point>({ x: 0, y: 0 });
  const pinchStart = useRef({
    distance: 0,
    scale: 1,
    center: { x: 0, y: 0 },
    translation: { x: 0, y: 0 },
  });
  const pinching = useRef(false);
  const dragAxis = useRef<'page' | 'dismiss' | 'zoom' | null>(null);
  const gestureStartedAt = useRef(0);
  const lastTapAt = useRef(0);
  const singleTapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [zoomLevel, setZoomLevel] = useState(1);
  const zoomed = zoomLevel > 1.05;
  const [stageSize, setStageSize] = useState({ width: windowWidth, height: windowHeight });
  const [loadedMediaSize, setLoadedMediaSize] = useState({ key: '', width: 0, height: 0 });
  const mediaSize = loadedMediaSize.key === mediaKey(item) ? loadedMediaSize : { width: 0, height: 0 };
  const isVideo = isVideoChatAttachment(attachment);
  const senderName = message?.sender?.full_name || message?.sender?.username || 'Участник';
  const createdAt = message?.created_at ? new Date(message.created_at) : null;
  const timeLabel = createdAt && Number.isFinite(createdAt.getTime())
    ? createdAt.toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '';
  const resolvedItems = items.length ? items : (item ? [item] : []);
  const latestItems = useRef(resolvedItems);
  useLayoutEffect(() => { latestItems.current = resolvedItems; }, [resolvedItems]);
  const currentIndex = item
    ? findThreadMediaIndex(resolvedItems, item.message.id, item.attachment.id)
    : -1;
  const safeIndex = currentIndex >= 0 ? currentIndex : 0;
  const previousIndex = stepThreadMediaIndex(safeIndex, 'prev', resolvedItems.length);
  const nextIndex = stepThreadMediaIndex(safeIndex, 'next', resolvedItems.length);
  const previousItem = previousIndex == null ? null : resolvedItems[previousIndex];
  const nextItem = nextIndex == null ? null : resolvedItems[nextIndex];
  const canPrev = Boolean(previousItem && onChange);
  const canNext = Boolean(onChange && (nextItem || onRequestMore));
  const [olderRequest, setOlderRequest] = useState<{ generation: number; ready: boolean } | null>(null);
  const safeInsets = useContext(SafeAreaInsetsContext) ?? initialWindowMetrics?.insets;
  const topInset = safeInsets?.top ?? (Platform.OS === 'android' ? StatusBar.currentHeight || 0 : 47);
  const bottomInset = Math.max(safeInsets?.bottom || 0, 12);

  const setTranslation = useCallback((x: number, y: number) => {
    translateValue.current = { x, y };
    translateX.setValue(x);
    translateY.setValue(y);
  }, [translateX, translateY]);

  const resetTransforms = useCallback(() => {
    [pageX, scale, translateX, translateY, offsetY].forEach((value) => value.stopAnimation());
    pageX.setValue(0);
    scaleValue.current = 1;
    setZoomLevel(1);
    scale.setValue(1);
    setTranslation(0, 0);
    offsetY.setValue(0);
    dragAxis.current = null;
    pinching.current = false;
  }, [offsetY, pageX, scale, setTranslation, translateX, translateY]);

  useLayoutEffect(() => {
    transitionGeneration.current += 1;
    setOlderRequest(null);
    transitioning.current = false;
    if (singleTapTimer.current) clearTimeout(singleTapTimer.current);
    singleTapTimer.current = null;
    lastTapAt.current = 0;
    resetTransforms();
    setChromeVisible(true);
  }, [item?.message.id, item?.attachment.id, resetTransforms]);

  // The thread starts its first page on open. Inserting newer items before
  // an old active photo moves its index, but is not a swipe to another item.
  const activeKey = mediaKey(item);
  const lastViewed = useRef(activeKey);
  useEffect(() => {
    if (lastViewed.current === activeKey) return;
    lastViewed.current = activeKey;
    if (visible && safeIndex >= Math.max(0, resolvedItems.length - 3)) void onRequestMore?.();
  }, [activeKey, onRequestMore, resolvedItems.length, safeIndex, visible]);

  useLayoutEffect(() => () => {
    transitionGeneration.current += 1;
    if (singleTapTimer.current) clearTimeout(singleTapTimer.current);
    [offsetY, pageX, scale, translateX, translateY].forEach((value) => value.stopAnimation());
  }, [offsetY, pageX, scale, translateX, translateY]);

  const animateTransform = useCallback((nextScale: number, x: number, y: number) => {
    scaleValue.current = nextScale;
    setZoomLevel(nextScale);
    translateValue.current = { x, y };
    if (reduceMotion) {
      scale.setValue(nextScale);
      translateX.setValue(x);
      translateY.setValue(y);
      return;
    }
    Animated.parallel([
      Animated.spring(scale, { toValue: nextScale, useNativeDriver: true, speed: 28, bounciness: 3 }),
      Animated.spring(translateX, { toValue: x, useNativeDriver: true, speed: 28, bounciness: 3 }),
      Animated.spring(translateY, { toValue: y, useNativeDriver: true, speed: 28, bounciness: 3 }),
    ]).start();
  }, [reduceMotion, scale, translateX, translateY]);

  const settleZoom = useCallback(() => {
    const nextScale = scaleValue.current < 1.05 ? 1 : clampMediaZoom(scaleValue.current);
    const bounds = getMediaViewerPanBounds({
      viewportWidth: stageSize.width,
      viewportHeight: stageSize.height,
      mediaWidth: mediaSize.width,
      mediaHeight: mediaSize.height,
      scale: nextScale,
    });
    animateTransform(
      nextScale,
      clampMediaTranslation(translateValue.current.x, bounds.x),
      clampMediaTranslation(translateValue.current.y, bounds.y),
    );
  }, [animateTransform, mediaSize.height, mediaSize.width, stageSize.height, stageSize.width]);

  const zoomAt = useCallback((nextScale: number, focal?: Point) => {
    const clampedScale = clampMediaZoom(nextScale);
    if (clampedScale <= 1.05) {
      animateTransform(1, 0, 0);
      return;
    }
    const point = focal || { x: stageSize.width / 2, y: stageSize.height / 2 };
    const ratio = clampedScale / Math.max(1, scaleValue.current);
    const focalX = point.x - stageSize.width / 2;
    const focalY = point.y - stageSize.height / 2;
    const nextX = (translateValue.current.x - focalX) * ratio + focalX;
    const nextY = (translateValue.current.y - focalY) * ratio + focalY;
    const bounds = getMediaViewerPanBounds({
      viewportWidth: stageSize.width,
      viewportHeight: stageSize.height,
      mediaWidth: mediaSize.width,
      mediaHeight: mediaSize.height,
      scale: clampedScale,
    });
    animateTransform(
      clampedScale,
      clampMediaTranslation(nextX, bounds.x),
      clampMediaTranslation(nextY, bounds.y),
    );
  }, [animateTransform, mediaSize.height, mediaSize.width, stageSize.height, stageSize.width]);

  const goPage = useCallback((direction: 'next' | 'prev') => {
    const nextPageIndex = stepThreadMediaIndex(safeIndex, direction, resolvedItems.length);
    if (nextPageIndex == null) {
      transitioning.current = false;
      resetTransforms();
      return;
    }
    const next = latestItems.current.find((candidate) => mediaKey(candidate) === mediaKey(resolvedItems[nextPageIndex]));
    if (!next) {
      transitioning.current = false;
      resetTransforms();
      return;
    }
    // Keep the outgoing frame offscreen until React commits the next active slot.
    onChange?.(next);
  }, [onChange, resetTransforms, resolvedItems, safeIndex]);

  const settlePage = useCallback(() => {
    if (reduceMotion) {
      pageX.setValue(0);
      offsetY.setValue(0);
      return;
    }
    Animated.parallel([
      Animated.spring(offsetY, { toValue: 0, useNativeDriver: true, speed: 28, bounciness: 3 }),
      Animated.spring(pageX, { toValue: 0, useNativeDriver: true, speed: 28, bounciness: 3 }),
    ]).start();
  }, [offsetY, pageX, reduceMotion]);

  const completePage = useCallback((direction: 'next' | 'prev') => {
    if (transitioning.current || !onChange) return;
    transitioning.current = true;
    const generation = ++transitionGeneration.current;
    if (reduceMotion) {
      goPage(direction);
      return;
    }
    const target = direction === 'next' ? -stageSize.width : stageSize.width;
    if (scaleValue.current > 1) resetTransforms();
    Animated.timing(pageX, { toValue: target, duration: 180, useNativeDriver: true })
      .start(({ finished }) => {
        if (generation !== transitionGeneration.current) return;
        if (finished) goPage(direction);
        else { transitioning.current = false; settlePage(); }
      });
  }, [goPage, onChange, pageX, reduceMotion, resetTransforms, settlePage, stageSize.width]);

  const requestPage = useCallback((direction: 'next' | 'prev') => {
    if (direction === 'prev' || nextItem) {
      completePage(direction);
      return;
    }
    // Keep the current frame on screen while the older neighbour is unknown.
    settlePage();
    if (!onRequestMore || !item || olderRequest || transitioning.current) return;
    const generation = ++transitionGeneration.current;
    setOlderRequest({ generation, ready: false });
    void onRequestMore(item.message.local_status ? undefined : item.attachment.id).then(loaded => {
      if (generation !== transitionGeneration.current) return;
      setOlderRequest(loaded ? { generation, ready: true } : null);
    });
  }, [completePage, item, nextItem, olderRequest, onRequestMore, settlePage]);

  useEffect(() => {
    if (!olderRequest?.ready) return;
    setOlderRequest(null);
    if (olderRequest.generation !== transitionGeneration.current || !nextItem || transitioning.current) return;
    // Animate only once the adjacent slot is mounted. A single gesture must
    // not also start a speculative request at the end of a short page.
    lastViewed.current = mediaKey(nextItem);
    completePage('next');
  }, [completePage, nextItem, olderRequest]);

  const requestClose = useCallback(() => {
    if (closing.current) return;
    transitionGeneration.current += 1;
    transitioning.current = true;
    [pageX, translateX, offsetY, scale, translateY].forEach((value) => value.stopAnimation());
    if (singleTapTimer.current) clearTimeout(singleTapTimer.current);
    if (origin && !reduceMotion && origin.key === mediaKey(item) && windowWidth === origin.windowWidth
      && windowHeight === origin.windowHeight && scaleValue.current === 1) {
      const { frame } = origin;
      const current = frame.source();
      // Avoid flying to a different row after scrolling, rotation or recycling.
      if (current && Math.abs(current.x - frame.x) < 4 && Math.abs(current.y - frame.y) < 4
        && Math.abs(current.width - frame.width) < 4 && Math.abs(current.height - frame.height) < 4) {
        closing.current = true;
        Animated.timing(flight, { toValue: 0, duration: 155, useNativeDriver: true, isInteraction: false })
          .start(({ finished }) => {
            if (finished) onClose();
            else {
              closing.current = false;
              transitioning.current = false;
            }
          });
        return;
      }
    }
    onClose();
  }, [flight, item, offsetY, onClose, origin, pageX, reduceMotion, scale, translateX, translateY, windowHeight, windowWidth]);

  useLayoutEffect(() => {
    closeRequestRef.current = requestClose;
    return () => { if (closeRequestRef.current === requestClose) closeRequestRef.current = null; };
  }, [closeRequestRef, requestClose]);

  const completeDismiss = useCallback(() => {
    if (transitioning.current) return;
    transitioning.current = true;
    const generation = ++transitionGeneration.current;
    if (reduceMotion) {
      onClose();
      resetTransforms();
      return;
    }
    Animated.timing(offsetY, {
      toValue: Math.max(stageSize.height, windowHeight),
      duration: 180,
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (generation !== transitionGeneration.current) return;
      if (finished) onClose();
      transitioning.current = false;
      resetTransforms();
    });
  }, [offsetY, onClose, reduceMotion, resetTransforms, stageSize.height, windowHeight]);

  const handleTap = useCallback((point: Point) => {
    const now = Date.now();
    if (now - lastTapAt.current <= 280) {
      lastTapAt.current = 0;
      if (singleTapTimer.current) clearTimeout(singleTapTimer.current);
      singleTapTimer.current = null;
      zoomAt(scaleValue.current > 1.05 ? 1 : 3, point);
      return;
    }
    lastTapAt.current = now;
    singleTapTimer.current = setTimeout(() => {
      setChromeVisible((current) => !current);
      singleTapTimer.current = null;
    }, 285);
  }, [zoomAt]);

  const beginPinch = useCallback((event: GestureResponderEvent) => {
    const metrics = pinchMetrics(event);
    if (!metrics || metrics.distance <= 8) return false;
    pageX.setValue(0);
    offsetY.setValue(0);
    pinching.current = true;
    dragAxis.current = 'zoom';
    pinchStart.current = {
      distance: metrics.distance,
      scale: scaleValue.current,
      center: metrics.center,
      translation: { ...translateValue.current },
    };
    return true;
  }, [offsetY, pageX]);

  const panResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => !isVideo && !transitioning.current,
    onMoveShouldSetPanResponder: (event, gesture) => {
      if (isVideo || transitioning.current) return false;
      if ((event.nativeEvent.touches?.length || 0) >= 2) return true;
      if (scaleValue.current > 1.01) return Math.abs(gesture.dx) > 4 || Math.abs(gesture.dy) > 4;
      return Math.abs(gesture.dy) > 8 || Math.abs(gesture.dx) > 8;
    },
    onMoveShouldSetPanResponderCapture: (event, gesture) => {
      // Video owns scrubbing/volume gestures; navigation remains in the toolbar.
      if (isVideo || transitioning.current) return false;
      if ((event.nativeEvent.touches?.length || 0) >= 2) return true;
      return Math.abs(gesture.dy) > 8 || Math.abs(gesture.dx) > 8;
    },
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: (event) => {
      if (singleTapTimer.current) clearTimeout(singleTapTimer.current);
      singleTapTimer.current = null;
      gestureStartedAt.current = Date.now();
      dragAxis.current = null;
      panStart.current = { ...translateValue.current };
      if ((event.nativeEvent.touches?.length || 0) >= 2) beginPinch(event);
    },
    onPanResponderMove: (event, gesture) => {
      if ((event.nativeEvent.touches?.length || 0) >= 2) {
        if (!pinching.current && !beginPinch(event)) return;
        const metrics = pinchMetrics(event);
        if (!metrics || pinchStart.current.distance <= 8) return;
        const nextScale = clampMediaZoom(
          pinchStart.current.scale * (metrics.distance / pinchStart.current.distance),
        );
        const ratio = nextScale / Math.max(1, pinchStart.current.scale);
        const centerDeltaX = metrics.center.x - pinchStart.current.center.x;
        const centerDeltaY = metrics.center.y - pinchStart.current.center.y;
        const focalX = pinchStart.current.center.x - stageSize.width / 2;
        const focalY = pinchStart.current.center.y - stageSize.height / 2;
        const bounds = getMediaViewerPanBounds({
          viewportWidth: stageSize.width,
          viewportHeight: stageSize.height,
          mediaWidth: mediaSize.width,
          mediaHeight: mediaSize.height,
          scale: nextScale,
        });
        const nextX = clampMediaTranslation(
          (pinchStart.current.translation.x - focalX) * ratio + focalX + centerDeltaX,
          bounds.x,
        );
        const nextY = clampMediaTranslation(
          (pinchStart.current.translation.y - focalY) * ratio + focalY + centerDeltaY,
          bounds.y,
        );
        scaleValue.current = nextScale;
        setZoomLevel(Math.round(nextScale * 10) / 10);
        scale.setValue(nextScale);
        setTranslation(nextX, nextY);
        return;
      }
      if (pinching.current) return;
      if (scaleValue.current > 1.01) {
        dragAxis.current = 'zoom';
        const bounds = getMediaViewerPanBounds({
          viewportWidth: stageSize.width,
          viewportHeight: stageSize.height,
          mediaWidth: mediaSize.width,
          mediaHeight: mediaSize.height,
          scale: scaleValue.current,
        });
        setTranslation(
          clampMediaTranslation(panStart.current.x + gesture.dx, bounds.x),
          clampMediaTranslation(panStart.current.y + gesture.dy, bounds.y),
        );
        return;
      }
      if (!dragAxis.current) {
        dragAxis.current = mediaViewerDragAxis(gesture.dx, gesture.dy, scaleValue.current);
      }
      if (dragAxis.current === 'page') {
        const rubber = gesture.dx < 0 && !nextItem
          ? gesture.dx / 3
          : gesture.dx > 0 && !canPrev
            ? gesture.dx / 3
            : gesture.dx;
        pageX.setValue(rubber);
        offsetY.setValue(0);
      } else if (dragAxis.current === 'dismiss' && gesture.dy > 0) {
        offsetY.setValue(reduceMotion ? 0 : gesture.dy);
      }
    },
    onPanResponderRelease: (event, gesture) => {
      if (pinching.current) {
        pinching.current = false;
        settleZoom();
        return;
      }
      const isTap = Math.abs(gesture.dx) < 8
        && Math.abs(gesture.dy) < 8
        && Date.now() - gestureStartedAt.current < 260;
      if (isTap && !isVideo) {
        handleTap({ x: event.nativeEvent.locationX, y: event.nativeEvent.locationY });
        return;
      }
      if (scaleValue.current > 1.01) {
        settleZoom();
        return;
      }
      const action = resolveMediaViewerRelease({
        dx: gesture.dx,
        dy: gesture.dy,
        velocityX: gesture.vx * 1000,
        velocityY: gesture.vy * 1000,
        scale: scaleValue.current,
        width: stageSize.width,
        height: stageSize.height,
        canPrev,
        canNext,
      });
      if (action === 'dismiss') completeDismiss();
      else if (action === 'next' || action === 'prev') requestPage(action);
      else settlePage();
    },
    onPanResponderTerminate: () => {
      pinching.current = false;
      if (scaleValue.current > 1.01) settleZoom();
      else settlePage();
    },
  }), [
    beginPinch,
    canNext,
    canPrev,
    completeDismiss,
    nextItem,
    requestPage,
    handleTap,
    isVideo,
    mediaSize.height,
    mediaSize.width,
    offsetY,
    reduceMotion,
    scale,
    setTranslation,
    settlePage,
    settleZoom,
    stageSize.height,
    stageSize.width,
    pageX,
  ]);

  const handleImageLoad = (event: ChatImageLoadEvent) => {
    const source = event.nativeEvent.source;
    if (source?.width && source?.height) setLoadedMediaSize({ key: mediaKey(item), width: source.width, height: source.height });
  };

  const handleStageLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0 && (width !== stageSize.width || height !== stageSize.height)) {
      // Rotation/resizing invalidates pixel-based swipe targets and zoom bounds.
      transitionGeneration.current += 1;
      setOlderRequest(null);
      transitioning.current = false;
      resetTransforms();
      setStageSize({ width, height });
    }
  };

  const dismissProgress = offsetY.interpolate({
    inputRange: [0, Math.max(220, stageSize.height / 2)],
    outputRange: [1, 0.18],
    extrapolate: 'clamp',
  });

  const flightStyle = useMemo(() => {
    if (!origin || reduceMotion) return undefined;
    const { frame } = origin;
    const from = (value: number, to = 0) => flight.interpolate({ inputRange: [0, 1], outputRange: [value, to] });
    return {
      opacity: from(0, 1),
      transform: [
        { translateX: from(frame.x + (frame.width - origin.windowWidth) / 2) },
        { translateY: from(frame.y + (frame.height - origin.windowHeight) / 2) },
        { scale: from(Math.min(1, frame.width / origin.windowWidth, frame.height / origin.windowHeight), 1) },
      ],
    };
  }, [origin, flight, reduceMotion]);
  return (
      <Animated.View testID="chat-media-safe-area" style={[styles.root, flightStyle, { paddingTop: topInset, paddingBottom: bottomInset, paddingLeft: safeInsets?.left || 0, paddingRight: safeInsets?.right || 0 }]}>
        <Animated.View pointerEvents="none" style={[styles.backdrop, { opacity: dismissProgress }]} />
          <View testID="chat-media-top-bar" style={[styles.topBar, !chromeVisible && styles.hiddenChrome]}
            pointerEvents={chromeVisible ? 'auto' : 'none'} accessibilityElementsHidden={!chromeVisible}
            importantForAccessibility={chromeVisible ? 'auto' : 'no-hide-descendants'}>
            <Pressable onPress={requestClose} style={styles.iconButton} accessibilityRole="button" accessibilityLabel="Закрыть просмотр">
              <MaterialCommunityIcons name="arrow-left" size={24} color="#fff" />
            </Pressable>
            {windowWidth >= 360 ? <PresenceAvatar label={senderName} avatarUrl={message?.sender?.avatar_url} size={36} /> : null}
            <View style={styles.meta}>
              <Text style={styles.sender} numberOfLines={1}>{senderName}</Text>
              <Text style={styles.time} numberOfLines={1}>
                {resolvedItems.length > 1
                  ? `${safeIndex + 1} / ${resolvedItems.length}`
                  : timeLabel || attachment?.file_name || 'Вложение'}
              </Text>
            </View>
            {canPrev ? (
              <Pressable
                onPress={() => completePage('prev')}
                style={styles.iconButton}
                accessibilityRole="button"
                accessibilityLabel="Предыдущее фото"
              >
                <MaterialCommunityIcons name="chevron-left" size={25} color="#fff" />
              </Pressable>
            ) : null}
            {canNext ? (
              <Pressable
                onPress={() => requestPage('next')}
                disabled={Boolean(olderRequest)}
                accessibilityState={{ busy: Boolean(olderRequest) }}
                style={styles.iconButton}
                accessibilityRole="button"
                accessibilityLabel="Следующее фото"
              >
                {olderRequest ? <ActivityIndicator size="small" color="#fff" />
                  : <MaterialCommunityIcons name="chevron-right" size={25} color="#fff" />}
              </Pressable>
            ) : null}
            {!isVideo ? (
              <Pressable
                onPress={() => zoomAt(scaleValue.current > 1.05 ? 1 : 3)}
                style={styles.iconButton}
                accessibilityRole="button"
                accessibilityLabel={zoomed ? 'Уменьшить фото' : 'Увеличить фото'}
              >
                <MaterialCommunityIcons name={zoomed ? 'magnify-minus-outline' : 'magnify-plus-outline'} size={25} color="#fff" />
              </Pressable>
            ) : null}
          </View>
        <View style={styles.stage} onLayout={handleStageLayout} testID="chat-media-viewer-stage">
          {[previousItem, item, nextItem].filter((candidate): candidate is ChatMediaItem => Boolean(candidate))
            .map((slotItem) => {
              const active = mediaKey(slotItem) === mediaKey(item);
              const pageOffset = active ? 0 : mediaKey(slotItem) === mediaKey(previousItem) ? -stageSize.width : stageSize.width;
              return (
          <Animated.View
            key={mediaKey(slotItem)}
            testID={active ? "chat-media-current-slot" : undefined}
            pointerEvents={active ? "auto" : "none"}
            accessibilityElementsHidden={!active}
            importantForAccessibility={active ? "auto" : "no-hide-descendants"}
            style={[
              styles.currentSlot,
              {
                transform: [
                  { translateX: Animated.add(pageX, active ? translateX : pageOffset) },
                  { translateY: active ? Animated.add(offsetY, translateY) : 0 },
                  { scale: active ? scale : 1 },
                ],
                opacity: dismissProgress,
              },
            ]}
            accessible={active && !isVideo}
            accessibilityLabel={attachment?.file_name || (isVideo ? 'Видео' : 'Изображение')}
            accessibilityHint={!isVideo ? 'Двойное нажатие увеличивает фото' : undefined}
            accessibilityActions={!isVideo ? [
              { name: 'increment', label: 'Увеличить' },
              { name: 'decrement', label: 'Уменьшить' },
              { name: 'activate', label: 'Сбросить масштаб' },
            ] : undefined}
            onAccessibilityAction={(event) => {
              if (event.nativeEvent.actionName === 'increment') zoomAt(Math.min(4, scaleValue.current + 1));
              else if (event.nativeEvent.actionName === 'decrement') zoomAt(Math.max(1, scaleValue.current - 1));
              else if (event.nativeEvent.actionName === 'activate') zoomAt(1);
            }}
            {...(active ? panResponder.panHandlers : {})}
          >
            <MediaSlotContent item={slotItem} active={active} onLoad={handleImageLoad} reduceMotion={reduceMotion} />
          </Animated.View>
              );
            })}
        </View>
          {zoomed && chromeVisible ? <Text pointerEvents="none" style={[styles.zoomTag, { top: topInset + 65 }]}>× {zoomLevel.toFixed(1)}</Text> : null}
          {onChange && resolvedItems.length > 1 && windowHeight > 390 ? (
            <View style={[styles.strip, !chromeVisible && styles.hiddenChrome]} pointerEvents={chromeVisible ? 'auto' : 'none'}
              accessibilityElementsHidden={!chromeVisible} importantForAccessibility={chromeVisible ? 'auto' : 'no-hide-descendants'}>
              {resolvedItems.slice(Math.max(0, safeIndex - 2), safeIndex + 3).map((entry, offset) => {
                const index = Math.max(0, safeIndex - 2) + offset;
                const video = isVideoChatAttachment(entry.attachment);
                return <Pressable key={mediaKey(entry)} accessibilityRole="button" accessibilityState={{ selected: safeIndex === index }}
                  accessibilityLabel={`${video ? 'Видео' : 'Фото'} ${index + 1} из ${resolvedItems.length}`}
                  style={[styles.thumb, index === safeIndex && styles.currentThumb]}
                  onPress={() => {
                    if (transitioning.current || index === safeIndex) return;
                    const next = latestItems.current.find(candidate => mediaKey(candidate) === mediaKey(entry));
                    if (next) onChange(next);
                  }}>
                  <MediaThumbnail key={offline ? 'offline' : 'online'} item={entry} active={index === safeIndex} />
                </Pressable>;
              })}
            </View>
          ) : null}
          <View testID="chat-media-actions" style={[styles.actions, !chromeVisible && styles.hiddenChrome]} accessibilityRole="toolbar"
            pointerEvents={chromeVisible ? 'auto' : 'none'} accessibilityElementsHidden={!chromeVisible}
            importantForAccessibility={chromeVisible ? 'auto' : 'no-hide-descendants'}>
            <Action icon="open-in-new" label="Открыть" onPress={onOpen} />
            <Action icon="share-variant-outline" label="Поделиться" onPress={onShare} />
            {!offline ? <Action icon="share-outline" label="Переслать" onPress={onForward} /> : null}
            {!offline ? <Action icon="folder-download-outline" label="В «Мои файлы»" onPress={onSave} /> : null}
          </View>
      </Animated.View>
  );
}

function resolveMediaUri(uri: string | null): string | null {
  return uri && /^(file|content):/i.test(uri) ? uri : resolveAttachmentUrl(uri);
}

function pendingPhoto(item: ChatMediaItem) {
  const { id, local_uri } = item.attachment;
  return !isVideoChatAttachment(item.attachment) && id.startsWith('pending-attachment:')
    && /^(file|content):/i.test(local_uri || '') ? local_uri : null;
}

function MediaThumbnail({ item, active }: { item: ChatMediaItem; active: boolean }) {
  const { attachment } = item;
  const video = isVideoChatAttachment(attachment);
  const variants = attachment.variant_urls;
  const preview = resolveMediaUri(pendingPhoto(item) || pickChatAttachmentPreviewUrl(attachment));
  const small = resolveAttachmentUrl(video ? variants?.poster : variants?.thumb || variants?.thumbnail);
  const primary = small || preview;
  // Only the active photo already requests the full-size original. Never
  // download a video as an image or fan out original downloads on errors.
  const original = active && !video ? resolveAttachmentUrl(pickChatAttachmentOriginalUrl(attachment)) : null;
  const missing = video ? null : <MaterialCommunityIcons name="image-outline" size={20} color="#fff" />;
  const originalFallback = original && original !== primary && original !== preview
    ? <ChatAuthenticatedImage uri={original} style={styles.image} accessible={false} errorFallback={missing} />
    : missing;
  return <>
    {primary ? <ChatAuthenticatedImage uri={primary} style={styles.image} accessible={false}
      errorFallback={preview && preview !== primary
        ? <ChatAuthenticatedImage uri={preview} style={styles.image} accessible={false} errorFallback={originalFallback} />
        : originalFallback} /> : missing}
    {video ? <MaterialCommunityIcons style={styles.thumbIcon} name="play-circle" size={22} color="#fff" /> : null}
  </>;
}

// Stable media keys keep the decoded preview alive when a neighbour becomes active.
function MediaSlotContent({ item, active, onLoad, reduceMotion }: {
  item: ChatMediaItem; active: boolean; onLoad: (event: ChatImageLoadEvent) => void; reduceMotion: boolean;
}) {
  const video = isVideoChatAttachment(item.attachment);
  const localPhoto = pendingPhoto(item);
  const previewUrl = resolveMediaUri(localPhoto || pickChatAttachmentPreviewUrl(item.attachment));
  const originalUrl = resolveMediaUri(localPhoto || pickChatAttachmentOriginalUrl(item.attachment));
  const originalOpacity = useRef(new Animated.Value(0)).current;
  const [originalAttempt, setOriginalAttempt] = useState(0);
  const dimensions = useRef<ChatImageLoadEvent | null>(null);
  const latest = useRef({ active, onLoad });
  latest.current = { active, onLoad };
  useLayoutEffect(() => {
    originalOpacity.stopAnimation();
    originalOpacity.setValue(0);
    if (active && dimensions.current) latest.current.onLoad(dimensions.current);
    return () => originalOpacity.stopAnimation();
  }, [active, originalOpacity]);
  const loaded = (event: ChatImageLoadEvent) => {
    dimensions.current = event;
    if (latest.current.active) latest.current.onLoad(event);
  };
  if (video && active) return <View style={styles.videoHitbox}><ChatVideoPlayer attachment={item.attachment} /></View>;
  if (!previewUrl) return <Text style={styles.placeholder}>{video ? 'Видео' : item.attachment.file_name || 'Вложение'}</Text>;
  return <View style={styles.imageHitbox} pointerEvents="box-none">
    <ChatAuthenticatedImage uri={previewUrl} style={styles.image} resizeMode="contain" accessible={false}
      onLoad={loaded} onRetry={() => setOriginalAttempt(attempt => attempt + 1)} />
    {active && !video && originalUrl && originalUrl !== previewUrl ? (
      <Animated.View key={originalAttempt} pointerEvents="box-none" style={[styles.progressiveOriginal, { opacity: originalOpacity }]}>
        <ChatAuthenticatedImage uri={originalUrl} style={styles.image} resizeMode="contain" accessible={false}
          loadingFallback={null} errorFallback={null} onLoad={(event) => {
            if (!latest.current.active) return;
            loaded(event);
            if (reduceMotion) originalOpacity.setValue(1);
            else Animated.timing(originalOpacity, { toValue: 1, duration: 160, useNativeDriver: true }).start();
          }} />
      </Animated.View>
    ) : null}
  </View>;
}

function Action({ icon, label, onPress }: { icon: ComponentProps<typeof MaterialCommunityIcons>['name']; label: string; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.action, pressed && styles.pressed]}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <MaterialCommunityIcons name={icon} size={23} color="#fff" />
      <Text style={styles.actionText}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: 'transparent' },
  backdrop: { ...StyleSheet.absoluteFill, backgroundColor: '#000' },
  topBar: {
    zIndex: 4,
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: 4,
    backgroundColor: 'rgba(0,0,0,0.28)',
  },
  iconButton: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  zoomTag: { position: 'absolute', alignSelf: 'center', color: '#fff', backgroundColor: '#000a', paddingVertical: 5, paddingHorizontal: 12, borderRadius: 16 },
  strip: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, paddingVertical: 10 },
  thumb: { width: 46, height: 46, alignItems: 'center', justifyContent: 'center', backgroundColor: '#223346', borderRadius: 9, overflow: 'hidden' },
  currentThumb: { borderColor: '#75c2fc', borderWidth: 3 },
  thumbIcon: { position: 'absolute', backgroundColor: '#0007', borderRadius: 12 },
  meta: { flex: 1, minWidth: 0, marginLeft: 6 },
  sender: { color: '#fff', fontSize: 16, fontWeight: '700' },
  time: { color: 'rgba(255,255,255,0.72)', fontSize: 12, marginTop: 2 },
  stage: { flex: 1, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
  currentSlot: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  imageHitbox: { width: '100%', height: '100%' },
  videoHitbox: { width: '100%', height: '100%' },
  image: { width: '100%', height: '100%' },
  progressiveOriginal: { ...StyleSheet.absoluteFill },
  placeholder: { color: '#fff', fontSize: 18, fontWeight: '700' },
  actions: {
    zIndex: 4,
    minHeight: 56,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-around',
    paddingHorizontal: 8,
    backgroundColor: 'rgba(0,0,0,0.28)',
  },
  hiddenChrome: { opacity: 0 },
  action: { minHeight: 56, flexBasis: '25%', flexGrow: 1, flexShrink: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 8, gap: 4 },
  actionText: { color: '#fff', fontSize: 12, textAlign: 'center' },
  pressed: { opacity: 0.7 },
});
