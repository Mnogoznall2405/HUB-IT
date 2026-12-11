import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, IconButton, Stack, Tooltip, Typography } from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import AddIcon from '@mui/icons-material/Add';
import RemoveIcon from '@mui/icons-material/Remove';
import RestartAltIcon from '@mui/icons-material/RestartAlt';
import { buildOfficeUiTokens } from '../../theme/officeUiTokens';

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const getPointerMapRatios = (container, view, clientX, clientY) => {
  if (!container || !view?.baseSize.width || !view?.baseSize.height) return null;
  const rect = container.getBoundingClientRect();
  const x = (clientX - rect.left - view.offset.x) / view.scale;
  const y = (clientY - rect.top - view.offset.y) / view.scale;
  return {
    xRatio: clamp(x / view.baseSize.width, 0, 1),
    yRatio: clamp(y / view.baseSize.height, 0, 1),
  };
};

function InteractiveMapCanvas({
  imageUrl,
  points,
  selectedPointId,
  focusPointId,
  pendingPoint = null,
  onPointSelect,
  onPointDrop,
  onCanvasClick,
  disabled = false,
  mobile = false,
  height = { xs: 460, md: 760, lg: 820 },
  viewportMemory = null,
}) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const containerRef = useRef(null);
  const [naturalSize, setNaturalSize] = useState({ url: '', width: 0, height: 0 });
  const [baseSize, setBaseSize] = useState({ width: 0, height: 0 });
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [draggedPoint, setDraggedPoint] = useState(null);
  const [clusterPreview, setClusterPreview] = useState(null);
  const isPointPointerDownRef = useRef(false);
  const dragRef = useRef({ startX: 0, startY: 0, offsetX: 0, offsetY: 0, moved: false });
  const pointDragRef = useRef({ active: false, pointId: null, pointerId: null, moved: false });
  const clusterPointerRef = useRef({
    active: false,
    pointerId: null,
    pointId: null,
    label: '',
    startClientX: 0,
    startClientY: 0,
    moved: false,
  });
  // A click synthesized from the end of a completed drag is part of the
  // drag gesture, never a deliberate selection — even when the drop
  // reshuffled the layout under the original touch point.
  const suppressSelectionUntilRef = useRef(0);
  const activePointersRef = useRef(new Map());
  const viewRef = useRef(null);
  const consumedFocusRequestRef = useRef(null);
  const pinchRef = useRef({
    active: false,
    startDistance: 0,
    startScale: 1,
    worldX: 0,
    worldY: 0,
  });

  const imageReady = Boolean(
    imageUrl &&
    naturalSize.url === imageUrl &&
    naturalSize.width &&
    naturalSize.height
  );
  const ratio = useMemo(() => {
    if (!imageReady) {
      return 1;
    }
    return naturalSize.height / naturalSize.width;
  }, [imageReady, naturalSize.height, naturalSize.width]);

  // Группировка точек, находящихся близко друг к другу
  const CLUSTER_THRESHOLD = 0.015; // порог срабатывания (примерно 1.5% размера карты)
  const clusteredPoints = useMemo(() => {
    if (!points || !points.length) return [];

    const clusters = [];

    points.forEach((p) => {
      const isIndividuallyDragged = draggedPoint && draggedPoint.id === p.id;
      const isDraggingCluster = draggedPoint && draggedPoint.clusterId && draggedPoint.ids?.includes(p.id);
      const isBeingDragged = isIndividuallyDragged || isDraggingCluster;

      let x = Number(p.x_ratio || 0);
      let y = Number(p.y_ratio || 0);

      if (isIndividuallyDragged || isDraggingCluster) {
        x = draggedPoint.xRatio;
        y = draggedPoint.yRatio;
      }

      const pWithCoords = { ...p, displayXRatio: x, displayYRatio: y, isBeingDragged };

      let foundCluster = false;
      if (!isIndividuallyDragged) {
        for (let i = 0; i < clusters.length; i++) {
          const c = clusters[i];
          if (c.points.some(cp => cp.isBeingDragged && !draggedPoint?.clusterId)) continue;

          const dx = c.centerX - x;
          const dy = c.centerY - y;
          const dist = Math.sqrt(dx * dx + dy * dy);
          if (dist < CLUSTER_THRESHOLD) {
            c.points.push(pWithCoords);
            c.centerX = c.points.reduce((sum, curr) => sum + curr.displayXRatio, 0) / c.points.length;
            c.centerY = c.points.reduce((sum, curr) => sum + curr.displayYRatio, 0) / c.points.length;
            foundCluster = true;
            break;
          }
        }
      }

      if (!foundCluster) {
        clusters.push({
          id: `cluster_${p.id}`,
          points: [pWithCoords],
          centerX: x,
          centerY: y
        });
      }
    });

    return clusters;
  }, [points, draggedPoint]);

  const recalcBaseSize = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const width = container.clientWidth;
    if (!width) return;
    setBaseSize({
      width,
      height: Math.max(1, Math.round(width * ratio)),
      url: imageReady ? imageUrl : '',
    });
  }, [imageReady, imageUrl, ratio]);

  useEffect(() => {
    recalcBaseSize();
  }, [recalcBaseSize]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const resizeObserver = new ResizeObserver(() => recalcBaseSize());
    resizeObserver.observe(container);
    return () => resizeObserver.disconnect();
  }, [recalcBaseSize]);

  useEffect(() => {
    // Warm return to the same image revision: restore the remembered viewport
    // instead of snapping back to the default fit. The blob URL is unique per
    // revision, so a changed image never inherits stale pan/zoom.
    const memoryEntry = viewportMemory?.current;
    if (imageUrl && memoryEntry && memoryEntry.url === imageUrl) {
      setScale(memoryEntry.scale || 1);
      setOffset(memoryEntry.offset || { x: 0, y: 0 });
      if (memoryEntry.focusKey) {
        consumedFocusRequestRef.current = memoryEntry.focusKey;
      }
    } else {
      setScale(1);
      setOffset({ x: 0, y: 0 });
    }
    setNaturalSize({ url: '', width: 0, height: 0 });
    activePointersRef.current.clear();
    pinchRef.current.active = false;
    // viewportMemory is a stable page-owned ref — not a reactive input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imageUrl]);

  // Persist pan/zoom for a warm return to the same revision. Writes go to the
  // page-owned ref only (in cleanup, reading the latest view through refs), so
  // panning never triggers a page-level render.
  useEffect(() => {
    if (!viewportMemory || !imageUrl) return undefined;
    return () => {
      const view = viewRef.current;
      viewportMemory.current = {
        url: imageUrl,
        scale: view?.scale ?? 1,
        offset: view?.offset ? { ...view.offset } : { x: 0, y: 0 },
        focusKey: consumedFocusRequestRef.current || null,
      };
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewportMemory, imageUrl]);

  viewRef.current = { offset, scale, baseSize };

  // Pan clamp: keep at least PAN_MARGIN px of the map inside the viewport
  // on each axis so the map cannot be dragged fully off-screen (FE-0151).
  const PAN_MARGIN = 80;
  const clampOffset = useCallback((x, y, s = scale) => {
    const container = containerRef.current;
    if (!container || !baseSize.width || !baseSize.height) return { x, y };
    const contentW = baseSize.width * s;
    const contentH = baseSize.height * s;
    return {
      x: clamp(x, PAN_MARGIN - contentW, container.clientWidth - PAN_MARGIN),
      y: clamp(y, PAN_MARGIN - contentH, container.clientHeight - PAN_MARGIN),
    };
  }, [baseSize.height, baseSize.width, scale]);

  const centerOnPoint = useCallback(
    (pointId) => {
      if (!pointId) return false;
      const point = (points || []).find((item) => Number(item.id) === Number(pointId));
      const container = containerRef.current;
      if (!point || !container || !imageReady || baseSize.url !== imageUrl || !baseSize.width || !baseSize.height) return false;
      const targetX = Number(point.x_ratio || 0) * baseSize.width;
      const targetY = Number(point.y_ratio || 0) * baseSize.height;
      const cx = container.clientWidth / 2;
      const cy = container.clientHeight / 2;
      // External focus navigation must answer "where is it physically" — at
      // the default fit scale the whole plan is tiny and the target pin is
      // indistinguishable, so zoom to a label-readable scale first.
      const effectiveScale = Math.max(scale, mobile ? 1.4 : 1.6);
      if (effectiveScale !== scale) setScale(effectiveScale);
      setOffset(clampOffset(cx - targetX * effectiveScale, cy - targetY * effectiveScale, effectiveScale));
      return true;
    },
    [baseSize.height, baseSize.url, baseSize.width, clampOffset, imageReady, imageUrl, mobile, points, scale]
  );

  const focusPointValue = typeof focusPointId === 'object' && focusPointId !== null
    ? focusPointId.id
    : focusPointId;
  const focusRequestKey = typeof focusPointId === 'object' && focusPointId !== null
    ? `${focusPointId.id}:${focusPointId.nonce || focusPointId.id}`
    : focusPointId ? `legacy:${focusPointId}` : null;

  useEffect(() => {
    if (!focusPointValue || !focusRequestKey) return;
    if (consumedFocusRequestRef.current === focusRequestKey) return;
    if (centerOnPoint(focusPointValue)) {
      consumedFocusRequestRef.current = focusRequestKey;
    }
  }, [centerOnPoint, focusPointValue, focusRequestKey]);

  const zoomBy = useCallback((delta, origin = null) => {
    const container = containerRef.current;
    if (!container) return;
    const nextScale = clamp(scale + delta, 0.6, 3);
    if (nextScale === scale) return;

    if (!origin) {
      setScale(nextScale);
      return;
    }

    const rect = container.getBoundingClientRect();
    const ox = origin.x - rect.left;
    const oy = origin.y - rect.top;
    setOffset((prev) => {
      const worldX = (ox - prev.x) / scale;
      const worldY = (oy - prev.y) / scale;
      return clampOffset(ox - worldX * nextScale, oy - worldY * nextScale, nextScale);
    });
    setScale(nextScale);
  }, [clampOffset, scale]);

  const handleWheel = useCallback((event) => {
    event.preventDefault();
    event.stopPropagation();
    const delta = event.deltaY < 0 ? 0.1 : -0.1;
    zoomBy(delta, { x: event.clientX, y: event.clientY });
  }, [zoomBy]);

  useEffect(() => {
    const globalWheelHandler = (event) => {
      const container = containerRef.current;
      if (!container) return;
      const targetNode = event.target;
      if (!(targetNode instanceof Node)) return;
      if (!container.contains(targetNode)) return;
      handleWheel(event);
    };
    window.addEventListener('wheel', globalWheelHandler, { passive: false, capture: true });
    return () => window.removeEventListener('wheel', globalWheelHandler, true);
  }, [handleWheel]);

  const handlePointerDown = (event) => {
    if (disabled) return;
    // The marker flag can go stale: marker pointerup/cancel may never reach
    // us (disabled press sets it without activating pointDragRef, or the
    // browser drops capture). Only trust it while a point drag is live.
    if (isPointPointerDownRef.current && !pointDragRef.current.active) {
      isPointPointerDownRef.current = false;
    }
    if (event.target?.closest?.('[data-map-point="1"]') || isPointPointerDownRef.current) {
      return;
    }
    activePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    const pointers = Array.from(activePointersRef.current.values());
    if (pointers.length >= 2) {
      const [p1, p2] = pointers;
      const mid = midpoint(p1, p2);
      const startDist = distance(p1, p2);
      pinchRef.current = {
        active: true,
        startDistance: Math.max(1, startDist),
        startScale: scale,
        worldX: (mid.x - (containerRef.current?.getBoundingClientRect().left || 0) - offset.x) / scale,
        worldY: (mid.y - (containerRef.current?.getBoundingClientRect().top || 0) - offset.y) / scale,
      };
      setIsDragging(false);
      dragRef.current.moved = true;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      return;
    }

    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      offsetX: offset.x,
      offsetY: offset.y,
      moved: false,
    };
    setIsDragging(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = (event) => {
    if (activePointersRef.current.has(event.pointerId)) {
      activePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }

    if (pinchRef.current.active) {
      const pointers = Array.from(activePointersRef.current.values());
      if (pointers.length >= 2) {
        const [p1, p2] = pointers;
        const mid = midpoint(p1, p2);
        const currentDistance = Math.max(1, distance(p1, p2));
        const nextScale = clamp(
          pinchRef.current.startScale * (currentDistance / pinchRef.current.startDistance),
          0.6,
          3
        );
        const rect = containerRef.current?.getBoundingClientRect();
        const ox = mid.x - (rect?.left || 0);
        const oy = mid.y - (rect?.top || 0);
        setOffset(clampOffset(
          ox - pinchRef.current.worldX * nextScale,
          oy - pinchRef.current.worldY * nextScale,
          nextScale,
        ));
        setScale(nextScale);
        dragRef.current.moved = true;
      }
      return;
    }

    if (!isDragging) return;
    const dx = event.clientX - dragRef.current.startX;
    const dy = event.clientY - dragRef.current.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      dragRef.current.moved = true;
    }
    setOffset(clampOffset(
      dragRef.current.offsetX + dx,
      dragRef.current.offsetY + dy,
    ));
  };

  const handlePointerUp = (event) => {
    activePointersRef.current.delete(event.pointerId);

    if (pinchRef.current.active) {
      const remainingPointers = Array.from(activePointersRef.current.values());
      if (remainingPointers.length < 2) {
        pinchRef.current.active = false;
      }
      if (remainingPointers.length === 1) {
        const [p] = remainingPointers;
        dragRef.current = {
          startX: p.x,
          startY: p.y,
          offsetX: offset.x,
          offsetY: offset.y,
          moved: true,
        };
        setIsDragging(true);
      } else {
        setIsDragging(false);
      }
    } else {
      setIsDragging(false);
    }

    if (activePointersRef.current.size === 0) {
      isPointPointerDownRef.current = false;
    }
  };

  const handleCanvasClick = (event) => {
    if (!onCanvasClick || disabled) return;
    if (dragRef.current.moved) {
      dragRef.current.moved = false;
      return;
    }
    const target = event.target;
    if (target.closest('[data-map-point="1"]')) {
      return;
    }
    const container = containerRef.current;
    if (!container || !baseSize.width || !baseSize.height) return;

    const rect = container.getBoundingClientRect();
    const x = (event.clientX - rect.left - offset.x) / scale;
    const y = (event.clientY - rect.top - offset.y) / scale;
    if (x < 0 || y < 0 || x > baseSize.width || y > baseSize.height) return;
    onCanvasClick({ xRatio: x / baseSize.width, yRatio: y / baseSize.height });
  };

  const buildPointTooltip = useCallback((point) => {
    const socket = String(point?.patch_panel_port || '').trim();
    const port = String(point?.port_name || '').trim();
    const device = String(point?.device_code || '').trim();
    const ip = String(point?.endpoint_ip_raw || '').trim();
    const fio = String(point?.fio || '').trim();
    const label = String(point?.label || '').trim();
    const lines = [];
    if (socket) lines.push(`🔌 Розетка: ${socket}`);
    if (port && device) lines.push(`📡 ${device} · ${port}`);
    else if (port) lines.push(`📡 PORT: ${port}`);
    else if (device) lines.push(`📡 ${device}`);
    if (ip) lines.push(`🌐 ${ip}`);
    if (fio) lines.push(`👤 ${fio}`);
    if (label) lines.push(label);
    return lines.length > 0 ? lines.join('\n') : `Точка #${point?.id || ''}`;
  }, []);

  const getPointLabel = useCallback((point) => {
    const socket = String(point?.patch_panel_port || '').trim();
    if (socket) return socket;
    const port = String(point?.port_name || '').trim();
    if (port) return port;
    return String(point?.label || '').trim() || '';
  }, []);

  /* ─── Pin SVG marker ─── */
  const PinMarker = useCallback(({ color = '#1976d2', size = 28, selected = false, focused = false }) => (
    <svg
      width={size}
      height={Math.round(size * 1.35)}
      viewBox="0 0 24 33"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      style={{ display: 'block', filter: 'drop-shadow(0 2px 4px rgba(0,0,0,0.35))' }}
    >
      <defs>
        <linearGradient id={`pin-grad-${color.replace('#', '')}`} x1="12" y1="0" x2="12" y2="28" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={color} stopOpacity="1" />
          <stop offset="100%" stopColor={color} stopOpacity="0.7" />
        </linearGradient>
      </defs>
      <path
        d="M12 0C5.373 0 0 5.373 0 12c0 8.25 10.5 19.5 11.25 20.25.375.375 1.125.375 1.5 0C13.5 31.5 24 20.25 24 12c0-6.627-5.373-12-12-12z"
        fill={`url(#pin-grad-${color.replace('#', '')})`}
        stroke={selected ? '#102a43' : 'white'}
        strokeWidth={selected ? 3 : 1.5}
      />
      {selected && (
        <circle cx="12" cy="12" r="9.2" fill="none" stroke="#102a43" strokeWidth="2.2" opacity="0.9" />
      )}
      <circle cx="12" cy="12" r="5" fill="white" fillOpacity="0.9" />
      {(selected || focused) && (
        <circle cx="12" cy="12" r="5" fill="none" stroke="white" strokeWidth="1.5" opacity="0.6">
          <animate attributeName="r" values="5;9;5" dur="1.5s" repeatCount="indefinite" />
          <animate attributeName="opacity" values="0.6;0;0.6" dur="1.5s" repeatCount="indefinite" />
        </circle>
      )}
    </svg>
  ), []);

  // Memoized marker layer: pan/zoom writes offset/scale state on every
  // pointermove — keep the marker subtree stable across renders (FE-0031).
  const markersLayer = useMemo(
    () => clusteredPoints.map((cluster) => {
              if (cluster.points.length === 1) {
                const point = cluster.points[0];
                const pointId = Number(point.id || 0);
                const isSelected = pointId === Number(selectedPointId);
                const isFocused = pointId === Number(focusPointValue);
                const isBeingDragged = point.isBeingDragged;
                const displayXRatio = point.displayXRatio;
                const displayYRatio = point.displayYRatio;

                // 1. Уменьшаем размеры маркеров
                // Mobile pins stay small enough for dense floor plans but
                // remain visible and reachable: 44 CSS px minimum hit area.
                const pinSize = mobile ? (isSelected ? 18 : 12) : (isSelected ? 24 : 16);

                // 2. Логика цвета
                const isSocket = !!point.patch_panel_port;
                const isConnected = !!(point.port_name || point.device_code);
                const isEmptySocket = isSocket && !isConnected;

                let baseColor = '#1976d2';
                if (isEmptySocket) baseColor = '#757575';

                const pinColor = point.color || (isSelected ? '#ed6c02' : baseColor);
                const label = getPointLabel(point);
                return (
                  <Box key={cluster.id}>
                    <Tooltip
                      title={
                        <Typography variant="caption" component="pre" sx={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', m: 0, lineHeight: 1.5, fontSize: '0.78rem' }}>
                          {buildPointTooltip(point)}
                        </Typography>
                      }
                      arrow
                      placement="top"
                      enterDelay={200}
                      leaveDelay={100}
                    >
                      <Box
                        data-map-point="1"
                        role="button"
                        tabIndex={0}
                        aria-label={`Точка ${point.patch_panel_port || point.device_code || point.port_name || pointId}`}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            onPointSelect?.(point);
                          }
                        }}
                        onPointerDown={(event) => {
                          isPointPointerDownRef.current = true;
                          if (disabled) return;
                          event.stopPropagation();
                          pointDragRef.current = {
                            active: true,
                            pointId: pointId,
                            pointerId: event.pointerId,
                            startClientX: event.clientX,
                            startClientY: event.clientY,
                            moved: false,
                          };
                          event.currentTarget.setPointerCapture(event.pointerId);
                        }}
                        onPointerMove={(event) => {
                          if (!pointDragRef.current.active || pointDragRef.current.pointerId !== event.pointerId) return;
                          const deltaX = event.clientX - Number(pointDragRef.current.startClientX || event.clientX);
                          const deltaY = event.clientY - Number(pointDragRef.current.startClientY || event.clientY);
                          if (!pointDragRef.current.moved && Math.hypot(deltaX, deltaY) < 4) return;
                          pointDragRef.current.moved = true;
                          if (!onPointDrop) return;
                          const container = containerRef.current;
                          const view = viewRef.current;
                          if (!container || !view?.baseSize.width || !view?.baseSize.height) return;
                          const rect = container.getBoundingClientRect();
                          const x = (event.clientX - rect.left - view.offset.x) / view.scale;
                          const y = (event.clientY - rect.top - view.offset.y) / view.scale;
                          setDraggedPoint({
                            id: pointId,
                            xRatio: clamp(x / view.baseSize.width, 0, 1),
                            yRatio: clamp(y / view.baseSize.height, 0, 1)
                          });
                        }}
                        onPointerUp={(event) => {
                          if (!pointDragRef.current.active || pointDragRef.current.pointerId !== event.pointerId) return;
                          event.stopPropagation();
                          isPointPointerDownRef.current = false;
                          pointDragRef.current.active = false;
                          if (event.currentTarget.releasePointerCapture) {
                            try { event.currentTarget.releasePointerCapture(event.pointerId); } catch (e) { }
                          }

                          if (pointDragRef.current.moved && draggedPoint && onPointDrop) {
                            suppressSelectionUntilRef.current = performance.now() + 400;
                            onPointDrop(pointId, draggedPoint.xRatio, draggedPoint.yRatio);
                          }
                          setDraggedPoint(null);
                          pointDragRef.current.active = false;
                        }}
                        onPointerCancel={() => {
                          isPointPointerDownRef.current = false;
                          pointDragRef.current.active = false;
                          setDraggedPoint(null);
                        }}
                        onClick={(event) => {
                          event.stopPropagation();
                          const suppressed = event.detail !== 0 && performance.now() < suppressSelectionUntilRef.current;
                          if (!pointDragRef.current.moved && !suppressed) {
                            onPointSelect?.(point);
                          }
                          pointDragRef.current.moved = false;
                          isPointPointerDownRef.current = false;
                        }}
                        sx={{
                          position: 'absolute',
                          left: `${displayXRatio * 100}%`,
                          top: `${displayYRatio * 100}%`,
                          transform: 'translate(-50%, -100%)',
                          zIndex: isSelected ? 5 : isFocused ? 4 : 3,
                          cursor: isBeingDragged ? 'grabbing' : 'pointer',
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          justifyContent: 'flex-end',
                          ...(mobile ? { minWidth: 44, minHeight: 44 } : {}),
                          transition: isBeingDragged ? 'none' : 'transform 0.15s ease',
                          '&:hover': { transform: isBeingDragged ? 'translate(-50%, -100%)' : 'translate(-50%, -100%) scale(1.15)', zIndex: 6 },
                        }}
                      >
                        <PinMarker color={pinColor} size={pinSize} selected={isSelected} focused={isFocused} />
                        {label && (!mobile || isSelected) && (
                          <Typography
                            variant="caption"
                            sx={{
                              mt: '-2px',
                              px: 0.5,
                              py: 0,
                              fontSize: isSelected ? '0.65rem' : '0.58rem',
                              fontWeight: 700,
                              bgcolor: ui.isDark ? 'rgba(23,26,31,0.88)' : 'rgba(255,255,255,0.94)',
                              color: theme.palette.text.primary,
                              border: '1px solid',
                              borderColor: ui.borderSoft,
                              borderRadius: 0.5,
                              lineHeight: 1.3,
                              whiteSpace: 'nowrap',
                              pointerEvents: 'none',
                            }}
                          >
                            {label}
                          </Typography>
                        )}
                      </Box>
                    </Tooltip>
                  </Box>
                );
              } else {
                // Если это кластер из нескольких точек
                const isSelected = cluster.points.some(p => Number(p.id) === Number(selectedPointId));
                const isFocused = cluster.points.some(p => Number(p.id) === Number(focusPointValue));
                // Текст кластера: разбиваем на массив строк для вывода в столбик
                const clusterTextLines = cluster.points
                  .map(p => p.patch_panel_port ? p.patch_panel_port : (p.device_code || String(p.id)));

                // Удаляем логику фона-градиента, фон будет белой плашкой с рамкой
                const getPointColor = (p) => {
                  const pointId = Number(p.id || 0);
                  if (pointId === Number(selectedPointId)) return '#ed6c02'; // orange (selected)

                  const isSocket = !!p.patch_panel_port;
                  const isConnected = !!(p.port_name || p.device_code);
                  return (isSocket && !isConnected) ? '#757575' : '#1976d2'; // grey for empty, blue for connected
                };

                // Генерируем Tooltip для всех точек в кластере
                const clusterTooltip = cluster.points.map(p => buildPointTooltip(p)).join('\n\n---\n\n');

                return (
                  <Box key={cluster.id}>
                    <Tooltip
                      title={
                        <Typography variant="caption" component="pre" sx={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', m: 0, lineHeight: 1.5, fontSize: '0.78rem' }}>
                          {clusterTooltip}
                        </Typography>
                      }
                      arrow
                      placement="top"
                      enterDelay={200}
                      leaveDelay={100}
                    >
                      <Box
                        role="group"
                        data-map-point="1"
                        aria-label={`Кластер: ${cluster.points.length} точек`}
                        onPointerDown={(event) => {
                          if (event.button !== 0 || event.isPrimary === false) return;
                          if (clusterPointerRef.current.active && clusterPointerRef.current.pointId != null) return;
                          isPointPointerDownRef.current = true;
                          if (disabled) return;
                          event.stopPropagation();
                          const row = event.target.closest('[data-cluster-point-id]');
                          const pointId = !disabled && onPointDrop && row ? Number(row.dataset.clusterPointId) : null;
                          const editable = pointId !== null && Number.isFinite(pointId);
                          clusterPointerRef.current = {
                            active: true,
                            pointerId: event.pointerId,
                            pointId: editable ? pointId : null,
                            label: editable ? String(row.textContent || '').trim() : '',
                            startClientX: event.clientX,
                            startClientY: event.clientY,
                            moved: false,
                          };
                          if (editable) {
                            try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch (e) { }
                          }
                        }}
                        onPointerMove={(event) => {
                          const gesture = clusterPointerRef.current;
                          if (!gesture.active || gesture.pointerId !== event.pointerId) return;
                          const deltaX = event.clientX - gesture.startClientX;
                          const deltaY = event.clientY - gesture.startClientY;
                          if (!gesture.moved && Math.hypot(deltaX, deltaY) < 4) return;
                          gesture.moved = true;
                          const editable = !disabled && onPointDrop && gesture.pointId !== null && Number.isFinite(gesture.pointId);
                          if (!editable) return;
                          const ratios = getPointerMapRatios(containerRef.current, viewRef.current, event.clientX, event.clientY);
                          if (!ratios) return;
                          setClusterPreview({
                            label: gesture.label,
                            xRatio: ratios.xRatio,
                            yRatio: ratios.yRatio,
                          });
                        }}
                        onPointerUp={(event) => {
                          const gesture = clusterPointerRef.current;
                          if (!gesture.active || gesture.pointerId !== event.pointerId) return;
                          const moved = gesture.moved;
                          const pointId = gesture.pointId;
                          const editable = !disabled && onPointDrop && pointId !== null && Number.isFinite(pointId);
                          const ratios = moved && editable
                            ? getPointerMapRatios(containerRef.current, viewRef.current, event.clientX, event.clientY)
                            : null;
                          clusterPointerRef.current = { ...gesture, active: false, moved };
                          isPointPointerDownRef.current = false;
                          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                            event.currentTarget.releasePointerCapture(event.pointerId);
                          }
                          setClusterPreview(null);
                          if (ratios) {
                            suppressSelectionUntilRef.current = performance.now() + 400;
                            onPointDrop(pointId, ratios.xRatio, ratios.yRatio);
                          }
                        }}
                        onPointerCancel={(event) => {
                          if (clusterPointerRef.current.pointerId !== event.pointerId) return;
                          clusterPointerRef.current = { ...clusterPointerRef.current, active: false, moved: false };
                          isPointPointerDownRef.current = false;
                          setClusterPreview(null);
                        }}
                        onLostPointerCapture={(event) => {
                          if (clusterPointerRef.current.pointerId !== event.pointerId) return;
                          if (clusterPointerRef.current.active) {
                            clusterPointerRef.current = { ...clusterPointerRef.current, active: false, moved: false };
                            isPointPointerDownRef.current = false;
                          }
                          setClusterPreview(null);
                        }}
                        onClick={(event) => {
                          event.stopPropagation();
                          isPointPointerDownRef.current = false;
                          const gesture = clusterPointerRef.current;
                          const row = event.target?.closest?.('[data-cluster-point-id]');
                          const hitPointId = row
                            ? Number(row.dataset.clusterPointId)
                            : (gesture.pointId ?? null);
                          // Pointer capture retargets the click to the wrapper, so a real
                          // drag ending here must stay silent — but a keyboard activation
                          // (detail 0) is always a deliberate selection.
                          const suppressAfterDrag = event.detail !== 0
                            && (Boolean(gesture.moved) || performance.now() < suppressSelectionUntilRef.current);
                          gesture.moved = false;
                          gesture.pointId = null;
                          if (suppressAfterDrag) return;
                          if (!Number.isFinite(hitPointId)) return;
                          const hitPoint = cluster.points.find((point) => Number(point.id) === Number(hitPointId));
                          if (hitPoint) {
                            onPointSelect?.(hitPoint);
                          }
                        }}
                        sx={{
                          position: 'absolute',
                          left: `${cluster.centerX * 100}%`,
                          top: `${cluster.centerY * 100}%`,
                          transform: 'translate(-50%, -50%)', // Центруем кружок
                          zIndex: isSelected ? 5 : isFocused ? 4 : 3,
                          cursor: 'pointer',
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          justifyContent: 'center',
                          minWidth: mobile ? 8 : 28,
                          height: 'auto',
                          padding: mobile ? '0px 1px' : '3px 6px',
                          borderRadius: mobile ? '2px' : '8px',
                          bgcolor: '#fff',
                          color: '#1f2328',
                          fontWeight: 'bold',
                          fontSize: mobile ? '0.55rem' : '0.68rem',
                          lineHeight: 1.15,
                          boxShadow: ui.shellShadow,
                          border: '1px solid',
                          borderColor: (isSelected || isFocused)
                            ? alpha(theme.palette.warning.main, ui.isDark ? 0.56 : 0.34)
                            : alpha('#1f2328', ui.isDark ? 0.18 : 0.14),
                          transition: 'transform 0.15s ease',
                          '&:hover': { transform: 'translate(-50%, -50%) scale(1.15)', zIndex: 6 },
                          ...((isSelected || isFocused) && {
                            animation: 'pulse 1.5s infinite',
                            '@keyframes pulse': {
                              '0%': { boxShadow: `0 0 0 0 ${alpha(theme.palette.warning.main, 0.52)}` },
                              '70%': { boxShadow: `0 0 0 10px ${alpha(theme.palette.warning.main, 0)}` },
                              '100%': { boxShadow: `0 0 0 0 ${alpha(theme.palette.warning.main, 0)}` },
                            }
                          })
                        }}
                      >
                        {cluster.points.map((p, idx) => {
                          const text = p.patch_panel_port ? p.patch_panel_port : (p.device_code || String(p.id));
                          const editable = Boolean(!disabled && onPointDrop);
                          return (
                            <Box
                              key={p.id ?? idx}
                              component="button"
                              type="button"
                              data-cluster-point-id={p.id}
                              aria-label={`Точка ${text}`}
                              sx={{
                                appearance: 'none',
                                border: 'none',
                                bgcolor: 'transparent',
                                fontFamily: 'inherit',
                                fontSize: 'inherit',
                                fontWeight: 'inherit',
                                lineHeight: 'inherit',
                                m: 0,
                                padding: 0,
                                whiteSpace: 'nowrap',
                                color: getPointColor(p),
                                cursor: editable ? 'grab' : 'pointer',
                                '&:focus-visible': {
                                  outline: '2px solid',
                                  outlineColor: 'primary.main',
                                  outlineOffset: 1,
                                  borderRadius: '2px',
                                },
                                ...(mobile && {
                                  minWidth: 44,
                                  minHeight: 44,
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  fontSize: '0.75rem',
                                  px: 0.75,
                                }),
                              }}
                            >
                              {text}
                            </Box>
                          );
                        })}
                      </Box>
                    </Tooltip>
                  </Box>
                );
              }
            }),
    [clusteredPoints, selectedPointId, focusPointValue, draggedPoint, mobile, disabled, onPointDrop, onPointSelect, buildPointTooltip, getPointLabel, PinMarker, ui, theme],
  );

  return (
    <Box sx={{ position: 'relative' }}>
      {/* ─── Zoom controls ─── */}
      <Stack
        direction="row"
        spacing={0.5}
        sx={{
          position: 'absolute',
          right: 8,
          top: 8,
          zIndex: 3,
          bgcolor: ui.isDark ? 'rgba(23,26,31,0.82)' : 'rgba(255,255,255,0.88)',
          border: '1px solid',
          borderColor: ui.borderSoft,
          borderRadius: 2,
          p: 0.3,
          backdropFilter: 'blur(6px)',
        }}
      >
        <Tooltip title="Увеличить">
          <IconButton
            size="small"
            sx={{ color: ui.iconPrimary }}
            onClick={() => {
              const rect = containerRef.current?.getBoundingClientRect();
              zoomBy(0.1, rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null);
            }}
          >
            <AddIcon fontSize="small" />
          </IconButton>
        </Tooltip>
        <Tooltip title="Уменьшить">
          <IconButton
            size="small"
            sx={{ color: ui.iconPrimary }}
            onClick={() => {
              const rect = containerRef.current?.getBoundingClientRect();
              zoomBy(-0.1, rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null);
            }}
          >
            <RemoveIcon fontSize="small" />
          </IconButton>
        </Tooltip>
        <Tooltip title="Сбросить">
          <IconButton
            size="small"
            sx={{ color: ui.iconPrimary }}
            onClick={() => {
              setScale(1);
              setOffset({ x: 0, y: 0 });
            }}
          >
            <RestartAltIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      </Stack>

      <Box
        ref={containerRef}
        data-network-map-canvas="1"
        onPointerDownCapture={(event) => {
          if (event.isPrimary) suppressSelectionUntilRef.current = 0;
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={handlePointerUp}
        onClick={handleCanvasClick}
        sx={{
          width: '100%',
          minHeight: mobile ? 0 : 420,
          height,
          overflow: 'hidden',
          borderRadius: mobile ? 0 : 2,
          border: mobile ? 'none' : '1px solid',
          borderColor: ui.borderSoft,
          position: 'relative',
          bgcolor: ui.panelBg,
          cursor: isDragging ? 'grabbing' : 'grab',
          userSelect: 'none',
          touchAction: 'none',
          overscrollBehavior: 'contain',
        }}
      >
        {imageUrl ? (
          <Box
            sx={{
              position: 'absolute',
              left: 0,
              top: 0,
              width: `${baseSize.width}px`,
              height: `${baseSize.height}px`,
              transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
              transformOrigin: 'top left',
              transition: 'none',
            }}
          >
            <img
              src={imageUrl}
              alt="Карта филиала"
              draggable={false}
              onLoad={(event) => {
                const target = event.currentTarget;
                setNaturalSize({ url: imageUrl, width: target.naturalWidth, height: target.naturalHeight });
              }}
              style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block', pointerEvents: 'none' }}
            />

            {markersLayer}
            {clusterPreview && (
              <Box
                data-cluster-drag-preview="1"
                sx={{
                  position: 'absolute',
                  left: `${clusterPreview.xRatio * 100}%`,
                  top: `${clusterPreview.yRatio * 100}%`,
                  transform: 'translate(-50%, -50%)',
                  zIndex: 8,
                  pointerEvents: 'none',
                  px: mobile ? 0.5 : 0.75,
                  py: mobile ? 0.15 : 0.25,
                  borderRadius: 0.75,
                  bgcolor: ui.isDark ? 'rgba(23,26,31,0.94)' : 'rgba(255,255,255,0.96)',
                  color: theme.palette.text.primary,
                  border: '1px solid',
                  borderColor: ui.borderSoft,
                  boxShadow: ui.shellShadow,
                  fontSize: mobile ? '0.56rem' : '0.72rem',
                  fontWeight: 700,
                  lineHeight: 1.2,
                  whiteSpace: 'nowrap',
                }}
              >
                {clusterPreview.label}
              </Box>
            )}
            {pendingPoint && (
              <Box
                data-map-pending-point="1"
                sx={{
                  position: 'absolute',
                  left: `${Number(pendingPoint.xRatio || 0) * 100}%`,
                  top: `${Number(pendingPoint.yRatio || 0) * 100}%`,
                  transform: 'translate(-50%, -100%)',
                  zIndex: 7,
                  pointerEvents: 'none',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                }}
              >
                <PinMarker color="#ed6c02" size={mobile ? 8 : 24} selected focused={false} />
                {!mobile && (
                  <Typography
                    variant="caption"
                    sx={{
                      mt: '-2px',
                      px: 0.5,
                      fontSize: '0.62rem',
                      fontWeight: 700,
                      bgcolor: ui.isDark ? 'rgba(23,26,31,0.88)' : 'rgba(255,255,255,0.94)',
                      color: theme.palette.text.primary,
                      border: '1px solid',
                      borderColor: ui.borderSoft,
                      borderRadius: 0.5,
                      lineHeight: 1.3,
                    }}
                  >
                    Новая точка
                  </Typography>
                )}
              </Box>
            )}
          </Box>
        ) : (
          <Box sx={{ p: 2 }}>
            <Typography variant="body2" color="text.secondary">
              Выберите карту, чтобы начать работу.
            </Typography>
          </Box>
        )}
      </Box>
    </Box>
  );
}

export default InteractiveMapCanvas;
