import React from 'react';
import {
  Accordion, AccordionDetails, AccordionSummary, Box, IconButton, Stack, Table, TableBody,
  TableCell, TableContainer, TableHead, TableRow, Typography,
} from '@mui/material';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import TimelineOutlinedIcon from '@mui/icons-material/TimelineOutlined';

export const obj = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
export const rows = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === 'object' && !Array.isArray(item)) : []);
export const text = (value, fallback = '') => (typeof value === 'string' && value.trim() ? value.trim() : fallback);
export const number = (value) => {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
};

export function formatNumber(value, { maximumFractionDigits = 2 } = {}) {
  const n = number(value);
  return n === null ? null : n.toLocaleString('ru-RU', { maximumFractionDigits });
}

export function formatBytes(value) {
  const n = number(value);
  return n === null ? null : `${(n / (1024 ** 3)).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ГиБ`;
}

export function formatDurationMs(value) {
  const n = number(value);
  if (n === null) return null;
  if (n < 1000) return `${formatNumber(n, { maximumFractionDigits: 0 })} мс`;
  return `${(n / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} с`;
}

export function dateParts(value) {
  const n = number(value);
  if (!n) return null;
  const date = new Date(n * 1000);
  if (!Number.isFinite(date.getTime())) return null;
  const nowYear = new Date().getFullYear();
  const dayMonth = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' }).format(date);
  const dateText = date.getFullYear() === nowYear
    ? dayMonth
    : `${dayMonth} ${new Intl.DateTimeFormat('ru-RU', { year: 'numeric' }).format(date)}`;
  return {
    iso: date.toISOString(),
    time: new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }).format(date),
    timeSeconds: new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(date),
    dateText,
    full: new Intl.DateTimeFormat('ru-RU', { dateStyle: 'long', timeStyle: 'medium' }).format(date),
  };
}

export function TimeValue({ value }) {
  const parts = dateParts(value);
  if (!parts) return <Typography variant="body2" color="text.secondary">Нет данных</Typography>;
  return (
    <Box component="time" dateTime={parts.iso} title={parts.full} sx={{ display: 'block' }}>
      <Typography variant="body2" component="span" sx={{ display: 'block', lineHeight: 1.25 }}>
        {parts.time}
      </Typography>
      <Typography variant="caption" color="text.secondary" component="span" sx={{ display: 'block', lineHeight: 1.25 }}>
        {parts.dateText}
      </Typography>
    </Box>
  );
}

export function PropertyList({ children }) {
  return (
    <Box component="dl" sx={{
      m: 0,
      display: 'grid',
      gridTemplateColumns: 'minmax(96px, 0.75fr) minmax(0, 1.35fr)',
      columnGap: 1.2,
      rowGap: 0.65,
      minWidth: 0,
    }}>
      {children}
    </Box>
  );
}

export function Property({ label, children }) {
  if (children === null || children === undefined || children === '') return null;
  return (
    <>
      <Typography component="dt" variant="caption" color="text.secondary" sx={{ minWidth: 0 }}>{label}</Typography>
      <Typography component="dd" variant="body2" sx={{ m: 0, minWidth: 0, overflowWrap: 'anywhere' }}>{children}</Typography>
    </>
  );
}

export function DiagnosticSection({ title, icon, note, children, expanded: controlledExpanded, onChange }) {
  const id = React.useId();
  const [innerOpen, setInnerOpen] = React.useState(false);
  const open = controlledExpanded ?? innerOpen;
  const handleChange = (event, expanded) => {
    if (controlledExpanded === undefined) setInnerOpen(expanded);
    onChange?.(event, expanded);
  };
  return (
    <Accordion
      elevation={0}
      disableGutters
      square
      expanded={open}
      onChange={handleChange}
      TransitionProps={{ unmountOnExit: true, timeout: 0 }}
      sx={{
        '&&': {
          m: 0,
          border: 0,
          borderTop: '1px solid',
          borderColor: 'divider',
          borderRadius: 0,
          boxShadow: 'none',
          bgcolor: 'transparent',
        },
        '&:before': { display: 'none' },
      }}
    >
      <AccordionSummary
        id={id}
        aria-controls={`${id}-panel`}
        aria-label={title}
        expandIcon={<ExpandMoreIcon sx={{ color: 'text.secondary' }} />}
        sx={{
          '&&': {
            minHeight: 48,
            px: 2,
            bgcolor: 'transparent',
            borderBottom: 0,
          },
          '&:hover': { bgcolor: 'action.hover' },
          '& .MuiAccordionSummary-content': {
            my: 1,
            alignItems: 'center',
            minWidth: 0,
            gap: 1,
          },
          '& .MuiAccordionSummary-content.Mui-expanded': {
            my: 1,
          },
          '& .MuiAccordionSummary-content > .MuiSvgIcon-root': {
            color: 'text.secondary',
            flexShrink: 0,
          },
          '@media (prefers-reduced-motion: reduce)': {
            '& .MuiAccordionSummary-expandIconWrapper': { transition: 'none' },
          },
        }}
      >
        {icon}
        <Typography variant="body2" fontWeight={600} sx={{ minWidth: 0, flexShrink: 0 }}>{title}</Typography>
        {note ? (
          <Typography variant="caption" sx={{
            ml: 'auto', mr: 0.5, color: 'text.secondary', minWidth: 0, maxWidth: '48%', overflow: 'hidden',
            display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', whiteSpace: 'normal',
            overflowWrap: 'anywhere', textAlign: 'right', lineHeight: 1.2,
          }}>
            {note}
          </Typography>
        ) : null}
      </AccordionSummary>
      <AccordionDetails sx={{ '&&': { px: 2, pt: 0.5, pb: 2, bgcolor: 'transparent' } }}>
        {children}
      </AccordionDetails>
    </Accordion>
  );
}

