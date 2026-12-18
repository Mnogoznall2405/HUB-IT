import React from 'react';
import { Box } from '@mui/material';
import { alpha } from '@mui/material/styles';

export function statusLabel(status) {
  if (status === 'online') return 'В сети';
  if (status === 'stale') return 'Данные устарели';
  if (status === 'offline') return 'Не в сети';
  return 'Неизвестно';
}

export default function ComputerStatus({ status }) {
  const tone = status === 'online' ? 'success' : status === 'stale' ? 'warning' : null;
  return (
    <Box component="span" sx={(theme) => {
      const color = tone ? theme.palette[tone].main : theme.palette.text.secondary;
      return {
        display: 'inline-flex', alignItems: 'center', gap: 0.65, maxWidth: '100%', px: 0.9, py: 0.35,
        borderRadius: '7px', color: 'text.primary', bgcolor: alpha(color, theme.palette.mode === 'dark' ? 0.16 : 0.09),
        fontSize: '0.75rem', lineHeight: 1.35, fontWeight: 600, whiteSpace: 'normal', overflowWrap: 'anywhere',
        '&::before': {
          content: '""', width: 7, height: 7, borderRadius: '50%', flexShrink: 0,
          bgcolor: tone ? theme.palette[tone][theme.palette.mode === 'dark' ? 'light' : 'dark'] : 'transparent',
          border: tone ? 0 : `1.5px solid ${color}`,
        },
      };
    }}>
      {statusLabel(status)}
    </Box>
  );
}
