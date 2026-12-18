import { useEffect, useRef, useState } from 'react';

const ESTIMATED_HEIGHT = 60;
const OVERSCAN = 5;

export default function ChatGroupMemberList({ members, scrollRef, enabled, children }) {
  const listRef = useRef(null);
  const sizes = useRef(new Map());
  const [range, setRange] = useState({ first: 0, end: 16 });
  const requestedRange = useRef(range);
  const [focusedId, setFocusedId] = useState(null);
  const windowed = enabled && members.length > 40;
  const size = members.length;

  useEffect(() => {
    if (!windowed) return undefined;
    const root = scrollRef.current;
    const list = listRef.current;
    if (!root || !list) return undefined;
    const update = () => {
      const top = root.getBoundingClientRect().top - list.getBoundingClientRect().top;
      const bottom = top + root.clientHeight;
      let first = 0;
      let end = 0;
      let offset = 0;
      for (const member of members) {
        offset += sizes.current.get(member.user.id) || ESTIMATED_HEIGHT;
        end += 1;
        if (offset < top) first = end;
        if (offset >= bottom) break;
      }
      first = Math.max(0, first - OVERSCAN);
      end = Math.min(size, end + OVERSCAN);
      // Scroll and resize can report the same window before React commits it.
      if (requestedRange.current.first === first && requestedRange.current.end === end) return;
      requestedRange.current = { first, end };
      setRange(requestedRange.current);
    };
    const measure = () => {
      for (const row of list.querySelectorAll('[data-member-index]')) {
        const member = members[Number(row.dataset.memberIndex)];
        if (member && row.offsetHeight) sizes.current.set(member.user.id, row.offsetHeight);
      }
      update();
    };
    measure();
    root.addEventListener('scroll', update, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(root);
    observer?.observe(list);
    return () => {
      root.removeEventListener('scroll', update);
      observer?.disconnect();
    };
  }, [members, scrollRef, size, windowed, range, focusedId]);

  if (!windowed) return members.map(children);
  // Keep the edges and focus neighbours mounted so native Tab and Shift+Tab
  // can cross a window boundary without jumping over members.
  const focused = members.findIndex(member => member.user.id === focusedId);
  const rows = [];
  let gap = 0;
  members.forEach((member, index) => {
    if (index !== 0 && index !== size - 1 && Math.abs(index - focused) > 1
        && (index < range.first || index >= range.end)) {
      gap += sizes.current.get(member.user.id) || ESTIMATED_HEIGHT;
      return;
    }
    if (gap) rows.push(<div key={`gap-${index}`} aria-hidden="true" style={{ height: gap, transitionProperty: 'none' }} />);
    gap = 0;
    rows.push(
      <div key={member.user.id} role="listitem" aria-posinset={index + 1} aria-setsize={size}
        data-member-index={index} onFocus={() => setFocusedId(member.user.id)}>
        {children(member)}
      </div>,
    );
  });
  return <div ref={listRef} role="list" aria-label="Участники группы" style={{ overflowAnchor: 'none' }}>{rows}</div>;
}
