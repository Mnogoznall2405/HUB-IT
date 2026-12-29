// Reveal the panels once on mount. Updates to rows or drafts keep their position.
export const personalPanelsSx = {
  minWidth: 0,
  overflowWrap: 'anywhere',
  '@media (prefers-reduced-motion: no-preference)': {
    '& > :nth-of-type(-n+4)': {
      animation: 'hub-content-in 220ms cubic-bezier(.2,.8,.2,1) backwards',
    },
    '& > :nth-of-type(2)': { animationDelay: '45ms' },
    '& > :nth-of-type(3)': { animationDelay: '90ms' },
    '& > :nth-of-type(4)': { animationDelay: '135ms' },
  },
};

export const personalGridSx = {
  display: 'grid',
  gap: 1,
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 390px), 1fr))',
  minWidth: 0,
};
