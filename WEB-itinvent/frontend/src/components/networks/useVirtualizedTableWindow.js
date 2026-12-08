import { useCallback, useEffect, useMemo, useState } from 'react';

function buildOffsets(itemHeights) {
  const offsets = [0];
  for (const height of itemHeights) {
    offsets.push(offsets[offsets.length - 1] + Math.max(0, Number(height || 0)));
  }
  return offsets;
}

function findIndexForOffset(offsets, target) {
  if (!offsets.length) return 0;
  let low = 0;
  let high = offsets.length - 1;
  const safeTarget = Math.max(0, Number(target || 0));

  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if (offsets[mid] <= safeTarget) low = mid;
    else high = mid - 1;
  }

  return low;
}

export function useVirtualizedTableWindow({
  itemHeights,
  enabled,
  overscanPx = 320,
  viewportFallback = 720,
}) {
  // Callback-ref вместо useRef: когда контейнер перемонтируется (смена вкладки,
  // условный рендер), новый узел подхватывается явно — иначе scrollTop/viewport
  // остаются от старого узла и таблица выглядит «пустой».
  const [containerNode, setContainerNode] = useState(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [containerWidth, setContainerWidth] = useState(0);

  const containerRef = useCallback((node) => {
    setContainerNode(node);
    if (!node) {
      setScrollTop(0);
      setViewportHeight(0);
      setContainerWidth(0);
      return;
    }
    setScrollTop(node.scrollTop || 0);
    setViewportHeight(node.clientHeight || 0);
    setContainerWidth(node.clientWidth || 0);
  }, []);

  const offsets = useMemo(() => buildOffsets(itemHeights), [itemHeights]);
  const itemCount = itemHeights.length;
  const totalHeight = offsets[offsets.length - 1] || 0;

  const handleScroll = useCallback((event) => {
    if (!enabled) return;
    setScrollTop(event.currentTarget.scrollTop || 0);
  }, [enabled]);

  useEffect(() => {
    const node = containerNode;
    if (!node) return undefined;

    const updateViewport = () => {
      setViewportHeight(node.clientHeight || 0);
      setContainerWidth(node.clientWidth || 0);
      if (!enabled) return;
      setScrollTop(node.scrollTop || 0);
    };

    updateViewport();

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => updateViewport());
      observer.observe(node);
      return () => observer.disconnect();
    }

    window.addEventListener('resize', updateViewport);
    return () => window.removeEventListener('resize', updateViewport);
  }, [containerNode, enabled, itemCount]);

  // Scroll the container so the given row becomes visible. No-op when the
  // row is already fully inside the viewport, so clicks on visible rows do
  // not cause jumpy re-centering — the scroll only happens for rows selected
  // externally (unified search, deep links).
  const scrollToIndex = useCallback((index) => {
    const node = containerNode;
    if (!node || index < 0 || index >= itemCount) return;
    const itemStart = offsets[index] || 0;
    const itemEnd = offsets[index + 1] || itemStart;
    const viewH = node.clientHeight || viewportFallback;
    const current = node.scrollTop || 0;
    if (itemStart >= current && itemEnd <= current + viewH) return;
    node.scrollTop = Math.max(0, itemStart - (viewH - (itemEnd - itemStart)) / 2);
  }, [containerNode, itemCount, offsets, viewportFallback]);

  return useMemo(() => {
    if (!enabled || itemCount === 0) {
      return {
        containerRef,
        handleScroll,
        scrollToIndex,
        scrollTop,
        viewportHeight,
        containerWidth,
        startIndex: 0,
        endIndex: itemCount,
        topSpacerHeight: 0,
        bottomSpacerHeight: 0,
        totalHeight,
      };
    }

    const viewport = viewportHeight > 0 ? viewportHeight : viewportFallback;
    const lastIndex = Math.max(0, itemCount - 1);
    const startIndex = Math.min(lastIndex, findIndexForOffset(offsets, Math.max(0, scrollTop - overscanPx)));
    const endBoundary = Math.min(totalHeight, scrollTop + viewport + overscanPx);
    const endIndex = Math.min(itemCount, findIndexForOffset(offsets, endBoundary) + 1);

    return {
      containerRef,
      handleScroll,
      scrollToIndex,
      scrollTop,
      viewportHeight,
      containerWidth,
      startIndex,
      endIndex,
      topSpacerHeight: offsets[startIndex] || 0,
      bottomSpacerHeight: Math.max(0, totalHeight - (offsets[endIndex] || 0)),
      totalHeight,
    };
  }, [
    enabled,
    handleScroll,
    scrollToIndex,
    itemCount,
    offsets,
    overscanPx,
    scrollTop,
    totalHeight,
    viewportFallback,
    viewportHeight,
    containerWidth,
  ]);
}
