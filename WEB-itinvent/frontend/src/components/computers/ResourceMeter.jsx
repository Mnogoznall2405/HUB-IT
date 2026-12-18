import React from 'react';
import { Box, LinearProgress, Typography } from '@mui/material';
import { formatNumber, number } from './DiagnosticSections';

export default function ResourceMeter({ label, accessibleName, value, detail, disk = false }) {
  const percent = number(value);
  const known = percent !== null && percent <= 100;
  const color = disk && percent >= 90 ? 'error' : disk && percent >= 75 ? 'warning' : 'primary';
  return (
    <Box sx={{ minWidth: 0, fontVariantNumeric: 'tabular-nums' }}>
      <Box sx={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', flexWrap: 'wrap', gap: 0.5, mb: 0.7 }}>
        <Typography variant="body2" fontWeight={600}>{label}</Typography>
        {known
          ? <Typography component="span" fontWeight={700}>{formatNumber(percent, { maximumFractionDigits: 1 })}%</Typography>
          : <Typography variant="caption" color="text.secondary">Нет данных</Typography>}
      </Box>
      {known && (
        <LinearProgress
          aria-label={accessibleName}
          variant="determinate"
          value={percent}
          color={color}
          sx={{ height: 7, borderRadius: 2, bgcolor: 'action.hover', '& .MuiLinearProgress-bar': { borderRadius: 2, transition: 'none' } }}
        />
      )}
      {detail && (
        <Typography component="div" variant="caption" color="text.secondary" sx={{ mt: 0.5, overflowWrap: 'anywhere' }}>
          {detail}
        </Typography>
      )}
    </Box>
  );
}