function historyTime(value) {
  const parts = dateParts(value);
  return parts ? { ...parts, label: `${parts.dateText} ${parts.time}` } : null;
}

export function ResourceHistory({ history }) {
  const items = rows(history).slice(0, 192);
  const [page, setPage] = React.useState(0);
  const last = Math.max(0, Math.ceil(items.length / 5) - 1);
  const current = Math.min(page, last);
  const visible = items.slice(current * 5, current * 5 + 5);
  if (!items.length) return null;
  return (
    <DiagnosticSection title="История ресурсов" note={`${items.length}`} icon={<TimelineOutlinedIcon fontSize="small" sx={{ color: 'text.secondary' }} />}>
      <TableContainer sx={{ width: '100%', overflowX: 'hidden' }}>
        <Table size="small" aria-label="История ресурсов" sx={{
          tableLayout: 'fixed',
          minWidth: 0,
          '& th, & td': { px: 0.5, py: 0.55, borderColor: 'divider', fontSize: 12, overflowWrap: 'anywhere' },
        }}>
          <TableHead>
            <TableRow>
              <TableCell component="th" scope="col" sx={{ width: '34%' }}>Дата и время</TableCell>
              <TableCell component="th" scope="col" align="right" sx={{ width: '18%' }}>CPU</TableCell>
              <TableCell component="th" scope="col" align="right" sx={{ width: '18%' }}>ОЗУ</TableCell>
              <TableCell component="th" scope="col" align="right" sx={{ width: '30%' }}>Свободно (ГиБ)</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {visible.map((point, index) => {
              const at = historyTime(point.at);
              const extras = [
                number(point.temp_c) !== null ? `Температура ${formatNumber(point.temp_c)} °C` : null,
                number(point.wear_pct) !== null ? `Износ ${formatNumber(point.wear_pct)}%` : null,
              ].filter(Boolean);
              const key = `${text(String(point.at ?? ''), 'point')}-${index}`;
              return (
                <React.Fragment key={key}>
                  <TableRow>
                    <TableCell component="th" scope="row" sx={{ fontWeight: 400 }}>
                      {at ? <Box component="time" dateTime={at.iso} title={at.full}>{at.label}</Box> : '—'}
                    </TableCell>
                    <TableCell align="right">{number(point.cpu_pct) !== null ? `${formatNumber(point.cpu_pct)}%` : '—'}</TableCell>
                    <TableCell align="right">{number(point.ram_pct) !== null ? `${formatNumber(point.ram_pct)}%` : '—'}</TableCell>
                    <TableCell align="right">{number(point.free_gb) !== null ? formatNumber(point.free_gb) : '—'}</TableCell>
                  </TableRow>
                  {extras.length ? (
                    <TableRow>
                      <TableCell colSpan={4} sx={{ pt: 0, color: 'text.secondary', fontSize: 12 }}>
                        {extras.join(' · ')}
                      </TableCell>
                    </TableRow>
                  ) : null}
                </React.Fragment>
              );
            })}
          </TableBody>
        </Table>
      </TableContainer>
      {items.length > 5 ? (
        <Stack direction="row" spacing={0.5} alignItems="center" justifyContent="space-between" sx={{ mt: 1, flexWrap: 'nowrap' }}>
          <IconButton aria-label="Предыдущие замеры" disabled={current === 0} onClick={() => setPage((value) => Math.max(0, value - 1))} sx={{ width: 44, height: 44 }}>
            <ChevronLeftIcon />
          </IconButton>
          <Typography variant="caption" color="text.secondary" sx={{ textAlign: 'center' }}>{current + 1} / {last + 1}</Typography>
          <IconButton aria-label="Следующие замеры" disabled={current >= last} onClick={() => setPage((value) => Math.min(last, value + 1))} sx={{ width: 44, height: 44 }}>
            <ChevronRightIcon />
          </IconButton>
        </Stack>
      ) : null}
    </DiagnosticSection>
  );
}
