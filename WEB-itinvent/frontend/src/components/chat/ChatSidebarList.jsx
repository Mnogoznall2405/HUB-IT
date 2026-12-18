import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isTaskConversation } from './chatHelpers';

const WINDOW_THRESHOLD = 100;
const OVERSCAN = 5;

// Text is truncated. A timestamp, badges and the extra task line can each
// increase height. Measure one actual row per shape, including margins.
function buildLayout(items, heights) {
  const samples = new Map();
  const offsets = [0];
  const positions = new Map();
  items.forEach((item, index) => {
    const badge = Number(item.unread_count) > 0 || Number(item.unread_mention_count || item.unread_mentions) > 0;
    const hasTime = Boolean(item.last_message_at || item.updated_at);
    const shape = (isTaskConversation(item) ? 4 : 0) + (hasTime ? 2 : 0) + Number(badge);
    if (!samples.has(shape)) samples.set(shape, index);
    positions.set(item.id, index);
    offsets.push(offsets[index] + (heights[shape] || 64));
  });
  return { items, samples, offsets, positions };
}

function indexAt(offsets, y) {
  let start = 0;
  let end = offsets.length - 1;
  while (start + 1 < end) {
    const mid = Math.floor((start + end) / 2);
    if (offsets[mid] <= y) start = mid;
    else end = mid;
  }
  return start;
}

function anchorDelta(previous, layout, top, newOrigin) {
  if (!previous || top <= previous.origin) return 0;
  const { items, offsets, origin } = previous;
  const first = indexAt(offsets, top - origin);
  // A deletion above the viewport shifts indices but preserves relative order.
  // A promoted chat crosses the surviving predecessor. Its immediate successor
  // may have disappeared in the very same update, so look past deleted rows.
  let before = first - 1;
  while (before >= 0 && !layout.positions.has(items[before].id)) before--;
  const predecessor = before >= 0 ? layout.positions.get(items[before].id) : -1;
  for (let i = first; i < items.length; i++) {
    const next = layout.positions.get(items[i].id);
    if (next === undefined) continue;
    if (next < first && next < predecessor) continue;
    return newOrigin - origin + layout.offsets[next] - offsets[i];
  }
  return before < 0 ? 0 : newOrigin - origin + layout.offsets[predecessor] - offsets[before];
}

export default function ChatSidebarList({ items, scrollElement, hasSupportEntry = false, children }) {
  const windowed = items.length > WINDOW_THRESHOLD;
  const container = useRef(null);
  const previous = useRef(null);
  const [heights, setHeights] = useState([]);
  const [range, setRange] = useState({ first: 0, last: 18 });
  const [focusedId, setFocusedId] = useState(null);
  const layout = useMemo(() => windowed ? buildLayout(items, heights) : null, [windowed, items, heights]);

  useLayoutEffect(() => {
    if (!layout || !scrollElement) {
      previous.current = null;
      return undefined;
    }
    const list = container.current;
    const samples = Array.from(layout.samples, ([shape, index]) => ({
      shape, node: list.querySelector(`[aria-posinset="${index + 1}"]`),
    }));
    const measure = () => {
      const next = heights.slice();
      for (const { shape, node } of samples) {
        const height = node.getBoundingClientRect().height;
        if (height) next[shape] = height;
      }
      if (!next.some((value, i) => value !== heights[i])) return false;
      setHeights(next);
      return true;
    };
    if (measure()) return undefined;

    // The support entry and panel padding precede this list in the same scroller.
    // offsetTop excludes the folder's transient enter/swipe transform.
    let origin = 0;
    for (let node = list; node && node !== scrollElement; node = node.offsetParent) origin += node.offsetTop;
    // Chromium can clamp scrollTop to the shorter list before this effect.
    // Apply the anchor delta to the pre-clamp offset, not to the new maximum.
    const top = scrollElement.scrollTop;
    const old = previous.current?.scrollElement === scrollElement ? previous.current : null;
    const clamped = old?.top > top && top >= scrollElement.scrollHeight - scrollElement.clientHeight - 1;
    const priorTop = clamped ? old.top : top;
    const delta = anchorDelta(old, layout, priorTop, origin);
    // Chromium can store a 63.5px shift as 64px. Carry only the rounding
    // error of our own write, never a scroll, a new measurement or a clamp.
    const remainder = old?.top === top && old.heights === heights && old.origin === origin ? old.remainder : 0;
    const target = priorTop + delta + (delta ? remainder : 0);
    const snapshot = { ...layout, scrollElement, heights, origin, top, remainder: delta ? 0 : remainder };
    previous.current = snapshot;
    let frame;
    if (target !== top) {
      scrollElement.scrollTop = target;
      snapshot.top = scrollElement.scrollTop;
      const error = target - snapshot.top;
      if (error && Math.abs(error) <= 1 && !clamped && snapshot.top > 0
        && snapshot.top < scrollElement.scrollHeight - scrollElement.clientHeight - 1) {
        snapshot.remainder = error;
      }
      // Silent refresh can restore the old *pixel* offset on the next frame.
      // Restore the last observed position, including any intervening user scroll.
      frame = requestAnimationFrame(() => {
        if (scrollElement.scrollTop === top) scrollElement.scrollTop = snapshot.top;
      });
    }

    const update = () => {
      const currentTop = scrollElement.scrollTop;
      if (currentTop !== snapshot.top) snapshot.remainder = 0;
      snapshot.top = currentTop;
      const y = snapshot.top - origin;
      const first = Math.max(0, indexAt(layout.offsets, y) - OVERSCAN);
      const last = Math.min(items.length - 1, indexAt(layout.offsets, y + scrollElement.clientHeight) + OVERSCAN);
      setRange(current => current.first === first && current.last === last ? current : { first, last });
    };
    update();
    scrollElement.addEventListener('scroll', update, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (!measure()) update();
    });
    observer?.observe(scrollElement);
    samples.forEach(({ node }) => observer?.observe(node));
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      scrollElement.removeEventListener('scroll', update);
      observer?.disconnect();
    };
  }, [scrollElement, layout, heights, items.length, hasSupportEntry]);

  // Native Tab can enter from either end. Keep the focused row and both of
  // its neighbours even after a scrollbar jump, without intercepting keys.
  const indices = new Set();
  if (layout) {
    indices.add(0).add(items.length - 1);
    for (const index of layout.samples.values()) indices.add(index);
    const focused = layout.positions.get(focusedId);
    if (focused !== undefined) {
      indices.add(focused);
      if (focused > 0) indices.add(focused - 1);
      if (focused + 1 < items.length) indices.add(focused + 1);
    }
  }
  const start = layout ? range.first : 0;
  const end = layout ? Math.min(range.last, items.length - 1) : items.length - 1;
  for (let i = start; i <= end; i++) indices.add(i);

  return (
    <div
      role="list"
      ref={container}
      style={layout ? {
        position: 'relative',
        height: layout.offsets[items.length],
        overflowAnchor: 'none',
        // Global reduced-motion CSS gives even unstyled elements a nonzero
        // transition duration. Never interpolate measured heights or offsets.
        transitionProperty: 'none',
      } : undefined}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setFocusedId(null);
      }}
    >
      {Array.from(indices).sort((a, b) => a - b).map(index => (
        <div
          key={items[index].id}
          role="listitem"
          aria-setsize={items.length}
          aria-posinset={index + 1}
          onFocus={() => setFocusedId(items[index].id)}
          style={layout ? { position: 'absolute', insetInline: 0, top: layout.offsets[index], transitionProperty: 'none' } : undefined}
        >
          {children(items[index], index, windowed)}
        </div>
      ))}
    </div>
  );
}
