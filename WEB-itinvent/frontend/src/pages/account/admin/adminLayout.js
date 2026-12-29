// Base the breakpoint on the available panel width, including when the main rail is pinned.
// Keep a single set of cells and controls so resizing never discards edits or selection.
export function adminTableSx(labels, width, full = [1]) {
  const columns = {};
  labels.forEach((text, index) => {
    columns['& > tbody > tr > td:nth-of-type(' + (index + 1) + '):not([colspan])'] = {
      ...(full.includes(index + 1) && { gridColumn: '1 / -1' }),
      ...(text && { '&::before': {
        content: JSON.stringify(text), display: 'block', color: 'text.secondary',
        fontSize: '0.75rem', fontWeight: 600, lineHeight: 1.35, mb: 0.25,
      } }),
    };
  });

  return {
    containerType: 'inline-size', minWidth: 0, width: '100%', overflowX: 'auto',
    '& > table': {
      '& > thead th': { color: 'text.secondary', fontWeight: 700, fontSize: '0.78rem' },
      '& > tbody td': { overflowWrap: 'anywhere' },
      ['@container (max-width: ' + width + 'px)']: {
        display: 'block', position: 'relative', minWidth: 0,
        '& > thead': {
          display: 'block', position: 'absolute', top: 0, left: 0, width: 1, height: 1,
          clipPath: 'inset(50%)', overflow: 'hidden',
        },
        '& > tbody': { display: 'grid', gap: 1 },
        '& > tbody > tr': {
          display: 'grid', gap: 1, alignItems: 'start', minWidth: 0,
          gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
          p: 1.25, border: '1px solid', borderColor: 'divider', borderRadius: '12px', bgcolor: 'background.paper',
        },
        '& > tbody > tr > td.MuiTableCell-body': {
          display: 'block', width: 'auto', maxWidth: '100%', minWidth: 0, p: 0,
          border: 0, whiteSpace: 'normal', textAlign: 'start',
        },
        '& > tbody > tr > td[colspan]': { gridColumn: '1 / -1', py: 2, textAlign: 'center' },
        '& > tbody > tr > th[scope="row"]': { display: 'block', gridColumn: '1 / -1', border: 0, p: 0 },
        ...columns,
      },
    },
  };
}

export const adminPanelSx = {
  minWidth: 0, p: { xs: 1.25, md: 1.5 }, borderRadius: '14px', bgcolor: 'background.paper',
};

export const adminActionsSx = {
  display: 'flex', flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 1,
  '& > .MuiButton-root': { minHeight: { xs: 44, sm: 34 }, flexGrow: { xs: 1, sm: 0 } },
};

export const adminPaginationSx = {
  '& .MuiTablePagination-toolbar': { px: 0, flexWrap: 'wrap', justifyContent: 'flex-end' },
  '& .MuiTablePagination-toolbar .MuiTablePagination-actions': { ml: 0.5 },
};
