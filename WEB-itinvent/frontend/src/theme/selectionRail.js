// A shared selection marker for the main menu and mail folders. The base
// colour and keyboard outline stay under the control of each surface.
export const selectionRail = {
  '&::after': {
    content: '""', pointerEvents: 'none', position: 'absolute', left: 0, width: 3,
    top: '22%', bottom: '22%', borderRadius: '0 3px 3px 0', bgcolor: 'primary.main',
    opacity: 0, transform: 'scaleY(0.35)',
  },
  '&[aria-current="page"]::after, &[data-active="true"]::after': {
    opacity: 1, transform: 'scaleY(1)',
  },
  '@media (prefers-reduced-motion: no-preference)': {
    '&::after': { transition: 'opacity 115ms ease-out, transform 180ms cubic-bezier(.2,.8,.2,1)' },
    '& .MuiListItemIcon-root': { transition: 'transform 145ms ease-out, color 145ms ease-out' },
    '&:active .MuiListItemIcon-root': { transform: 'scale(.91)' },
    '@media (hover: hover)': {
      '&:hover:not(:active) .MuiListItemIcon-root': { transform: 'translateX(2px)' },
    },
  },
};
