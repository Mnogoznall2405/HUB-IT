/* global document */
import { useLayoutEffect, useRef } from 'react';

export default function useNotificationMotion(open, hub, mail, reducedMotion) {
  const listRef = useRef(null);
  const positions = useRef(new Map());
  const focused = useRef(null);

  const rememberFocus = (event) => {
    const button = event.target.closest('button');
    // "Read all" sits above the list. If it disappears, start at the top.
    const index = Array.from(listRef.current.querySelectorAll('button')).indexOf(button);
    focused.current = button ? { button, index: Math.max(0, index) } : null;
  };

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!open || !list) {
      focused.current = null;
      positions.current.clear();
      return;
    }

    // Keep keyboard navigation in the inbox when the focused item is removed.
    const last = focused.current;
    if (last && !last.button.isConnected) {
      focused.current = null;
      if (document.activeElement === document.body) {
        const buttons = list.querySelectorAll('button');
        const next = buttons[Math.min(last.index, buttons.length - 1)];
        (next || list).focus({ preventScroll: true });
        next?.scrollIntoView({ block: 'nearest' });
      }
    }

    // Let the browser anchor scrolled lists. At the top, ease surviving
    // cards into their new slots without animating height or scrollTop.
    const previous = positions.current;
    positions.current = new Map();
    if (reducedMotion || list.scrollTop > 0) return;
    const animations = [];
    for (const card of list.querySelectorAll('.hub-notice')) {
      const top = card.offsetTop;
      positions.current.set(card, top);
      const delta = previous.get(card) - top;
      if (delta && Math.abs(delta) < list.clientHeight && card.animate) {
        animations.push(card.animate(
          [{ transform: 'translateY(' + delta + 'px)' }, { transform: 'none' }],
          { duration: 180, easing: 'cubic-bezier(.2,.8,.2,1)' },
        ));
      }
    }
    return () => animations.forEach(animation => animation.cancel());
  }, [open, hub, mail, reducedMotion]);

  return { listRef, rememberFocus };
}
