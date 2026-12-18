import React from 'react';
import { Box, Paper, Stack, Typography } from '@mui/material';

function BarRow({ label, value, max }) {
  const width = Math.max(3, Math.round((value / max) * 100));
  return (
    <Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, minWidth: 0 }}>
        <Typography variant="caption" sx={{ fontWeight: 600, minWidth: 0, overflowWrap: 'anywhere' }}>{label}</Typography>
        <Typography variant="caption" color="text.secondary" sx={{ flexShrink: 0 }}>{value}</Typography>
      </Box>
      <Box sx={{ height: 6, borderRadius: 3, bgcolor: 'action.hover', overflow: 'hidden' }}>
        <Box sx={{ width: `${width}%`, height: '100%', bgcolor: 'primary.main' }} />
      </Box>
    </Box>
  );
}

function Group({ title, entries }) {
  const rows = Object.entries(entries || {}).sort((a, b) => b[1] - a[1]).slice(0, 12);
  const max = rows.reduce((acc, [, value]) => Math.max(acc, value), 0) || 1;
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.8 }}>{title}</Typography>
      {rows.length === 0 ? (
        <Typography variant="body2" color="text.secondary">Нет данных</Typography>
      ) : (
        <Stack spacing={0.9}>
          {rows.map(([label, value]) => <BarRow key={label} label={label} value={value} max={max} />)}
        </Stack>
      )}
    </Box>
  );
}

export default function FleetAnalytics({ summary, changes }) {
  const daily = Array.isArray(changes?.daily) ? changes.daily.slice(0, 14) : [];
  const dailyEntries = Object.fromEntries(
    daily.map((row) => [row.date || row.day || '-', Number(row.count ?? row.total ?? 0) || 0]),
  );
  const softwareEntries = Object.fromEntries(
    (Array.isArray(summary?.software) ? summary.software : []).map((row) => [row.name, row.count]),
  );
  return (
    <Paper
      variant="outlined"
      component="section"
      aria-label="Аналитика парка"
      sx={{
        p: { xs: 1.5, sm: 2 },
        display: 'grid',
        gap: 2.5,
        gridTemplateColumns: { xs: 'minmax(0,1fr)', md: 'repeat(3, minmax(0,1fr))' },
      }}
    >
      <Group title="Windows" entries={summary?.windows} />
      <Group title="Версии агента" entries={summary?.versions} />
      <Group title="Версии Desktop" entries={summary?.desktop_versions} />
      <Group title="SMART дисков" entries={summary?.drives} />
      <Group title="Память" entries={summary?.memory} />
      <Group title="Outlook" entries={summary?.outlook} />
      <Group title="Программы (частые)" entries={softwareEntries} />
      <Group title="Изменения по дням" entries={dailyEntries} />
    </Paper>
  );
}
