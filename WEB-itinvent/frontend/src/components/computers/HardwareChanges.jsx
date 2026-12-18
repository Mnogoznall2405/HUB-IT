import React, { useId, useRef, useState } from 'react';
import { useTheme } from '@mui/material/styles';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, List, ListItemButton, Tooltip, Typography, useMediaQuery } from '@mui/material';
import HistoryOutlinedIcon from '@mui/icons-material/HistoryOutlined';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';

const periods = [['changed_24h', 'За сутки'], ['changed_7d', 'За 7 дней'], ['changed_30d', 'За 30 дней']];
const time = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function formatChangeTime(value) {
  const ms = Number(value) * 1000;
  if (!Number.isFinite(ms) || ms <= 0 || ms > 8.64e15) return '';
  try {
    return time.format(ms);
  } catch {
    return '';
  }
}

export default function HardwareChanges({ items, totals, loading, unavailable, onInspect, onMark }) {
  const [open, setOpen] = useState(false);
  const nextPc = useRef(null);
  const title = useId();
  const theme = useTheme();
  const compact = useMediaQuery(theme.breakpoints.down('md'));
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const close = () => setOpen(false);
  const inspectAfterClose = () => {
    const pc = nextPc.current;
    nextPc.current = null;
    if (pc) onInspect(pc);
  };
  return (
    <>
      <Tooltip title="Изменения оборудования">
        <Button
          size="small" color="inherit" aria-haspopup="dialog" aria-expanded={open}
          aria-label={`Изменения оборудования, ПК с новыми изменениями: ${items.length}`}
          onClick={() => setOpen(true)}
          sx={{ minWidth: { xs: 44, sm: 36 }, minHeight: { xs: 44, sm: 36 }, gap: 0.75, px: { xs: 0.5, sm: 1 }, color: 'text.primary' }}
        >
          <HistoryOutlinedIcon fontSize="small" />
          {compact ? null : 'Изменения'}
          {items.length > 0 && (
            <Box
              component="span"
              sx={{
                px: 0.75, minWidth: 20, lineHeight: '20px', borderRadius: 8, bgcolor: 'action.selected',
                color: (theme2) => (theme2.palette.mode === 'dark' ? 'primary.light' : 'primary.dark'),
                fontWeight: 700, fontVariantNumeric: 'tabular-nums',
              }}
            >
              {items.length}
            </Box>
          )}
        </Button>
      </Tooltip>
      <Dialog open={open} onClose={close} aria-labelledby={title} maxWidth="xs" fullWidth
        transitionDuration={reduced ? 0 : undefined} TransitionProps={{ onExited: inspectAfterClose }}
        PaperProps={{ sx: { m: { xs: 1.5, sm: 4 }, width: { xs: 'calc(100% - 24px)', sm: '100%' }, maxHeight: 'calc(100% - 48px)' } }}>
        <DialogTitle
          sx={{ display: 'flex', alignItems: 'center', gap: 1, pl: 2, pr: 1, py: 1, fontWeight: 700, fontSize: '1.05rem', overflowWrap: 'anywhere' }}
        >
          <Box component="span" id={title}>Изменения оборудования</Box>
          <IconButton aria-label="Закрыть изменения" onClick={close} sx={{ ml: 'auto', width: 44, height: 44 }}><CloseRoundedIcon /></IconButton>
        </DialogTitle>
        <DialogContent dividers sx={{ p: 0, overscrollBehavior: 'contain' }}>
          <Box sx={{ p: 2, pb: 1.5 }}>
            {periods.every(([key]) => Number.isFinite(totals?.[key])) && (
              <Box component="section" aria-label="ПК с изменениями по всему парку" sx={{ mb: 2 }}>
                <Typography variant="body2" fontWeight={600} sx={{ mb: 1 }}>ПК с изменениями во всём парке</Typography>
                <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', bgcolor: 'action.hover', borderRadius: 1, py: 1 }}>
                  {periods.map(([key, label]) => <Box key={key} sx={{ textAlign: 'center' }}>
                    <Typography variant="caption" color="text.secondary">{label}</Typography>
                    <Typography sx={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{totals[key]}</Typography>
                  </Box>)}
                </Box>
              </Box>
            )}
            <Typography variant="body2" color="text.secondary" role="status">
              {unavailable ? 'Не удалось загрузить список компьютеров.'
                : loading ? 'Обновляем список…'
                : items.length ? `Непросмотренные в загруженном списке: ${items.length}`
                : 'В загруженном списке нет новых изменений.'}
            </Typography>
          </Box>
          {!!items.length && !loading && <List disablePadding aria-label="Компьютеры с изменениями">
            {items.map(pc => (
              <Box component="li" key={pc.mac_address || pc.hostname}>
                <ListItemButton
                  component="button" type="button" disabled={!pc.mac_address}
                  onClick={() => { nextPc.current = pc; close(); }}
                  sx={{
                    display: 'flex', width: '100%', gap: 1, minHeight: 52, borderTop: 1, borderColor: 'divider', borderRadius: 0,
                    '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
                  }}
                >
                  <Box component="span" sx={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                    <Typography component="span" variant="body2" fontWeight={700} display="block">{pc.hostname || 'Без имени'}</Typography>
                    <Typography component="span" variant="caption" color="text.secondary">
                      {[pc.branch_name, pc.room, formatChangeTime(pc.last_change_at)].filter(Boolean).join(' · ')}
                    </Typography>
                  </Box>
                  <ChevronRightRoundedIcon fontSize="small" sx={{ color: 'text.secondary' }} />
                </ListItemButton>
              </Box>
            ))}
          </List>}
        </DialogContent>
        {items.length > 0 && !loading && <DialogActions sx={{ p: 1.5 }}>
          <Button variant="outlined" color="inherit" onClick={() => { onMark(items); close(); }} sx={{ minHeight: { xs: 44, sm: 36 } }}>
            Отметить показанные
          </Button>
        </DialogActions>}
      </Dialog>
    </>
  );
}
