import { useEffect, useRef } from 'react';
import { Box } from '@mui/material';
import { keyframes } from '@mui/system';

const gather = keyframes`
  from { opacity: 0; transform: scale(1.13) rotate(-12deg); }
  to { opacity: 1; transform: scale(1) rotate(0); }
`;
export default function HubOrb({ animate, size }) {
  const host = useRef(null);
  useEffect(() => {
    const node = host.current;
    if (!animate || !window.WebGL2RenderingContext || !window.ResizeObserver) return undefined;
    let cancelled = false;
    let dispose;
    // Keep the static sphere visible while WebGL loads.
    const frame = window.requestAnimationFrame(() => {
      import('../aiAgent/assistantStartupOrb').then(({ mountOrb }) => {
        if (!cancelled) dispose = mountOrb(node);
      }).catch(() => { /* Keep the static sphere on unsupported GPUs or a missing chunk. */ });
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
      dispose?.();
    };
  }, [animate]);

  return (
    <Box ref={host} aria-hidden="true" sx={{
      position: 'relative', flexShrink: 0, width: size ?? { xs: 56, md: 'clamp(96px, 21vh, 204px)' }, aspectRatio: '1',
      '&::before, &::after': { content: '""', position: 'absolute', borderRadius: '50%', pointerEvents: 'none' },
      '&::before': { inset: '-32%', background: 'radial-gradient(circle, #28bfff38, transparent 70%)' },
      '&::after': {
        inset: '12%',
        background: 'radial-gradient(circle at 30% 20%, #e5ffff, transparent 25%), radial-gradient(ellipse at 75% 30%, #00ecff, #1171fa 48%, #2623ab 76%, #63eaff)',
        boxShadow: 'inset 0 0 6px #9dfaff, 0 0 14px #28afff44',
      },
      '& canvas': {
        position: 'absolute', inset: 0, zIndex: 1, width: '100%', height: '100%',
        pointerEvents: 'none', animation: `${gather} 450ms ease-out both`,
      },
    }} />
  );
}
