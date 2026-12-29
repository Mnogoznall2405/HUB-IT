import { useLayoutEffect, useRef } from 'react';
import { Box } from '@mui/material';

// The labels stay still. Read the outgoing highlight's current position so that
// a second click can redirect the slide before the first one has finished.
export function useSelectionPill(value) {
  const group = useRef(null);
  const previous = useRef(null);
  useLayoutEffect(() => {
    const next = group.current?.querySelector('[aria-pressed="true"] > [data-selection-pill]');
    const from = previous.current;
    previous.current = next;
    if (!next?.animate || !from?.isConnected || from === next || !window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches) return;
    const start = from.getBoundingClientRect();
    from.getAnimations().forEach(animation => animation.cancel());
    const end = next.getBoundingClientRect();
    // Filters may wrap at phone widths. Don't slide across another row.
    if (!start.width || !end.width || Math.abs(start.top - end.top) > 2) return;
    next.animate([
      { transform: `translateX(${start.left - end.left}px) scaleX(${start.width / end.width})` },
      { transform: 'none' },
    ], { duration: 185, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }, [value]);
  return group;
}

export default function SelectionPill() {
  return <Box component="span" aria-hidden="true" data-selection-pill="" sx={{
    position: 'absolute', inset: 0, borderRadius: 'inherit', pointerEvents: 'none',
    zIndex: -1, transformOrigin: 'left center', bgcolor: 'background.paper', boxShadow: 1,
    visibility: 'hidden', '[aria-pressed="true"] > &': { visibility: 'visible' },
  }} />;
}
